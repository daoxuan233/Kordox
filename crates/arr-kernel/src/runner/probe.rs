//! Local CLI Doctor. Only structured observations cross the IPC/storage boundary.

use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use serde_json::{json, Value};

use crate::{
    aliases::{
        args::render_validated_args,
        model::{Alias, AliasConfig, EffortConfig, EffortDelivery, Executable},
        resolve::{env_plan_for_driver, prompt_delivery},
        ModelAliasRegistry,
    },
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ids::new_id,
    ipc::dto::{
        CliProbeReq, CliProbeResult, CliState, CliStatus, ProgramKind, ProxyEnvState,
        TranscriptStream,
    },
    policy::{is_placement_error, PlacementBatch, PlacementContext, PlacementTarget, PolicyEngine},
    storage::repo::consents::ConsentScope,
    storage::{repo::cli_probes::CliProbe, Storage},
};

use super::contract::{ArgTemplate, EnvPlan, PromptDelivery, RawLine, RuntimeArgs};
use arr_types::execution::LaunchPlan;

use arr_kernel_api::exec::{validate_launch_path, which_program, ExecServices, SpawnSpec};

const MAX_LIVE_CALLS: usize = 30;
const PROXY_KEYS: [&str; 3] = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"];

/// A status read never starts a process. Refreshing (including passive refresh) is explicit.
pub async fn status(
    registry: &ModelAliasRegistry,
    storage: &Storage,
) -> Result<Vec<CliStatus>, AppError> {
    let base = registry.config()?;
    let policy = PolicyEngine::load(storage).await?;
    let mut config = (*base).clone();
    policy.apply(&mut config);
    crate::drivers::add_routes(storage, &mut config).await?;
    let env_visible = storage
        .get_consent(ConsentScope::EnvNameCheck)
        .await?
        .is_none_or(|consent| consent.granted);
    let mut statuses = Vec::new();
    for (id, exe) in &config.executables {
        let reason = exe.disabled_locally().or_else(|| {
            policy
                .confirm_rule(PlacementTarget::new(
                    exe.sole_provider(),
                    id,
                    None,
                    "local",
                    true,
                ))
                .err()
                .filter(|error| error.code == ErrorCode::PlacementRuleDenied)
                .map(|error| error.message)
        });
        let enabled = reason.is_none();
        let mut status = CliStatus {
            executable: id.clone(),
            display: exe.display.clone(),
            resolved_path: None,
            program_kind: None,
            version: None,
            state: CliState::Unknown,
            proxy_env: ProxyEnvState::NotApplicable,
            api_key_env_masked: Vec::new(),
            running_spans: 0,
            last_probe_at: None,
            detail: None,
            local_enabled: enabled,
            disabled_reason: reason,
        };
        if enabled {
            let env = env_visible
                .then(|| ProbeEnv::new(&config, id, exe))
                .transpose()?;
            if let Some(env) = &env {
                status.proxy_env = env.proxy_state;
                status.api_key_env_masked.clone_from(&env.masked);
            }
            status.running_spans = storage.count_active_spans(Some(id)).await?;
            if let Some(record) = storage.latest_cli_probe(id, None).await? {
                let probe = record.probe;
                status.state = match (probe.ok, probe.error_code) {
                    (true, _) => CliState::Ready,
                    (_, Some(ErrorCode::ExecutableNotFound)) => CliState::Missing,
                    _ => CliState::Error,
                };
                status.resolved_path = probe.resolved_path;
                status.program_kind = probe.program_kind;
                status.version = probe.version;
                status.last_probe_at = Some(probe.probed_at);
                status.detail = detail_text(probe.detail.as_ref()).or_else(|| {
                    env.and_then(|env| (!env.warnings.is_empty()).then(|| env.warnings.join("; ")))
                });
            } else if let Some(env) = env.filter(|env| !env.warnings.is_empty()) {
                status.detail = Some(env.warnings.join("; "));
            }
        }
        statuses.push(status);
    }
    Ok(statuses)
}

