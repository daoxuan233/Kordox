use std::collections::BTreeMap;

use arr_cnp::node::DriverProbeResult;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub use crate::storage::repo::devices::SshMode;
use crate::{
    aliases::model::{Alias, AliasConfig, EffortConfig, EnvConfig, Node, Runner, SeatMode},
    error::AppError,
    ipc::dto::VerifiedLevel,
    storage::{
        repo::devices::{DeviceEndpoint, DeviceRecord},
        Storage,
    },
    transport,
};

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DeviceView {
    pub id: String,
    pub display_name: String,
    pub os: String,
    pub arch: String,
    pub transport_kind: String,
    pub endpoint: DeviceEndpoint,
    pub pubkey: Option<String>,
    pub enabled: bool,
    pub last_seen_at: Option<i64>,
    pub executors: Vec<DriverProbeResult>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[serde(rename_all = "camelCase")]
pub struct DeviceAddSshReq {
    pub target: String,
    #[ts(optional)]
    pub port: Option<u16>,
    #[ts(optional)]
    pub display_name: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub mode: Option<SshMode>,
    #[serde(default)]
    #[ts(optional)]
    pub skip_probe: Option<bool>,
    #[ts(optional)]
    pub os: Option<String>,
    #[ts(optional)]
    pub arch: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[serde(rename_all = "camelCase")]
pub struct DevicePairLanReq {
    pub address: String,
    pub pair_code: String,
    #[ts(optional)]
    pub fingerprint: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[serde(rename_all = "camelCase")]
pub struct DeviceRemoveReq {
    pub id: String,
}

pub async fn view(storage: &Storage, record: DeviceRecord) -> Result<DeviceView, AppError> {
    let executors = storage
        .list_device_executors(&record.id)
        .await?
        .into_iter()
        .map(|row| row.probe)
        .collect();
    Ok(DeviceView {
        id: record.id,
        display_name: record.display_name,
        os: record.os,
        arch: record.arch,
        transport_kind: record.endpoint.kind().into(),
        endpoint: record.endpoint,
        pubkey: record.pubkey,
        enabled: record.enabled,
        last_seen_at: record.last_seen_at,
        executors,
    })
}

pub async fn list(storage: &Storage) -> Result<Vec<DeviceView>, AppError> {
    let mut records = storage.list_devices().await?;
    if !records.iter().any(|record| record.id == "local") {
        records.insert(
            0,
            DeviceRecord {
                id: "local".into(),
                display_name: "Local".into(),
                os: std::env::consts::OS.into(),
                arch: std::env::consts::ARCH.into(),
                endpoint: DeviceEndpoint::Local,
                pubkey: None,
                enabled: true,
                last_seen_at: None,
            },
        );
    }
    let mut devices = Vec::with_capacity(records.len());
    for record in records {
        devices.push(view(storage, record).await?);
    }
    Ok(devices)
}

pub(crate) async fn add_routes(
    storage: &Storage,
    config: &mut AliasConfig,
) -> Result<(), AppError> {
    let neutral = config.routing.seat_mode == SeatMode::Neutral;
    let allow_implicit_remote = config.remote_fallback_enabled();
    for record in storage.list_devices().await? {
        let transport_id = record.endpoint.kind();
        if !matches!(transport_id, "lan" | "ssh") || config.nodes.contains_key(&record.id) {
            continue;
        }
        let executors = storage.list_device_executors(&record.id).await?;
        let (agents, providers) = transport::device_routes(executors.iter().map(|row| {
            let mut probe = row.probe.clone();
            // A CLI-only report can use existing aliases, not invent model evidence.
            if neutral && probe.models.is_empty() && probe.providers.is_empty() {
                if let Some(provider) = config
                    .executables
                    .get(&probe.driver_id)
                    .and_then(|exe| exe.sole_provider())
                {
                    probe.providers.push(provider.to_owned());
                }
            }
            probe
        }));
        let write = matches!(
            record.endpoint,
            DeviceEndpoint::Lan { .. }
                | DeviceEndpoint::Ssh {
                    mode: SshMode::Asnode,
                    ..
                }
        );
        let runner = config
            .runners
            .entry(transport_id.into())
            .or_insert_with(|| Runner {
                display: transport_id.to_uppercase(),
                enabled: true,
                command: None,
                env: EnvConfig::default(),
                timeout_sec: None,
                max_concurrent: Some(4),
                options: Default::default(),
            });
        config.nodes.insert(
            record.id.clone(),
            Node {
                display: record.display_name,
                runner: transport_id.into(),
                enabled: record.enabled,
                providers: providers.clone(),
                agents: agents.clone(),
                max_concurrent: Some(4),
            },
        );
        if write {
            config.cnp_write_nodes.insert(record.id.clone());
        }
        let available = record.enabled && runner.enabled;
        if neutral && !available {
            continue;
        }
        let mut aliases = Vec::new();
        for executor in &executors {
            let driver = &executor.probe.driver_id;
            if !agents.contains(driver) {
                continue;
            }
            let Some(executable) = config.executables.get(driver) else {
                continue;
            };
            let Some(provider) = executor
                .probe
                .providers
                .iter()
                .find(|provider| executable.supports_providers.contains(provider))
            else {
                continue;
            };
            for model in &executor.probe.models {
                if !arr_types::drivers::valid_model(model) {
                    continue;
                }
                let id = format!("remote/{driver}/{model}");
                config.aliases.entry(id.clone()).or_insert_with(|| Alias {
                    account: None,
                    display: model.clone(),
                    provider: provider.clone(),
                    executable: driver.clone(),
                    enabled: true,
                    cli_model: Some(model.clone()),
                    notes: None,
                    efforts: config
                        .efforts
                        .iter()
                        .map(|key| {
                            (
                                key.clone(),
                                EffortConfig {
                                    cli_model: None,
                                    arg: None,
                                    verified: VerifiedLevel::Listed,
                                    verified_at: None,
                                    verified_via: Some(format!("node:{}", record.id)),
                                },
                            )
                        })
                        .collect::<BTreeMap<_, _>>(),
                });
                if !neutral {
                    aliases.push((id, provider.clone()));
                }
            }
        }
        for (role_id, role) in &mut config.roles {
            // Neutral membership is rebuilt once, after all devices have been seen.
            if neutral
                || role
                    .providers
                    .iter()
                    .any(|provider| providers.contains(provider))
            {
                if !neutral {
                    role.nodes.push(record.id.clone());
                }
                if allow_implicit_remote && role.default.node.is_empty() && available {
                    if let Some(alias) = config.aliases.get(&role.default.alias).filter(|alias| {
                        alias.enabled
                            && (neutral || role.providers.contains(&alias.provider))
                            && providers.contains(&alias.provider)
                            && agents.contains(&alias.executable)
                            && config
                                .executables
                                .get(&alias.executable)
                                .is_some_and(|exe| exe.enabled)
                    }) {
                        if let Some(proof) = alias.efforts.get(&role.default.effort) {
                            let model = proof.cli_model.as_deref().or(alias.cli_model.as_deref());
                            let placement =
                                config.runtime_policy.as_ref().map_or(Ok(()), |policy| {
                                    policy.check_placement(
                                        crate::policy::PlacementTarget::new(
                                            Some(&alias.provider),
                                            &alias.executable,
                                            model,
                                            &record.id,
                                            false,
                                        ),
                                        &serde_json::Value::Null,
                                        None,
                                    )
                                });
                            match placement {
                                Ok(()) => {
                                    tracing::info!(role = %role_id, device = %record.id,
                                        "Using a compatible remote device because the role has no default node");
                                    role.default.node.clone_from(&record.id);
                                }
                                Err(error) => {
                                    tracing::warn!(role = %role_id, device = %record.id, code = ?error.code,
                                    "Placement policy prevents automatic remote selection; choose a device explicitly")
                                }
                            }
                        }
                    }
                }
            }
            for (id, provider) in &aliases {
                if role.providers.contains(provider) && !role.aliases.contains(id) {
                    role.aliases.push(id.clone());
                }
            }
        }
    }
    Ok(())
}
