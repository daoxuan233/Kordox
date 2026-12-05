use std::{
    ffi::OsString,
    path::{Path, PathBuf},
    time::Duration,
};

use serde_json::{json, Value};

use crate::{
    aliases::{
        model::{AliasConfig, EnvConfig},
        resolve::{env_plan_for_driver, which_path},
    },
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ipc::dto::{DriverProbeReq, DriverProbeResult, ProgramKind, TranscriptStream},
    policy::PolicyEngine,
    runner::{
        contract::{ArgTemplate, PromptDelivery, RawLine, RuntimeSlot},
        local_cli::check_delivery,
        probe::{
            collect_probe_output, successful_reply, version, LIVE_TIMEOUT, PASSIVE_TIMEOUT, PROMPT,
        },
        supervisor::{ProcessSupervisor, SpawnSpec, StdinInput, StdinPlan},
    },
    storage::{repo::cli_probes::CliProbe, Storage},
};

use super::{command_is_anthropic, invalid, valid_model, DriverSpec};

pub async fn probe_driver(
    db: &Storage,
    config: &AliasConfig,
    req: DriverProbeReq,
) -> Result<DriverProbeResult, AppError> {
    let driver = db
        .get_custom_driver(&req.id)
        .await?
        .ok_or_else(|| AppError::new(ErrorCode::NotFound, "Custom driver was not found"))?;
    if !driver.enabled
        || config.executables.contains_key(&req.id)
        || config.aliases.contains_key(&req.id)
    {
        return Err(AppError::new(
            ErrorCode::ExecutableDisabled,
            "Custom driver is disabled or its ID conflicts with an existing alias",
        ));
    }
    if req
        .model
        .as_deref()
        .is_some_and(|model| !valid_model(model))
    {
        return Err(invalid("Invalid model ID"));
    }
    driver.spec.validate()?;
    db.probe_consent(req.live).await?;
    let policy = PolicyEngine::load(db).await?;
    let mut result = DriverProbeResult {
        id: req.id,
        resolved_path: None,
        version: None,
        models: Vec::new(),
        authenticated: None,
        live_ok: None,
        error: None,
        probed_at: now_utc_ms(),
    };
    let mut kind = None;
    if let Err(error) = inspect(
        config,
        &policy,
        &driver.spec,
        req.live,
        req.model.as_deref(),
        &mut result,
        &mut kind,
    )
    .await
    {
        result.error = Some(error);
    }
    db.record_custom_driver_probe(
        driver,
        CliProbe {
            executable: result.id.clone(),
            resolved_path: result.resolved_path.clone(),
            program_kind: kind,
            version: result.version.clone(),
        ok: result.error.is_none() && result.authenticated != Some(false),
            live: req.live,
            error_code: result.error.as_ref().map(|error| error.code),
            detail: Some(json!({
                "models": result.models,
            "summary": result.error.as_ref().map(|error| error.message.as_str())
                .or((result.authenticated == Some(false)).then_some("CLI authentication check failed")),
                "authenticated": result.authenticated,
                "liveOk": result.live_ok,
            })),
            probed_at: result.probed_at,
        },
    )
    .await?;
    Ok(result)
}

async fn inspect(
    config: &AliasConfig,
    policy: &PolicyEngine,
    spec: &DriverSpec,
    live: bool,
    model: Option<&str>,
    report: &mut DriverProbeResult,
    kind: &mut Option<ProgramKind>,
) -> Result<(), AppError> {
    let (program, program_kind) = which_path(&spec.command)
        .ok_or_else(|| AppError::new(ErrorCode::ExecutableNotFound, "Custom CLI was not found"))?;
    let denied = policy.denied_programs(config);
    if !policy.profile().rules.allow_local_anthropic
        && (command_is_anthropic(Path::new(&spec.command))
            || command_is_anthropic(&program)
            || denied.contains(&program))
    {
        return Err(AppError::new(
            ErrorCode::LocalAnthropicForbidden,
            "Local Anthropic execution is forbidden (U-01)",
        ));
    }
    *kind = Some(program_kind);
    report.resolved_path = Some(program.to_string_lossy().into_owned());
    let dir = tempfile::Builder::new()
        .prefix("arrangement-driver-")
        .tempdir()
        .map_err(|_| {
            AppError::new(
                ErrorCode::ProcessSpawnFailed,
                "Could not create the driver probe directory",
            )
        })?;
    let process = ProbeProcess {
        supervisor: ProcessSupervisor::new()?,
        config,
        allow: policy
            .profile()
            .passthrough_allowlist
            .get(&spec.id)
            .map_or(&[], Vec::as_slice),
        program,
        kind: program_kind,
        denied,
        cwd: dunce::canonicalize(dir.path())
            .map_err(|_| invalid("Invalid probe working directory"))?,
    };
    let output = process.passive(&spec.probe.version_args).await?;
    report.version = Some(
        version(&output).ok_or_else(|| probe_error("CLI did not report a recognizable version"))?,
    );
    let mut catalogue_error = None;
    if let Some(args) = &spec.probe.list_models_args {
        match process.passive(args).await {
            Ok(output) => report.models = model_list(&output),
            Err(error) => catalogue_error = Some(error),
        }
    }
    if let Some(args) = &spec.probe.auth_check_args {
        report.authenticated = Some(process.passive(args).await.is_ok());
    }
    if live {
        let model = model
            .or(spec.default_model.as_deref())
            .or_else(|| report.models.first().map(String::as_str));
        let outcome = process.live(spec, model).await;
        report.live_ok = Some(outcome.is_ok());
        outcome?;
    }
    catalogue_error.map_or(Ok(()), Err)
}