pub async fn refresh(
    exec: &ExecServices,
    registry: &ModelAliasRegistry,
    storage: &Storage,
    req: CliProbeReq,
) -> Result<Vec<CliProbeResult>, AppError> {
    storage.probe_consent(req.live).await?;
    let base = registry.config()?;
    let policy = PolicyEngine::load(storage).await?;
    let mut config = (*base).clone();
    policy.apply(&mut config);
    let selected: Vec<_> = config
        .executables
        .iter()
        .filter(|(id, exe)| {
            exe.disabled_locally().is_none()
                && req.executables.as_ref().is_none_or(|ids| ids.contains(id))
        })
        .collect();
    if req.live
        && selected
            .iter()
            .flat_map(|(id, _)| targets(&config, id))
            .count()
            > MAX_LIVE_CALLS
    {
        return Err(AppError::new(
            ErrorCode::InvalidArgument,
            "Live CLI probe exceeds 30 calls; select fewer executables",
        ));
    }

    let batch_targets =
        selected.iter().flat_map(|&(id, exe)| {
            std::iter::once(PlacementTarget::new(
                exe.sole_provider(),
                id,
                None,
                "local",
                true,
            ))
            .chain(targets(&config, id).filter(|_| req.live).map(
                |(_, alias, _, proof)| {
                    PlacementTarget::new(
                        Some(&alias.provider),
                        id,
                        model_id(alias, proof),
                        "local",
                        true,
                    )
                },
            ))
        });
    let approved = PlacementBatch::new(
        json!({
            "operation": "cli_probe",
            "executables": req.executables.as_ref().map(|ids| ids.iter().collect::<BTreeSet<_>>()),
            "live": req.live, "aliasesRevision": config.revision,
        }),
        &policy,
        batch_targets,
    )
    .approve(storage, None, "cli_probe", req.confirm, now_utc_ms())
    .await;
    let (placement, challenge) = match approved {
        Ok(placement) => (placement, None),
        Err(error) if is_placement_error(&error) => (PlacementContext::default(), Some(error)),
        Err(error) => return Err(error),
    };
    let mut results = Vec::new();
    for (id, exe) in selected {
        let started = Instant::now();
        let mut observation = Observation::default();
        let outcome = inspect(
            &config,
            exec,
            storage,
            &policy,
            id,
            exe,
            req.live,
            &placement,
            &mut observation,
        )
        .await;
        let error_code = outcome.as_ref().err().map(|error| error.code);
        if let Err(error) = &outcome {
            observation.messages.push(error.message.clone());
        }
        let detail = (!observation.messages.is_empty()).then(|| observation.messages.join("; "));
        let probed_at = now_utc_ms();
        let record = storage
            .record_cli_probe(CliProbe {
                executable: id.clone(),
                resolved_path: observation
                    .path
                    .map(|path| path.to_string_lossy().into_owned()),
                program_kind: observation.kind,
                version: observation.version,
                ok: outcome.is_ok(),
                live: req.live,
                error_code,
                detail: Some(json!({
                    "summary": detail,
                    "aliasesRevision": config.revision,
                    "proxyKeys": observation.proxy_keys,
                    "maskedKeys": observation.masked,
                    "modelDiff": observation.model_diff,
                    "liveChecks": observation.live_checks,
                    "placement": outcome.as_ref().err().filter(|error| is_placement_error(error))
                        .and_then(|error| error.detail.as_ref()),
                })),
                probed_at,
            })
            .await?;
        let probe = record.probe;
        results.push(CliProbeResult {
            executable: probe.executable,
            ok: probe.ok,
            live: probe.live,
            version: probe.version,
            resolved_path: probe.resolved_path,
            program_kind: probe.program_kind,
            error_code: error_code
                .and_then(|code| serde_json::to_value(code).ok()?.as_str().map(str::to_owned)),
            detail,
            duration_ms: u64::try_from(started.elapsed().as_millis()).ok(),
            probed_at,
        });
    }
    challenge.map_or(Ok(results), Err)
}

pub async fn refresh_with_status(
    exec: &ExecServices,
    registry: &ModelAliasRegistry,
    storage: &Storage,
    req: CliProbeReq,
    emit: impl FnOnce(Vec<CliStatus>),
) -> Result<Vec<CliProbeResult>, AppError> {
    let outcome = refresh(exec, registry, storage, req).await;
    if outcome.as_ref().is_ok_and(|rows| !rows.is_empty())
        || outcome.as_ref().is_err_and(|error| {
            matches!(
                error.code,
                ErrorCode::ConfirmationRequired | ErrorCode::ConfirmDigestMismatch
            ) && is_placement_error(error)
        })
    {
        match status(registry, storage).await {
            Ok(rows) => emit(rows),
            Err(error) if outcome.is_ok() => return Err(error),
            Err(error) => tracing::warn!(code = ?error.code, "Failed to read refreshed CLI status"),
        }
    }
    outcome
}

