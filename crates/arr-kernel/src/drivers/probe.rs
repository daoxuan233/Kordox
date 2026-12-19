use std::{ffi::OsString, path::PathBuf, time::Duration};

use arr_kernel_api::ConfirmGate;
use serde_json::{json, Value};

use crate::{
    aliases::{
        model::{AliasConfig, EnvConfig},
        resolve::env_plan_for_driver,
    },
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ipc::dto::{DriverProbeReq, DriverProbeResult, ProgramKind, TranscriptStream},
    policy::{is_placement_error, PlacementBatch, PlacementContext, PlacementTarget, PolicyEngine},
    runner::{
        contract::RawLine,
        local_cli::render_probe,
        probe::{version, LIVE_TIMEOUT, PASSIVE_TIMEOUT, PROMPT},
    },
    storage::{repo::cli_probes::CliProbe, Storage},
};

use super::{invalid, valid_model, DriverSpec, CUSTOM_PROVIDER};
use arr_kernel_api::exec::{ExecServices, SpawnSpec};

pub async fn probe_driver(
    exec: &ExecServices,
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
    let placement = ProbePlacement {
        db,
        policy: &policy,
        spec: &driver.spec,
        scope: json!({
            "operation": "driver_probe", "live": req.live, "driver": driver.spec,
            "driverUpdatedAt": driver.updated_at, "aliasesRevision": config.revision,
        }),
        now: now_utc_ms(),
    };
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
        exec,
        config,
        req.live,
        req.model.as_deref(),
        &placement,
        req.confirm,
        &mut result,
        &mut kind,
    )
    .await
    {
        if matches!(
            error.code,
            ErrorCode::ConfirmationRequired | ErrorCode::ConfirmDigestMismatch
        ) && is_placement_error(&error)
        {
            return Err(error);
        }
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

struct ProbePlacement<'a> {
    db: &'a Storage,
    policy: &'a PolicyEngine,
    spec: &'a DriverSpec,
    scope: Value,
    now: i64,
}

impl ProbePlacement<'_> {
    fn target<'a>(&'a self, model: Option<&'a str>) -> PlacementTarget<'a> {
        PlacementTarget::new(Some(CUSTOM_PROVIDER), &self.spec.id, model, "local", true)
    }

    fn batch(&self, live_model: Option<&str>) -> PlacementBatch {
        let mut scope = self.scope.clone();
        scope["model"] = json!(live_model);
        PlacementBatch::new(
            scope,
            self.policy,
            std::iter::once(self.target(None))
                .chain(live_model.map(|model| self.target(Some(model)))),
        )
    }

    async fn approve(
        &self,
        model: Option<&str>,
        supplied: Option<ConfirmGate>,
    ) -> Result<PlacementContext, AppError> {
        self.batch(model)
            .approve(self.db, None, &self.spec.id, supplied, self.now)
            .await
    }

    async fn dispatch(
        &self,
        approval: &PlacementContext,
        model: Option<&str>,
    ) -> Result<(), AppError> {
        approval
            .dispatch(self.db, self.policy, self.target(model), &self.spec.id)
            .await
    }
}

#[allow(clippy::too_many_arguments)]
async fn inspect(
    exec: &ExecServices,
    config: &AliasConfig,
    live: bool,
    model: Option<&str>,
    placement: &ProbePlacement<'_>,
    supplied: Option<ConfirmGate>,
    report: &mut DriverProbeResult,
    kind: &mut Option<ProgramKind>,
) -> Result<(), AppError> {
    let spec = placement.spec;
    let model = live
        .then(|| model.or(spec.default_model.as_deref()))
        .flatten();
    let discovering = live && model.is_none() && spec.probe.list_models_args.is_some();
    let cached = if discovering {
        placement
            .db
            .latest_cli_probe(&spec.id, None)
            .await?
            .and_then(|record| record.probe.detail)
            .and_then(|detail| {
                detail["models"][0]
                    .as_str()
                    .filter(|id| valid_model(id))
                    .map(str::to_owned)
            })
    } else {
        None
    };
    let planned = model.or(cached.as_deref());
    let passive = PlacementContext::audit_result(
        placement.db,
        &spec.id,
        placement.policy.confirm_rule(placement.target(None)),
    )
    .await?;
    let precollect = discovering && planned.is_none() && passive.is_none();
    let mut supplied = supplied;
    let mut approval = if precollect {
        // Model discovery itself is allowed; no live invocation may run until
        // the resulting exact placement has passed the batch gate.
        PlacementContext::default()
    } else {
        if let Some(model) = planned {
            PlacementContext::audit_result(
                placement.db,
                &spec.id,
                placement.policy.confirm_rule(placement.target(Some(model))),
            )
            .await?;
        }
        placement.approve(planned, supplied.take()).await?
    };
    placement.dispatch(&approval, None).await?;
    let (program, program_kind) = exec
        .process()?
        .resolve_program(std::path::Path::new(&spec.command))?;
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
        exec,
        config,
        allow: placement.policy.passthrough_for(&spec.id),
        program,
        kind: program_kind,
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
        let discovered = model.or_else(|| report.models.first().map(String::as_str));
        if planned.is_some() && discovered.is_none() {
            return Err(catalogue_error
                .unwrap_or_else(|| probe_error("CLI did not report a model to probe")));
        }
        if precollect {
            approval = placement
                .approve(discovered, supplied)
                .await
                .map_err(|mut error| {
                    if error.code == ErrorCode::ConfirmationRequired && is_placement_error(&error) {
                        if let (Some(detail), Some(model)) = (&mut error.detail, discovered) {
                            detail["retryModel"] = json!(model);
                        }
                    }
                    error
                })?;
        } else if discovered.is_some()
            && discovered != planned
            && PlacementContext::audit_result(
                placement.db,
                &spec.id,
                placement.policy.confirm_rule(placement.target(discovered)),
            )
            .await?
            .is_some()
        {
            // No approval may name a model that was unknown at issue time.
            // Retrying with this explicit model reconstructs the exact batch.
            return placement
                .batch(discovered)
                .require_discovered(placement.db, &spec.id, discovered)
                .await;
        }
        placement.dispatch(&approval, discovered).await?;
        let outcome = process.live(spec, discovered).await;
        report.live_ok = Some(outcome.is_ok());
        outcome?;
    }
    catalogue_error.map_or(Ok(()), Err)
}

