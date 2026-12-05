#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]
use arr_core::{
    aliases::validate::load_config,
    config_v3::migrate_legacy_aliases_to_v3,
    ipc::dto::{AuditLogQueryReq, PolicyUpdateReq},
    paths::AppPaths,
    policy::PolicyPresetId,
    storage::Storage,
};
use serde_json::{json, Value};
use std::{fs, path::Path};

#[tokio::test]
async fn migration_preserves_overrides_and_records_one_audit(
) -> Result<(), Box<dyn std::error::Error>> {
    for (allowed, preset) in [
        (false, PolicyPresetId::Strict),
        (true, PolicyPresetId::Standard),
    ] {
        let dir = tempfile::tempdir()?;
        let paths = paths(dir.path());
        let db = Storage::init(&paths)?;
        let overrides = dir.path().join("v3/overrides.json");
        assert!(
            migrate_legacy_aliases_to_v3(&db, &paths.aliases_path, &overrides)
                .await?
                .is_none()
        );

        let mut legacy: Value =
            serde_json::from_str(include_str!("../../../config/model-aliases.json"))?;
        legacy["policies"]["allowLocalAnthropic"] = json!(allowed);
        legacy["executables"]["test-driver"] = legacy["executables"]["agy"].clone();
        legacy["executables"]["test-driver"]["command"] = json!("fixture-custom");
        legacy["executables"]["agy"]["command"] = json!("custom-agy");
        legacy["executables"]["agy"]["invoke"]["baseArgs"][0] = json!("--format");
        legacy["executables"]["agy"]["addedField"] = Value::Null;
        legacy["aliases"]["hydrogen"]["display"] = json!("User Alias");
        let bytes = serde_json::to_vec(&legacy)?;
        fs::write(&paths.aliases_path, &bytes)?;

        let (first, second) = tokio::join!(
            migrate_legacy_aliases_to_v3(&db, &paths.aliases_path, &overrides),
            migrate_legacy_aliases_to_v3(&db, &paths.aliases_path, &overrides),
        );
        assert_eq!(first?, Some(overrides.clone()));
        assert_eq!(second?, Some(overrides.clone()));
        assert_eq!(db.active_policy().await?.id, preset);
        assert_eq!(fs::read(&paths.aliases_path)?, bytes);

        let persisted = fs::read(&overrides)?;
        let raw: Value = serde_json::from_slice(&persisted)?;
        assert_eq!(raw["schemaVersion"], "3.0");
        assert_eq!(raw["executables"]["test-driver"]["source"], "user");
        let (loaded, _) = load_config(&persisted)
            .map_err(|_| std::io::Error::other("invalid migrated config"))?;
        assert_eq!(
            loaded.executables["test-driver"].command.as_deref(),
            Some("fixture-custom")
        );
        assert_eq!(
            loaded.executables["agy"].command.as_deref(),
            Some("custom-agy")
        );
        assert_eq!(loaded.aliases["hydrogen"].display, "User Alias");

        db.update_policy(PolicyUpdateReq {
            id: PolicyPresetId::Custom,
            rules: None,
            passthrough_allowlist: None,
        })
        .await?;
        fs::write(&paths.aliases_path, b"changed legacy backup")?;
        assert_eq!(
            migrate_legacy_aliases_to_v3(&db, &paths.aliases_path, &overrides).await?,
            Some(overrides.clone())
        );
        assert_eq!(db.active_policy().await?.id, PolicyPresetId::Custom);
        assert_eq!(fs::read(overrides)?, persisted);
        let audits = db
            .query_audit_logs(AuditLogQueryReq {
                action: Some("v3_config_migrated".into()),
                ..Default::default()
            })
            .await?;
        assert_eq!(audits.total, 1);
    }
    Ok(())
}

fn paths(root: &Path) -> AppPaths {
    AppPaths {
        data_dir: root.to_owned(),
        db_path: root.join("test.db"),
        log_dir: root.join("logs"),
        config_dir: root.join("config"),
        aliases_path: root.join("aliases.json"),
        temp_dir: root.join("temp"),
        sandbox_work_dir: root.join("work"),
    }
}