fn targets<'a>(
    config: &'a AliasConfig,
    id: &'a str,
) -> impl Iterator<Item = (&'a str, &'a Alias, &'a str, &'a EffortConfig)> {
    config
        .aliases
        .iter()
        .filter(move |(_, alias)| alias.enabled && alias.executable == id)
        .flat_map(|(name, alias)| {
            alias
                .efforts
                .iter()
                .map(move |(effort, proof)| (name.as_str(), alias, effort.as_str(), proof))
        })
}

fn detail_text(detail: Option<&Value>) -> Option<String> {
    detail?.get("summary")?.as_str().map(str::to_owned)
}

struct ProbeEnv {
    plan: EnvPlan,
    proxy_keys: Vec<String>,
    proxy_state: ProxyEnvState,
    masked: Vec<String>,
    warnings: Vec<String>,
}

impl ProbeEnv {
    fn new(config: &AliasConfig, id: &str, exe: &Executable) -> Result<Self, AppError> {
        let strip = config.policies.env_strip.effective();
        let (plan, warnings) =
            env_plan_for_driver(&strip, &exe.env, config.policies.passthrough_for(id))?;
        let mut proxy_keys = BTreeSet::new();
        let mut masked = BTreeSet::new();
        let is_proxy = |name: &str| PROXY_KEYS.iter().any(|key| key.eq_ignore_ascii_case(name));
        for (key, value) in env::vars_os() {
            let Some(key) = key.to_str() else { continue };
            if strip.matches(key) {
                masked.insert(key.to_owned());
            }
            if plan.inherit
                && is_proxy(key)
                && !value.is_empty()
                && !plan.remove.iter().any(|removed| removed == key)
                && !plan.set.keys().any(|set| same_env_key(set, key))
            {
                proxy_keys.insert(key.to_owned());
            }
        }
        proxy_keys.extend(
            plan.set
                .iter()
                .filter(|(key, value)| is_proxy(key) && !value.is_empty())
                .map(|(key, _)| key.clone()),
        );
        let proxy_state = if !proxy_keys.is_empty() {
            ProxyEnvState::Present
        } else if exe.env.warn_if_missing_any_of.is_empty() {
            ProxyEnvState::NotApplicable
        } else {
            ProxyEnvState::Missing
        };
        Ok(Self {
            plan,
            proxy_keys: proxy_keys.into_iter().collect(),
            proxy_state,
            masked: masked.into_iter().collect(),
            warnings,
        })
    }
}

fn same_env_key(left: &str, right: &str) -> bool {
    if cfg!(windows) {
        left.eq_ignore_ascii_case(right)
    } else {
        left == right
    }
}

#[derive(Default)]
struct Observation {
    path: Option<PathBuf>,
    kind: Option<ProgramKind>,
    version: Option<String>,
    messages: Vec<String>,
    proxy_keys: Vec<String>,
    masked: Vec<String>,
    model_diff: Option<Value>,
    live_checks: Vec<Value>,
}

