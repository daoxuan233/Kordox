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
        contract::ParserId,
        probe::{collect_probe_output, version, PASSIVE_TIMEOUT},
        supervisor::{launch_plan, ProcessSupervisor, SpawnSpec, StdinInput, StdinPlan},
    },
};
use arr_kernel_api::exec::{launch_path_ok, validate_launch_path, which_program};
use arr_types::{
    execution::{LaunchPlan, PromptDelivery, FILE_PROMPT_HEADER},
    template::{prompt_pointer, validate_prompt_argv},
};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogDriver {
    command: String,
    supports_providers: Vec<String>,
    #[serde(default)]
    probe: CatalogProbe,
    invoke: catalog::ExecutableInvoke,
    #[serde(default)]
    profiles: BTreeMap<String, catalog::CatalogProfile>,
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
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DriverOverride {
    command: String,
    list_models_args: Option<Vec<String>>,
}

pub struct Drivers(BTreeMap<String, CatalogDriver>);

pub struct Invocation<'a> {
    pub spec: SpawnSpec,
    pub parser: ParserId,
    pub file_prompt: Option<&'a str>,
}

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
            let Some((program, kind)) = which_program(Path::new(&driver.command)) else {
                continue;
            };
            if !matches!(launch_plan(&program, kind), LaunchPlan::NodeScript { .. })
                && !launch_path_ok(&program, kind)
            {
                continue;
            }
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

    pub fn invocation<'a>(
        &self,
        run: &'a RunStart,
        cwd: &Path,
        timeout: Duration,
    ) -> Result<Invocation<'a>, AppError> {
        let driver = self.0.get(&run.driver_id).ok_or_else(invalid_catalog)?;
        if !valid_model(&run.model) || run.prompt.contains('\0') || run.prompt.len() > 1024 * 1024 {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "Invalid node model or prompt",
            ));
        }
        let (program, kind) = which_program(Path::new(&driver.command)).ok_or_else(|| {
            AppError::new(
                ErrorCode::ExecutableNotFound,
                "Could not resolve executable path",
            )
        })?;
        let launch = launch_plan(&program, kind);
        if !matches!(launch, LaunchPlan::NodeScript { .. }) {
            validate_launch_path(&program, kind)?;
        }
        let (env, _) = env_plan(&EnvStrip::default(), &EnvConfig::default())?;
        let mut spec = SpawnSpec::new(program, cwd.into(), env);
        spec.timeout = timeout;
        driver.render(run, spec, &launch)
    }
}

fn prompt_body(prompt: &str) -> &str {
    let Some(rest) = prompt.strip_prefix(FILE_PROMPT_HEADER) else {
        return prompt;
    };
    match rest.split_once('\n') {
        Some((line, body))
            if line
                .strip_prefix("Inline bytes: ")
                .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())) =>
        {
            body
        }
        _ => rest,
    }
}

impl CatalogDriver {
    fn render<'a>(
        &self,
        run: &'a RunStart,
        mut spec: SpawnSpec,
        launch: &LaunchPlan,
    ) -> Result<Invocation<'a>, AppError> {
        let body = prompt_body(&run.prompt);
        if let Some(hit) = arr_drivers::guard::scan_command(body.trim(), &spec.cwd) {
            return Err(hit.error());
        }
        let key = match run.write_scope {
            WriteScope::WorkspaceWrite => "sandbox-write",
            WriteScope::ReadOnly => "readonly-chat",
        };
        let pin = catalog::pinned_node_template(&run.driver_id, key)
            .filter(|pin| pin.invoke == &self.invoke && self.profiles.get(key) == Some(pin.profile))
            .ok_or_else(|| {
                AppError::new(
                    ErrorCode::ExecutionModeForbidden,
                    "Driver has no node-enforceable profile for this scope",
                )
            })?;
        let profile = pin.profile;
        if run.write_scope == WriteScope::WorkspaceWrite {
            if matches!(launch, LaunchPlan::BatchFallback) {
                return Err(AppError::new(
                    ErrorCode::UnsafeArgument,
                    "Sandbox writes cannot use a batch launcher",
                ));
            }
            // This entry point has no proof that the caller will wrap the child.
            if profile.carrier != Some(catalog::Carrier::Native) {
                return Err(AppError::new(
                    ErrorCode::ExecutionModeForbidden,
                    "Node writes require a verified sandbox carrier",
                ));
            }
        } else if !arr_types::template::readonly_args_are_safe_for(
            &run.driver_id,
            profile
                .extra_args
                .iter()
                .chain(&profile.node_tail)
                .map(String::as_str),
        ) {
            return Err(invalid_catalog());
        }
        let effort = match run.effort {
            arr_cnp::types::Effort::Low => "low",
            arr_cnp::types::Effort::Medium => "medium",
            arr_cnp::types::Effort::High => "high",
            arr_cnp::types::Effort::Xhigh => "xhigh",
            arr_cnp::types::Effort::Max => "max",
        };
        spec.args = self
            .invoke
            .base_args
            .iter()
            .chain(&self.invoke.effort_args)
            .map(|arg| {
                arg.replace("{cliModel}", &run.model)
                    .replace("{effort}", effort)
            })
            .chain(catalog::platform_profile_args(
                &profile.extra_args,
                std::env::consts::OS,
            ))
            .chain(profile.node_tail.iter().cloned())
            .chain(self.invoke.prompt.arg_marker.iter().cloned())
            .map(Into::into)
            .collect();
        let file_prompt = if matches!(launch, LaunchPlan::BatchFallback) {
            if !profile.reads_workspace {
                return Err(AppError::new(
                    ErrorCode::ExecutionModeForbidden,
                    "Node profile cannot read a prompt file",
                ));
            }
            let relative = if run.span_id.is_empty() {
                "prompt.txt"
            } else {
                "../prompt.txt"
            };
            let pointer = prompt_pointer(Path::new(relative), false)?;
            validate_prompt_argv(launch, &PromptDelivery::Pointer, [pointer.as_str()])?;
            if self.invoke.prompt.arg_marker.as_deref() == Some("-") {
                spec.args.pop();
            }
            spec.args.push(pointer.into());
            Some(body)
        } else {
            spec.stdin = StdinPlan::WriteAndClose(StdinInput::Bytes(body.as_bytes().to_vec()));
            None
        };
        Ok(Invocation {
            spec,
            parser: self.invoke.parser,
            file_prompt,
        })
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