struct ProbeProcess<'a> {
    supervisor: ProcessSupervisor,
    config: &'a AliasConfig,
    allow: &'a [String],
    program: PathBuf,
    kind: ProgramKind,
    denied: Vec<PathBuf>,
    cwd: PathBuf,
}

impl ProbeProcess<'_> {
    fn spawn_spec(&self, env: &EnvConfig, timeout: Duration) -> Result<SpawnSpec, AppError> {
        let (env, _) = env_plan_for_driver(&self.config.policies.env_strip, env, self.allow)?;
        let mut process = SpawnSpec::new(self.program.clone(), self.cwd.clone(), env);
        process.timeout = timeout;
        process.deny_programs.clone_from(&self.denied);
        Ok(process)
    }

    async fn passive(&self, args: &[String]) -> Result<Vec<RawLine>, AppError> {
        let mut process = self.spawn_spec(&EnvConfig::default(), PASSIVE_TIMEOUT)?;
        process.args = args.iter().map(OsString::from).collect();
        collect_probe_output(&self.supervisor, process, &[]).await
    }

    async fn live(&self, spec: &DriverSpec, model: Option<&str>) -> Result<(), AppError> {
        let invocation = spec.invocation(model, "medium")?;
        check_delivery(self.kind, &invocation.prompt)?;
        let mut process = self.spawn_spec(&invocation.env, LIVE_TIMEOUT.min(spec.timeout()))?;
        for arg in invocation.args {
            match arg {
                ArgTemplate::Lit(text) => process.args.push(text.into()),
                ArgTemplate::Runtime(RuntimeSlot::PromptFile) => {
                    let path = self.cwd.join("prompt.txt");
                    tokio::fs::write(&path, PROMPT)
                        .await
                        .map_err(|_| invalid("Could not prepare the driver probe prompt"))?;
                    process.args.push(path.into_os_string());
                }
                _ => return Err(invalid("Unexpected driver probe argument")),
            }
        }
        match invocation.prompt {
            PromptDelivery::Stdin { .. } => {
                process.stdin =
                    StdinPlan::WriteAndClose(StdinInput::Bytes(PROMPT.as_bytes().to_vec()))
            }
            PromptDelivery::Arg { .. } => process.args.push(PROMPT.into()),
            PromptDelivery::FileRef => {}
        }
        let output = collect_probe_output(&self.supervisor, process, &[]).await?;
        if successful_reply(spec.invoke.output_parser, &output) {
            Ok(())
        } else {
            Err(probe_error("CLI did not return the expected final reply"))
        }
    }
}

fn model_list(lines: &[RawLine]) -> Vec<String> {
    let stdout: Vec<_> = lines
        .iter()
        .filter(|line| line.stream == TranscriptStream::Stdout)
        .flat_map(|line| line.bytes.iter().copied())
        .collect();
    let Ok(text) = std::str::from_utf8(&stdout) else {
        return Vec::new();
    };
    let json = serde_json::from_str::<Value>(text).ok();
    let catalog = json.as_ref().and_then(|json| {
        json.as_array()
            .or_else(|| json["models"].as_array())
            .or_else(|| json["data"].as_array())
    });
    let mut models = Vec::new();
    let mut push = |model: &str| {
        if models.len() < 256 && valid_model(model) && !models.iter().any(|id| id == model) {
            models.push(model.to_owned());
        }
    };
    if let Some(catalog) = catalog {
        for model in catalog {
            if let Some(id) = model
                .as_str()
                .or_else(|| model["id"].as_str())
                .or_else(|| model["name"].as_str())
            {
                push(id);
            }
        }
    } else if json.is_none() {
        for line in text
            .lines()
            .map(str::trim)
            .filter(|text| !text.eq_ignore_ascii_case("name"))
        {
            if let Some((model, _)) = line.split_once('\t') {
                if !model.eq_ignore_ascii_case("name") {
                    push(model);
                }
            } else {
                push(line);
            }
        }
    }
    models
}

fn probe_error(message: &'static str) -> AppError {
    AppError::new(ErrorCode::ProcessExitNonZero, message)
}