struct ProbeProcess<'a> {
    exec: &'a ExecServices,
    config: &'a AliasConfig,
    allow: &'a [String],
    program: PathBuf,
    kind: ProgramKind,
    cwd: PathBuf,
}

impl ProbeProcess<'_> {
    fn spawn_spec(&self, env: &EnvConfig, timeout: Duration) -> Result<SpawnSpec, AppError> {
        let (env, _) = env_plan_for_driver(&self.config.policies.env_strip, env, self.allow)?;
        let mut process = SpawnSpec::new(self.program.clone(), self.cwd.clone(), env);
        process.timeout = timeout;
        Ok(process)
    }

    async fn passive(&self, args: &[String]) -> Result<Vec<RawLine>, AppError> {
        let mut process = self.spawn_spec(&EnvConfig::default(), PASSIVE_TIMEOUT)?;
        process.args = args.iter().map(OsString::from).collect();
        self.exec.probe(process, &[]).await
    }

    fn live_spec(&self, spec: &DriverSpec, model: Option<&str>) -> Result<SpawnSpec, AppError> {
        let invocation = spec.invocation(model, "medium")?;
        let launch = self.exec.launch_plan(&self.program, self.kind);
        let mut process = self.spawn_spec(&invocation.env, LIVE_TIMEOUT.min(spec.timeout()))?;
        render_probe(
            &mut process,
            &launch,
            &invocation.prompt,
            &invocation.args,
            PROMPT,
        )?;
        Ok(process)
    }

    async fn live(&self, spec: &DriverSpec, model: Option<&str>) -> Result<(), AppError> {
        let process = self.live_spec(spec, model)?;
        let output = self.exec.probe(process, &[]).await?;
        if self
            .exec
            .drivers()?
            .successful_reply(spec.invoke.output_parser, &output)
        {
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

#[cfg(test)]
mod tests {
    use super::*;
    use arr_kernel_api::exec::{StdinInput, StdinPlan};

    #[test]
    fn custom_live_probe_uses_the_span_delivery_contract() -> Result<(), Box<dyn std::error::Error>>
    {
        let config =
            serde_json::from_str(include_str!("../../../../config/model-aliases.e2e.json"))?;
        let exec = ExecServices::default();
        for (mode, kind) in [
            ("stdin", ProgramKind::Exe),
            ("stdin", ProgramKind::Cmd),
            ("arg", ProgramKind::Exe),
            ("pointer", ProgramKind::Exe),
            ("file-ref", ProgramKind::Exe),
            ("file-ref", ProgramKind::Cmd),
        ] {
            let dir = tempfile::tempdir()?;
            let process = ProbeProcess {
                exec: &exec,
                config: &config,
                allow: &[],
                program: "fixture".into(),
                kind,
                cwd: dunce::canonicalize(dir.path())?,
            };
            let flag = if mode == "stdin" { "-" } else { "--input" };
            let driver: DriverSpec = serde_json::from_value(json!({
                "id": "fixture", "command": "fixture", "displayName": "Fixture",
                "invoke": {"baseArgs": [], "promptDelivery": {"mode": mode, "flag": flag}, "outputParser": "plain-text"},
                "profiles": {"readonly": {"extraArgs": []}}
            }))?;
            let live = process.live_spec(&driver, None)?;
            let file = process.cwd.join("prompt.txt");
            if mode == "stdin" && kind == ProgramKind::Exe {
                assert_eq!(live.args, [OsString::from("-")]);
                let StdinPlan::WriteAndClose(StdinInput::Bytes(bytes)) = live.stdin else {
                    return Err("missing probe stdin".into());
                };
                assert_eq!(bytes, PROMPT.as_bytes());
                assert!(!file.exists());
            } else {
                let mut expected = Vec::<OsString>::new();
                if mode != "stdin" {
                    expected.push(flag.into());
                }
                expected
                    .push(arr_types::template::prompt_pointer(&file, mode == "file-ref")?.into());
                assert_eq!(live.args, expected);
                assert!(matches!(live.stdin, StdinPlan::CloseImmediately));
                assert_eq!(std::fs::read_to_string(file)?, PROMPT);
            }
        }
        Ok(())
    }
}