#[allow(clippy::too_many_arguments)]
async fn inspect(
    config: &AliasConfig,
    exec: &ExecServices,
    db: &Storage,
    policy: &PolicyEngine,
    id: &str,
    exe: &Executable,
    live: bool,
    placement: &PlacementContext,
    observation: &mut Observation,
) -> Result<(), AppError> {
    placement
        .dispatch(
            db,
            policy,
            PlacementTarget::new(exe.sole_provider(), id, None, "local", true),
            id,
        )
        .await?;
    let environment = ProbeEnv::new(config, id, exe)?;
    observation.proxy_keys = environment.proxy_keys;
    observation.masked = environment.masked;
    observation.messages.extend(environment.warnings);
    let command = exe
        .command
        .as_deref()
        .ok_or_else(|| config_error("Missing CLI command"))?;
    exec.process()?;
    // Keep the path and kind in the Doctor result even when launch is refused.
    let (program, kind) = which_program(Path::new(command)).ok_or_else(|| {
        AppError::new(
            ErrorCode::ExecutableNotFound,
            "Could not resolve configured executable",
        )
    })?;
    observation.path = Some(program.clone());
    observation.kind = Some(kind);
    let launch = exec.launch_plan(&program, kind);
    if !matches!(launch, LaunchPlan::NodeScript { .. }) {
        validate_launch_path(&program, kind)?;
    }

    let process = ProbeProcess {
        exec,
        program,
        launch,
        env: environment.plan,
        exe,
    };
    let probe = exe
        .probe
        .as_ref()
        .ok_or_else(|| config_error("No CLI probe is configured"))?;
    let output = process
        .run(probe.version_args.iter().cloned(), None, PASSIVE_TIMEOUT)
        .await?;
    observation.version = Some(version(&output).ok_or_else(|| {
        AppError::new(
            ErrorCode::ProcessExitNonZero,
            "CLI did not report a recognizable version",
        )
    })?);

    // A catalogue failure must not hide the outcome of an explicit live check.
    let catalogue = if let Some(args) = &probe.list_models_args {
        model_probe(&process, config, id, args, observation).await
    } else {
        Ok(())
    };
    let mut first_error = None;
    if live {
        for (name, alias, effort, proof) in targets(config, id) {
            let outcome = match placement
                .dispatch(
                    db,
                    policy,
                    PlacementTarget::new(
                        Some(&alias.provider),
                        id,
                        model_id(alias, proof),
                        "local",
                        true,
                    ),
                    id,
                )
                .await
            {
                Ok(()) => live_check(&process, alias, effort, proof).await,
                Err(error) => Err(error),
            };
            observation.live_checks.push(json!({
                "alias": name,
                "effort": effort,
                "ok": outcome.is_ok(),
                "errorCode": outcome.as_ref().err().map(|error| error.code),
                "message": outcome.as_ref().err().map(|error| &error.message),
            }));
            if let Err(error) = outcome {
                observation
                    .messages
                    .push(format!("{name}/{effort}: {}", error.message));
                first_error.get_or_insert(error);
            }
        }
        let passed = observation
            .live_checks
            .iter()
            .filter(|check| check["ok"] == true)
            .count();
        observation.messages.push(format!(
            "{passed}/{} live checks returned OK",
            observation.live_checks.len()
        ));
        if observation.live_checks.is_empty() {
            first_error = Some(config_error(
                "No eligible live probe targets are configured",
            ));
        }
    }
    if let Some(error) = first_error {
        if let Err(catalogue_error) = catalogue {
            observation.messages.push(catalogue_error.message);
        }
        // The individual live messages have already been added to the summary.
        if is_placement_error(&error) {
            Err(error)
        } else {
            Err(AppError::new(error.code, "Live probe did not pass"))
        }
    } else {
        catalogue
    }
}

async fn model_probe(
    process: &ProbeProcess<'_>,
    config: &AliasConfig,
    id: &str,
    args: &[String],
    observation: &mut Observation,
) -> Result<(), AppError> {
    let output = process
        .run(args.iter().cloned(), None, PASSIVE_TIMEOUT)
        .await?;
    let listed = model_ids(&output);
    if listed.is_empty() {
        return Err(AppError::new(
            ErrorCode::ProcessExitNonZero,
            "CLI returned no recognizable model IDs",
        ));
    }
    let mut by_alias = BTreeMap::<_, (usize, usize)>::new();
    let expected: BTreeSet<_> = targets(config, id)
        .filter_map(|(name, alias, _, proof)| {
            let model = model_id(alias, proof)?;
            let (matched, total) = by_alias.entry(name).or_default();
            *matched += usize::from(listed.contains(model));
            *total += 1;
            Some(model)
        })
        .collect();
    let missing: Vec<_> = expected.difference(&listed).copied().collect();
    let unconfigured: Vec<_> = listed.difference(&expected).copied().collect();
    let coverage = by_alias
        .iter()
        .map(|(name, (matched, total))| format!("{name} {matched}/{total}"))
        .collect::<Vec<_>>()
        .join(", ");
    observation.messages.push(format!(
        "Models: {}/{} configured IDs listed ({}); missing: {}; unconfigured: {}",
        expected.len() - missing.len(),
        expected.len(),
        coverage,
        list_text(&missing),
        list_text(&unconfigured),
    ));
    let by_alias = by_alias
        .into_iter()
        .map(|(name, (matched, total))| (name, json!({"listed": matched, "configured": total})))
        .collect::<BTreeMap<_, _>>();
    observation.model_diff = Some(json!({
        "missing": missing,
        "unconfigured": unconfigured,
        "byAlias": by_alias,
    }));
    Ok(())
}

fn list_text(ids: &[&str]) -> String {
    if ids.is_empty() {
        "none".to_owned()
    } else {
        ids.join(", ")
    }
}

