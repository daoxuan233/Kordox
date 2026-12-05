use std::{collections::BTreeMap, path::Path, time::Duration};

use arr_cnp::{
    error::{AppError, ErrorCode},
    node::{DriverProbeResult, RunStart, WriteScope},
};
use arr_drivers::{
    catalog,
    clock::now_utc_ms,
    drivers::valid_model,
    environment::{env_plan, EnvConfig, EnvStrip},
    runner::{
        contract::{ParserId, ProgramKind},
        probe::{collect_probe_output, version, PASSIVE_TIMEOUT},
        supervisor::{resolve_program, ProcessSupervisor, SpawnSpec, StdinInput, StdinPlan},
    },
};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogDriver {
    command: String,
    supports_providers: Vec<String>,
    #[serde(default)]
    probe: CatalogProbe,
    invoke: CatalogInvoke,
    #[serde(default)]
    profiles: BTreeMap<String, CatalogProfile>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogProbe {
    version_args: Vec<String>,
    list_models_args: Option<Vec<String>>,
}

impl Default for CatalogProbe {
    fn default() -> Self {
        Self {
            version_args: vec!["--version".into()],
            list_models_args: None,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogInvoke {
    parser: ParserId,
    base_args: Vec<String>,
    effort_args: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogProfile {
    extra_args: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DriverOverride {
    command: String,
    list_models_args: Option<Vec<String>>,
}

pub struct Drivers(BTreeMap<String, CatalogDriver>);

impl Drivers {
    pub fn load(root: &Path) -> Result<Self, AppError> {
        let mut drivers = catalog::builtin_drivers()
            .map_err(|_| invalid_catalog())?
            .into_iter()
            .map(|(id, row)| {
                serde_json::from_value(row)
                    .map(|driver| (id, driver))
                    .map_err(|error| {
                        AppError::new(
                            ErrorCode::ConfigInvalid,
                            format!("Invalid bundled node driver: {error}"),
                        )
                    })
            })
            .collect::<Result<BTreeMap<String, CatalogDriver>, AppError>>()?;
        let overrides: BTreeMap<String, DriverOverride> =
            match std::fs::read(root.join("drivers.json")) {
                Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| {
                    AppError::new(
                        ErrorCode::ConfigInvalid,
                        format!(
                            "Invalid node driver override at line {}, column {}",
                            error.line(),
                            error.column()
                        ),
                    )
                })?,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
                Err(_) => return Err(invalid_catalog()),
            };
        for (id, config) in overrides {
            let driver = drivers.get_mut(&id).ok_or_else(invalid_catalog)?;
            driver.command = config.command;
            if config.list_models_args.is_some() {
                driver.probe.list_models_args = config.list_models_args;
            }
        }
        Ok(Self(drivers))
    }

    pub fn ids(&self) -> Vec<String> {
        self.0.keys().cloned().collect()
    }

    pub async fn probe(
        &self,
        supervisor: &ProcessSupervisor,
        root: &Path,
        filter: Option<&str>,
    ) -> Result<Vec<DriverProbeResult>, AppError> {
        if filter.is_some_and(|id| !self.0.contains_key(id)) {
            return Err(AppError::new(ErrorCode::NotFound, "Node driver is unknown"));
        }
        let mut result = Vec::new();
        for (id, driver) in &self.0 {
            if filter.is_some_and(|chosen| chosen != id) {
                continue;
            }
            let Ok((program, _)) = resolve_program(&driver.command) else {
                continue;
            };
            let (env, _) = env_plan(&EnvStrip::default(), &EnvConfig::default())?;
            let mut spec = SpawnSpec::new(program.clone(), root.into(), env.clone());
            spec.args = driver.probe.version_args.iter().map(Into::into).collect();
            spec.timeout = PASSIVE_TIMEOUT;
            let Ok(lines) = collect_probe_output(supervisor, spec, &[]).await else {
                continue;
            };
            let models = if let Some(args) = &driver.probe.list_models_args {
                let mut spec = SpawnSpec::new(program.clone(), root.into(), env);
                spec.timeout = PASSIVE_TIMEOUT;
                spec.args = args.iter().map(Into::into).collect();
                parse_models(
                    &collect_probe_output(supervisor, spec, &[])
                        .await
                        .unwrap_or_default(),
                )
            } else {
                Vec::new()
            };
            result.push(DriverProbeResult {
                driver_id: id.clone(),
                resolved_path: program.to_string_lossy().into_owned(),
                version: version(&lines),
                models,
                providers: driver.supports_providers.clone(),
                last_probed_at: now_utc_ms(),
            });
        }
        Ok(result)
    }

    pub fn invocation(
        &self,
        run: &RunStart,
        cwd: &Path,
        timeout: Duration,
    ) -> Result<(SpawnSpec, ParserId), AppError> {
        let driver = self.0.get(&run.driver_id).ok_or_else(invalid_catalog)?;
        if !valid_model(&run.model) || run.prompt.contains('\0') || run.prompt.len() > 1024 * 1024 {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "Invalid node model or prompt",
            ));
        }
        if let Some(hit) = arr_drivers::guard::scan_command(run.prompt.trim(), cwd) {
            return Err(hit.error());
        }
        // Only these profiles impose an execution restriction at the CLI boundary.
        let profile = match (run.driver_id.as_str(), run.write_scope) {
            ("codex", WriteScope::WorkspaceWrite) => "sandbox-write",
            ("codex" | "claude", WriteScope::ReadOnly) => "readonly-chat",
            _ => {
                return Err(AppError::new(
                    ErrorCode::ExecutionModeForbidden,
                    "Driver has no node-enforceable sandbox for this scope",
                ))
            }
        };
        let (program, kind) = resolve_program(&driver.command)?;
        if matches!(kind, ProgramKind::Cmd | ProgramKind::Bat) {
            return Err(AppError::new(
                ErrorCode::UnsafeArgument,
                "CNP runs require a native driver executable",
            ));
        }
        let effort = match run.effort {
            arr_cnp::types::Effort::Low => "low",
            arr_cnp::types::Effort::Medium => "medium",
            arr_cnp::types::Effort::High => "high",
            arr_cnp::types::Effort::Xhigh => "xhigh",
            arr_cnp::types::Effort::Max => "max",
        };
        let extras = &driver
            .profiles
            .get(profile)
            .ok_or_else(invalid_catalog)?
            .extra_args;
        let args = driver
            .invoke
            .base_args
            .iter()
            .chain(&driver.invoke.effort_args)
            .map(|arg| {
                arg.replace("{cliModel}", &run.model)
                    .replace("{effort}", effort)
            })
            .chain(catalog::platform_profile_args(extras, std::env::consts::OS))
            .chain(
                (run.write_scope == WriteScope::WorkspaceWrite)
                    .then_some([
                        "-c",
                        "sandbox_workspace_write.exclude_tmpdir_env_var=true",
                        "-c",
                        "sandbox_workspace_write.exclude_slash_tmp=true",
                    ])
                    .into_iter()
                    .flatten()
                    .map(str::to_owned),
            )
            .chain(match run.driver_id.as_str() {
                "codex" => vec!["-".into()],
                // Claude plan mode still exposes tools. Disable the tool and MCP sets
                // for headless chat, where the controller supplies all input.
                "claude" => vec!["--tools".into(), "".into(), "--strict-mcp-config".into()],
                _ => Vec::new(),
            })
            .map(Into::into)
            .collect();
        let (env, _) = env_plan(&EnvStrip::default(), &EnvConfig::default())?;
        let mut spec = SpawnSpec::new(program, cwd.into(), env);
        spec.args = args;
        spec.timeout = timeout;
        spec.stdin = StdinPlan::WriteAndClose(StdinInput::Bytes(run.prompt.as_bytes().to_vec()));
        Ok((spec, driver.invoke.parser))
    }
}

fn parse_models(lines: &[arr_cnp::execution::RawLine]) -> Vec<String> {
    let mut models = std::collections::BTreeSet::new();
    for line in lines
        .iter()
        .filter(|line| line.stream == arr_cnp::types::TranscriptStream::Stdout)
    {
        if let Ok(value) = serde_json::from_slice::<serde_json::Value>(&line.bytes) {
            if let Some(list) = value.as_array().or_else(|| value["models"].as_array()) {
                models.extend(
                    list.iter()
                        .filter_map(|item| item.as_str().or_else(|| item["id"].as_str()))
                        .filter(|id| valid_model(id))
                        .map(str::to_owned),
                );
            }
        } else if let Ok(text) = std::str::from_utf8(&line.bytes) {
            models.extend(
                text.lines()
                    .map(str::trim)
                    .filter(|id| valid_model(id))
                    .map(str::to_owned),
            );
        }
    }
    models.into_iter().take(256).collect()
}

fn invalid_catalog() -> AppError {
    AppError::new(
        ErrorCode::ConfigInvalid,
        "Invalid local node driver catalog",
    )
}