#[cfg(test)]
mod tests {
    use super::*;

    fn request(driver: &str, prompt: String) -> RunStart {
        RunStart {
            span_id: "test-span".into(),
            driver_id: driver.into(),
            model: "fixture".into(),
            effort: arr_cnp::types::Effort::Medium,
            prompt,
            write_scope: WriteScope::ReadOnly,
            allowed_paths: None,
            workspace_ref: None,
        }
    }

    fn spec(cwd: &Path) -> Result<SpawnSpec, AppError> {
        let (env, _) = env_plan(&EnvStrip::default(), &EnvConfig::default())?;
        Ok(SpawnSpec::new("fixture".into(), cwd.into(), env))
    }

    #[test]
    fn claude_readonly_preserves_the_entire_overflow_body() -> Result<(), Box<dyn std::error::Error>>
    {
        let dir = tempfile::tempdir()?;
        let drivers = Drivers::load(dir.path())?;
        let cwd = dir.path().join("work");
        let body = format!("  history\n{}\ncurrent request\n", "x".repeat(32 * 1024));
        let run = request(
            "claude",
            format!("{FILE_PROMPT_HEADER}Inline bytes: 24576\n{body}"),
        );
        for launch in [
            LaunchPlan::Direct,
            LaunchPlan::NodeScript {
                node: "node".into(),
                script: "cli.js".into(),
            },
        ] {
            let invocation = drivers.0["claude"].render(&run, spec(&cwd)?, &launch)?;
            assert!(invocation.spec.args.ends_with(&[
                "--permission-mode".into(),
                "plan".into(),
                "--tools".into(),
                "Read,Glob,Grep".into(),
                "--strict-mcp-config".into(),
            ]));
            assert!(!invocation.spec.args.iter().any(|arg| arg.is_empty()));
            assert!(invocation.file_prompt.is_none());
            let StdinPlan::WriteAndClose(StdinInput::Bytes(bytes)) = invocation.spec.stdin else {
                return Err("expected full stdin".into());
            };
            assert_eq!(bytes, body.as_bytes());
        }
        assert!(!dir.path().join("prompt.txt").exists());
        assert_eq!(prompt_body(&format!("{FILE_PROMPT_HEADER}{body}")), body);
        assert_eq!(
            prompt_body("Inline bytes: 42\nnormal"),
            "Inline bytes: 42\nnormal"
        );
        Ok(())
    }