fn model_ids(lines: &[RawLine]) -> BTreeSet<&str> {
    lines
        .iter()
        .filter(|line| line.stream == TranscriptStream::Stdout)
        .filter_map(|line| std::str::from_utf8(&line.bytes).ok()?.split_once('\t'))
        .map(|(id, _)| id)
        .filter(|id| {
            id.len() <= 128
                && id.contains('-')
                && id
                    .bytes()
                    .all(|ch| ch.is_ascii_alphanumeric() || b"-._".contains(&ch))
        })
        .collect()
}

fn model_id<'a>(alias: &'a Alias, proof: &'a EffortConfig) -> Option<&'a str> {
    proof.cli_model.as_deref().or(alias.cli_model.as_deref())
}

async fn live_check(
    process: &ProbeProcess<'_>,
    alias: &Alias,
    effort: &str,
    proof: &EffortConfig,
) -> Result<(), AppError> {
    let exe = process.exe;
    let invoke = exe
        .invoke
        .as_ref()
        .ok_or_else(|| config_error("No CLI invocation is configured"))?;
    let profile = exe
        .profiles
        .get("readonly-chat")
        .ok_or_else(|| config_error("No readonly-chat profile is configured"))?;
    let model = model_id(alias, proof).ok_or_else(|| config_error("No CLI model is configured"))?;
    let effort_arg = proof.arg.as_deref().unwrap_or(effort);
    let effort_args = match invoke.effort_delivery {
        EffortDelivery::Args => &invoke.effort_args[..],
        EffortDelivery::ModelSuffix => &[],
    };
    // The registry has already validated the two permitted placeholders and their values.
    let args = invoke
        .base_args
        .iter()
        .chain(effort_args)
        .chain(&profile.extra_args)
        .chain(&invoke.prompt.arg_marker)
        .map(|arg| {
            arg.replace("{cliModel}", model)
                .replace("{effort}", effort_arg)
        });
    let timeout = LIVE_TIMEOUT.min(Duration::from_secs(exe.timeout_sec.unwrap_or(90)));
    let output = process
        .run(args, Some(prompt_delivery(&invoke.prompt)), timeout)
        .await?;
    if process
        .exec
        .drivers()?
        .successful_reply(invoke.parser, &output)
    {
        Ok(())
    } else {
        Err(AppError::new(
            ErrorCode::ProcessExitNonZero,
            "CLI did not return the expected final reply",
        ))
    }
}

struct ProbeProcess<'a> {
    exec: &'a ExecServices,
    program: PathBuf,
    launch: LaunchPlan,
    env: EnvPlan,
    exe: &'a Executable,
}

impl ProbeProcess<'_> {
    async fn run(
        &self,
        args: impl IntoIterator<Item = String>,
        prompt: Option<PromptDelivery>,
        timeout: Duration,
    ) -> Result<Vec<RawLine>, AppError> {
        let templates: Vec<_> = args.into_iter().map(ArgTemplate::Lit).collect();
        let dir = ProbeDir::new()?;
        let mut spec = SpawnSpec::new(self.program.clone(), dir.0.clone(), self.env.clone());
        spec.timeout = timeout;
        if let Some(prompt) = prompt {
            super::local_cli::render_probe(&mut spec, &self.launch, &prompt, &templates, PROMPT)?;
        } else {
            spec.args =
                render_validated_args(&templates, &self.launch, &RuntimeArgs::default(), None)?;
        }

        self.exec.probe(spec, &self.exe.error_hints).await
    }
}

struct ProbeDir(PathBuf);

impl ProbeDir {
    fn new() -> Result<Self, AppError> {
        let path = env::temp_dir().join(format!("arrangement-doctor-{}", new_id()));
        fs::create_dir(&path).map_err(|_| {
            AppError::new(
                ErrorCode::ProcessSpawnFailed,
                "Could not create an empty probe directory",
            )
        })?;
        Ok(Self(path))
    }
}

impl Drop for ProbeDir {
    fn drop(&mut self) {
        if fs::remove_dir_all(&self.0).is_err() {
            tracing::warn!("Could not clean up the CLI probe directory");
        }
    }
}

fn config_error(message: &'static str) -> AppError {
    AppError::new(ErrorCode::ConfigInvalid, message)
}
pub use arr_types::runner::probe::{version, LIVE_TIMEOUT, PASSIVE_TIMEOUT, PROMPT};
