use std::{
    collections::BTreeMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
};

use arr_types::catalog::builtin_drivers;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tempfile::NamedTempFile;

use crate::{
    aliases::validate::{load_config, load_config_with_legacy_preset},
    error::{AppError, ErrorCode},
    storage::Storage,
};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Overrides {
    schema_version: String,
    aliases: Map<String, Value>,
    executables: BTreeMap<String, DriverOverride>,
}

#[derive(Serialize, Deserialize)]
struct DriverOverride {
    source: DriverOverrideSource,
    patch: Value,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum DriverOverrideSource {
    User,
}

pub(crate) fn resolve_overrides(raw: Value) -> Result<Value, AppError> {
    if raw["schemaVersion"] != "3.0" {
        return Ok(raw);
    }
    let overrides: Overrides =
        serde_json::from_value(raw).map_err(|_| invalid("Invalid v3 overrides structure"))?;
    let mut catalogue =
        builtin_drivers().map_err(|_| invalid("Invalid built-in driver catalogue"))?;
    for (id, change) in overrides.executables {
        let driver = catalogue.entry(id.clone()).or_insert(Value::Null);
        apply_patch(driver, change.patch);
        if driver.is_null() {
            catalogue.remove(&id);
        }
    }
    let mut legacy = overrides.aliases;
    legacy.insert(
        "executables".into(),
        serde_json::to_value(catalogue).map_err(|_| invalid("Could not assemble v3 drivers"))?,
    );
    Ok(Value::Object(legacy))
}

/// Migrate the original JSON as well as its typed policy. Overrides preserve
/// unknown source fields and explicit removals from the built-in catalogue.
pub async fn migrate_legacy_aliases_to_v3(
    storage: &Storage,
    legacy: &Path,
    overrides: &Path,
) -> Result<Option<PathBuf>, AppError> {
    if overrides.is_file() && (!legacy.is_file() || storage.v3_config_migrated().await?) {
        return Ok(Some(overrides.to_owned()));
    }
    if !overrides.is_file() {
        let bytes = match fs::read(legacy) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(invalid("Could not read legacy alias configuration")),
        };
        load_config(&bytes)
            .map_err(|_| invalid("Could not migrate an invalid alias configuration"))?;
        write_overrides(&bytes, overrides)?;
    }
    // Either this invocation committed the file or another launch won the
    // create-new race. Validate that file before committing the migration.
    let persisted = fs::read(overrides).map_err(|_| invalid("Could not read v3 overrides"))?;
    let (_, _, preset) =
        load_config_with_legacy_preset(&persisted).map_err(|_| invalid("Invalid v3 overrides"))?;
    storage.record_v3_config_migration(preset).await?;
    Ok(Some(overrides.to_owned()))
}

/// Materialize the shipped defaults for a fresh installation.
pub fn initialize_v3_overrides(overrides: &Path) -> Result<(), AppError> {
    write_overrides(
        include_bytes!("../../../config/model-aliases.json"),
        overrides,
    )
}

fn write_overrides(bytes: &[u8], overrides: &Path) -> Result<(), AppError> {
    let mut raw: Map<String, Value> =
        serde_json::from_slice(bytes).map_err(|_| invalid("Invalid legacy alias configuration"))?;
    let original = raw
        .remove("executables")
        .and_then(|value| value.as_object().cloned())
        .ok_or_else(|| invalid("Legacy configuration is missing executables"))?;
    let defaults = builtin_drivers().map_err(|_| invalid("Invalid built-in driver catalogue"))?;
    let mut changes = BTreeMap::new();
    for (id, default) in &defaults {
        let patch = original.get(id).map_or(Some(Value::Null), |driver| {
            // A v2 document predating these declarations never opted out of them.
            // Keep explicit values (including null) and all other removals intact.
            let mut baseline = default.clone();
            if let Some(fields) = baseline.as_object_mut() {
                for key in ["resumeArgs", "state"] {
                    if driver.get(key).is_none() {
                        fields.remove(key);
                    }
                }
            }
            difference(&baseline, driver)
        });
        if let Some(patch) = patch {
            changes.insert(
                id.clone(),
                DriverOverride {
                    source: DriverOverrideSource::User,
                    patch,
                },
            );
        }
    }
    for (id, driver) in original
        .into_iter()
        .filter(|(id, _)| !defaults.contains_key(id))
    {
        changes.insert(
            id,
            DriverOverride {
                source: DriverOverrideSource::User,
                patch: serde_json::json!({ "replace": driver }),
            },
        );
    }
    install(
        overrides,
        &Overrides {
            schema_version: "3.0".into(),
            aliases: raw,
            executables: changes,
        },
    )
}

fn install(path: &Path, config: &Overrides) -> Result<(), AppError> {
    let error = || invalid("Could not save v3 overrides");
    let parent = path.parent().ok_or_else(error)?;
    fs::create_dir_all(parent).map_err(|_| error())?;
    let mut temp = NamedTempFile::new_in(parent).map_err(|_| error())?;
    serde_json::to_writer_pretty(&mut temp, config).map_err(|_| error())?;
    temp.flush()
        .and_then(|()| temp.as_file().sync_all())
        .map_err(|_| error())?;
    match temp.persist_noclobber(path) {
        Ok(_) => Ok(()),
        Err(failure) if failure.error.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(_) => Err(error()),
    }
}

// Object patches use explicit replace/remove operations. A driver's JSON
// null values are significant and must survive a round trip.
fn difference(default: &Value, source: &Value) -> Option<Value> {
    if default == source {
        return None;
    }
    let (Some(default), Some(source)) = (default.as_object(), source.as_object()) else {
        return Some(serde_json::json!({ "replace": source }));
    };
    let mut fields = Map::new();
    for key in default.keys().filter(|key| !source.contains_key(*key)) {
        fields.insert(key.clone(), Value::Null);
    }
    for (key, source) in source {
        if let Some(change) =
            difference(default.get(key).unwrap_or(&Value::Null), source).or_else(|| {
                (!default.contains_key(key)).then(|| serde_json::json!({ "replace": source }))
            })
        {
            fields.insert(key.clone(), change);
        }
    }
    Some(serde_json::json!({ "fields": fields }))
}

fn apply_patch(target: &mut Value, patch: Value) {
    if patch.is_null() {
        *target = Value::Null;
    } else if let Some(replacement) = patch.get("replace") {
        *target = replacement.clone();
    } else if let Some(fields) = patch.get("fields").and_then(Value::as_object) {
        if let Some(object) = target.as_object_mut() {
            for (name, patch) in fields {
                if patch.is_null() {
                    object.remove(name);
                } else {
                    apply_patch(object.entry(name).or_insert(Value::Null), patch.clone());
                }
            }
        }
    } else {
        *target = patch;
    }
}

fn invalid(message: &str) -> AppError {
    AppError::new(ErrorCode::ConfigInvalid, message)
}

#[test]
fn legacy_absence_does_not_generate_removal_patches_for_new_state_fields(
) -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("fresh.json");
    initialize_v3_overrides(&path)?;
    let overrides: Value = serde_json::from_slice(&fs::read(path)?)?;
    for (id, spec) in builtin_drivers()? {
        for field in ["resumeArgs", "state"] {
            if spec.get(field).is_some() {
                assert!(
                    overrides["executables"][&id]["patch"]["fields"]
                        .get(field)
                        .is_none(),
                    "{id}.{field}"
                );
            }
        }
    }
    Ok(())
}