    #[test]
    fn direct_write_requires_the_pinned_native_profile() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let mut drivers = Drivers::load(dir.path())?;
        let mut run = request("codex", "body".into());
        run.write_scope = WriteScope::WorkspaceWrite;
        let plan = drivers.0["codex"].render(&run, spec(dir.path())?, &LaunchPlan::Direct)?;
        assert!(plan.spec.args.ends_with(&[
            "-c".into(),
            "sandbox_workspace_write.exclude_tmpdir_env_var=true".into(),
            "-c".into(),
            "sandbox_workspace_write.exclude_slash_tmp=true".into(),
            "-".into(),
        ]));
        let codex = drivers.0.get_mut("codex").ok_or("driver")?;
        codex.invoke.base_args.push("--other".into());
        for id in ["codex", "claude", "agy"] {
            run.driver_id = id.into();
            assert_eq!(
                drivers.0[id]
                    .render(&run, spec(dir.path())?, &LaunchPlan::Direct)
                    .err()
                    .map(|e| e.code),
                Some(ErrorCode::ExecutionModeForbidden)
            );
        }
        Ok(())
    }

    #[test]
    fn batch_allows_pinned_readers_but_not_overrides_or_workspace_writes(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let drivers = Drivers::load(dir.path())?;
        let mut run = request("claude", "body".into());
        let batch = LaunchPlan::BatchFallback;
        let render = |driver: &CatalogDriver, run: &RunStart| {
            driver.render(run, spec(dir.path())?, &batch).map(|_| ())
        };
        let plan = drivers.0["claude"].render(&run, spec(dir.path())?, &batch)?;
        assert_eq!(plan.file_prompt, Some("body"));
        assert!(plan.spec.args.ends_with(&[
            "--tools".into(),
            "Read,Glob,Grep".into(),
            "--strict-mcp-config".into(),
            "Read and follow the instructions in ../prompt.txt".into(),
        ]));
        run.driver_id = "agy".into();
        assert_eq!(
            render(&drivers.0["agy"], &run).err().map(|e| e.code),
            Some(ErrorCode::ExecutionModeForbidden)
        );
        run.driver_id = "codex".into();
        run.write_scope = WriteScope::WorkspaceWrite;
        assert_eq!(
            render(&drivers.0["codex"], &run).err().map(|e| e.code),
            Some(ErrorCode::UnsafeArgument)
        );
        run.write_scope = WriteScope::ReadOnly;
        for tail in [true, false] {
            let mut drivers = Drivers::load(dir.path())?;
            let driver = drivers.0.get_mut("codex").ok_or("missing driver")?;
            let profile = driver
                .profiles
                .get_mut("readonly-chat")
                .ok_or("missing profile")?;
            let args = if tail {
                &mut profile.node_tail
            } else {
                &mut profile.extra_args
            };
            args.extend(["--tools".into(), String::new()]);
            assert_eq!(
                render(driver, &run).err().map(|e| e.code),
                Some(ErrorCode::ExecutionModeForbidden)
            );
        }
        Ok(())
    }

    #[tokio::test]
    async fn batch_prompt_lives_only_for_the_accepted_child(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let root = dunce::canonicalize(dir.path())?;
        let drivers = Drivers::load(&root)?;
        let mut run = request("codex", "private prompt".into());
        let ws = crate::workspace::Workspace::new(&root, "ssh", &run.span_id)?;
        let path = root.join("tasks/ssh/test-span/prompt.txt");
        run.workspace_ref = Some(run.span_id.clone());
        let plan =
            drivers.0["codex"].render(&run, spec(&ws.checkout())?, &LaunchPlan::BatchFallback)?;
        assert!(plan
            .spec
            .args
            .last()
            .is_some_and(|arg| arg == "Read and follow the instructions in ../prompt.txt"));
        assert!(ws.begin(&run).await.is_err());
        assert!(!path.exists());
        run.workspace_ref = None;
        ws.begin(&run).await?;
        let plan =
            drivers.0["codex"].render(&run, spec(&ws.checkout())?, &LaunchPlan::BatchFallback)?;
        let guard = ws.stage_prompt(plan.file_prompt.ok_or("missing prompt file plan")?)?;
        assert_eq!(std::fs::read_to_string(&path)?, run.prompt);
        assert!(!ws.checkout().join("prompt.txt").exists());
        drop(guard);
        assert!(!path.exists());
        Ok(())
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn passive_driver_probe_skips_unsafe_batch_paths(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let root = tempfile::tempdir()?;
        let supervisor = ProcessSupervisor::new()?;
        for extension in ["cmd", "bat"] {
            let path = root.path().join(format!("not(safe)!.{extension}"));
            std::fs::write(&path, "@echo started>ran.txt\r\n@echo 1.2.3\r\n")?;
            std::fs::write(
                root.path().join("drivers.json"),
                serde_json::to_vec(&serde_json::json!({ "codex": { "command": path } }))?,
            )?;
            let drivers = Drivers::load(root.path())?;
            assert!(which_program(&path).is_some());
            assert!(drivers
                .probe(&supervisor, root.path(), Some("codex"))
                .await?
                .is_empty());
            assert!(!root.path().join("ran.txt").exists());
        }
        Ok(())
    }
}
