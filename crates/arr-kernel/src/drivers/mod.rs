use crate::error::AppError;
use std::collections::BTreeMap;
mod probe;
use crate::{
    aliases::model::{Alias, AliasConfig, EffortConfig, EnvConfig, Executable},
    ipc::dto::VerifiedLevel,
    storage::Storage,
};
pub use arr_types::drivers::*;
pub use probe::probe_driver;
const CUSTOM_PROVIDER: &str = "custom";
pub(crate) async fn add_routes(
    storage: &Storage,
    config: &mut AliasConfig,
) -> Result<(), AppError> {
    for CustomDriver { spec, enabled, .. } in storage.list_custom_drivers().await? {
        if config.executables.contains_key(&spec.id) || config.aliases.contains_key(&spec.id) {
            continue;
        }
        // Older declarations can fail today's write checks. Keep them visible, never routable.
        let validation = spec.validate();
        let enabled = enabled && validation.is_ok();
        let id = spec.id.clone();
        config.executables.insert(
            id.clone(),
            Executable {
                reads_agents_md: None,
                display: spec.display_name.clone(),
                command: validation.is_ok().then(|| spec.command.clone()),
                enabled,
                local_enabled: enabled,
                local_disabled_reason: validation.as_ref().err().map(ToString::to_string),
                remote_agent: None,
                supports_providers: vec![CUSTOM_PROVIDER.into()],
                invoke: None,
                probe: None,
                profiles: BTreeMap::new(),
                env: EnvConfig::default(),
                error_hints: Vec::new(),
                timeout_sec: Some(u64::from(spec.timeout_sec)),
                max_concurrent: Some(u64::from(spec.max_concurrent)),
                resume_args: None,
                state: None,
            },
        );
        if let Err(err) = validation {
            tracing::warn!(driver = %id, error = %err, "Disabled invalid stored custom driver");
            continue;
        }
        let models = storage
            .latest_cli_probe(&id, None)
            .await?
            .and_then(|record| record.probe.detail)
            .and_then(|detail| serde_json::from_value::<Vec<String>>(detail["models"].clone()).ok())
            .unwrap_or_default();
        let default = spec
            .default_model
            .clone()
            .or_else(|| models.first().cloned());
        let models = std::iter::once((id.clone(), default)).chain(
            models
                .into_iter()
                .filter(|model| valid_model(model))
                .map(|model| (format!("{id}/{model}"), Some(model))),
        );
        let mut aliases = Vec::new();
        for (alias, model) in models {
            if config.aliases.contains_key(&alias) {
                continue;
            }
            config.aliases.insert(
                alias.clone(),
                Alias {
                    account: None,
                    display: model.clone().unwrap_or_else(|| spec.display_name.clone()),
                    provider: CUSTOM_PROVIDER.into(),
                    executable: id.clone(),
                    enabled,
                    cli_model: model,
                    efforts: config
                        .efforts
                        .iter()
                        .map(|effort| {
                            (
                                effort.clone(),
                                EffortConfig {
                                    cli_model: None,
                                    arg: None,
                                    verified: VerifiedLevel::Listed,
                                    verified_at: None,
                                    verified_via: None,
                                },
                            )
                        })
                        .collect(),
                    notes: None,
                },
            );
            aliases.push(alias);
        }
        config.custom_driver_specs.insert(id, spec);
        let mut local_nodes = Vec::new();
        for (id, node) in &mut config.nodes {
            if node.runner == "local" && node.enabled {
                if !node
                    .providers
                    .iter()
                    .any(|provider| provider == CUSTOM_PROVIDER)
                {
                    node.providers.push(CUSTOM_PROVIDER.into());
                }
                local_nodes.push(id.clone());
            }
        }
        for role in config.roles.values_mut() {
            if !role
                .providers
                .iter()
                .any(|provider| provider == CUSTOM_PROVIDER)
            {
                role.providers.push(CUSTOM_PROVIDER.into());
            }
            role.aliases.extend(aliases.iter().cloned());
            for node in &local_nodes {
                if !role.nodes.contains(node) {
                    role.nodes.push(node.clone());
                }
            }
        }
    }
    Ok(())
}
