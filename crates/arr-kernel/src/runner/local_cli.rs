#[cfg(test)]
use crate::test_support::AssertValue as _;

use std::{collections::HashMap, env, future::Future, pin::Pin, sync::Arc, time::Duration};

use arr_types::{
    execution::{LaunchPlan, RuntimeArgs, RuntimeSlot},
    template::validate_prompt_argv,
};
use async_trait::async_trait;
use std::{
    ffi::OsString,
    path::{Path, PathBuf},
};
use tokio::sync::{mpsc, oneshot, watch, Mutex};

use super::contract::{
    AbortReason, AgentEventStream, AgentInvokeRequest, AgentRunner, ArgTemplate, ExecutionHandle,
    ProgramKind, PromptDelivery, RunProfile, RunnerEvent, RunnerKind,
};
use crate::{
    aliases::ModelAliasRegistry,
    aliases::{
        args::render_validated_args,
        model::sandbox_temp_key,
        resolve::{canonical_prompt_in, render_sandbox_args, select_delivery},
    },
    error::{AppError, ErrorCode},
    ipc::dto::{CliState, NodeStatus},
    paths::{plain_path, within},
    storage::Storage,
};

use arr_kernel_api::exec::{
    ExecServices, ProcessControl, ProcessHandle, SpawnSpec, StdinInput, StdinPlan,
};

type Active = Arc<Mutex<HashMap<String, ActiveProcess>>>;

struct ActiveProcess {
    cancel: Arc<dyn ProcessControl>,
    reason: Option<AbortReason>,
    cleanup: watch::Receiver<Option<Result<(), AppError>>>,
}

pub struct LocalTransport {
    exec: ExecServices,
    active: Active,
    health: Option<Health>,
}

type Health = Box<dyn Fn() -> Pin<Box<dyn Future<Output = LocalRuntime> + Send>> + Send + Sync>;

/// The existing desktop health provider owns the live registry and ledger.
/// Resolve them lazily, without a global cache or trusting serialized requests.
pub struct LocalRuntime {
    aliases: Arc<ModelAliasRegistry>,
    storage: Storage,
}

pub async fn node_health(aliases: &Arc<ModelAliasRegistry>, storage: &Storage) -> LocalRuntime {
    LocalRuntime {
        aliases: aliases.clone(),
        storage: storage.clone(),
    }
}

pub fn mcp_sidecar() -> Option<PathBuf> {
    let path = sibling_binary(&env::current_exe().ok()?, "kordox-ctx-mcp")?;
    tracing::info!(sidecar = %path.display(), "Resolved context MCP sidecar binary");
    Some(path)
}

#[cfg(test)]
fn sibling_sidecar(exe: &Path) -> Option<PathBuf> {
    sibling_binary(exe, "kordox-ctx-mcp")
}

pub fn sibling_binary(exe: &Path, name: &str) -> Option<PathBuf> {
    if name.is_empty()
        || !name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_".contains(&c))
    {
        return None;
    }
    let path = exe.with_file_name(format!("{name}{}", env::consts::EXE_SUFFIX));
    if !path.is_absolute() || !plain_path(&path) || !path.is_file() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if path.metadata().ok()?.permissions().mode() & 0o111 == 0 {
            return None;
        }
    }
    Some(path)
}

struct Registration {
    template: arr_types::drivers::McpInjection,
    file: PathBuf,
}

impl Registration {
    fn discard(self) {
        if let Err(err) = std::fs::remove_file(self.file) {
            if err.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!(error = %err, "Could not remove unused MCP configuration");
            }
        }
    }
}

fn span_bundle(dir: &Path, req: &AgentInvokeRequest) -> Option<PathBuf> {
    // Do not expose other bundles, even ones already present in this checkout.
    let path = dir.join("context-receipt.json");
    let meta = std::fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || !plain_path(&path) || meta.len() > 8 * 1024 * 1024 {
        return None;
    }
    let receipt: arr_kernel_api::context::MaterializeReceipt =
        serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    let [bundle] = receipt.bundle_dirs.as_slice() else {
        return None;
    };
    if receipt.attempt != req.span_id
        || bundle.bundle_id.len() != 64
        || !bundle.bundle_id.bytes().all(|c| c.is_ascii_hexdigit())
    {
        return None;
    }
    Some(req.cwd.join(".kordox/ctx").join(&bundle.bundle_id))
}

impl LocalRuntime {
    async fn register_mcp(
        &self,
        req: &AgentInvokeRequest,
        binary: &Path,
    ) -> Result<Option<Registration>, AppError> {
        use std::io::Write;
        let config = self.aliases.config()?;
        let settings = &config.context.mcp;
        let r = &req.resolved;
        if !settings.enabled
            || r.runner != RunnerKind::Local
            || config.executables.contains_key(&r.executable)
        {
            return Ok(None);
        }
        let Some((mut spec, audit)) = self
            .storage
            .mcp_for_span(r.executable.clone(), req.span_id.clone())
            .await?
        else {
            return Ok(None);
        };
        // Bind the proof to the actual local program and profile, not just its ID.
        if req.profile == RunProfile::SandboxWrite {
            let Some(write) = spec.profiles.workspace_write.take() else {
                return Ok(None);
            };
            spec.profiles.readonly = write;
        }
        let model = (!r.cli_model.is_empty()).then_some(r.cli_model.as_str());
        let expected = spec.span_invocation(model, crate::aliases::model::effort_id(r.effort))?;
        if expected.args != r.args
            || expected.prompt != r.prompt_delivery
            || arr_kernel_api::exec::which_program(Path::new(&spec.command))
                .is_none_or(|(path, kind)| path != r.program || kind != r.program_kind)
        {
            return Ok(None);
        }
        let template = spec.mcp_injection.ok_or_else(invalid_layout)?;
        let dir = req.prompt_file.parent().ok_or_else(invalid_layout)?;
        let bundle = span_bundle(dir, req);
        let bytes = template.config_json(
            binary,
            &req.cwd,
            bundle.as_deref(),
            &audit,
            settings.max_response_bytes,
        )?;
        let file = dir.join("mcp.json");
        let mut output = std::fs::File::create_new(&file).map_err(|_| invalid_layout())?;
        let registration = Registration { template, file };
        if output.write_all(&bytes).is_err() {
            drop(output);
            registration.discard();
            return Err(invalid_layout());
        }
        Ok(Some(registration))
    }
}

impl LocalTransport {
    #[doc(hidden)]
    pub async fn invoke_native_for_test(
        &self,
        _: arr_kernel_api::TestOnly,
        req: AgentInvokeRequest,
    ) -> Result<AgentEventStream, AppError> {
        let grant = std::cell::RefCell::new(Some(super::SandboxGrant::Native));
        super::SANDBOX_GRANT.scope(grant, self.invoke(req)).await
    }

    pub fn new(exec: ExecServices) -> Self {
        Self {
            exec,
            active: Active::default(),
            health: None,
        }
    }

    pub fn with_health(mut self, health: Health) -> Self {
        self.health = Some(health);
        self
    }
}

pub(crate) fn check_delivery(_: ProgramKind, delivery: &PromptDelivery) -> Result<(), AppError> {
    // Configuration-only callers do not yet have the span path or registry.
    if matches!(delivery, PromptDelivery::Arg { max_bytes: 0 }) {
        return Err(AppError::new(
            ErrorCode::PromptTooLarge,
            "The CLI has no bootstrap pointer budget",
        ));
    }
    Ok(())
}

fn render_with_optional_mcp(
    registration: Result<Option<Registration>, AppError>,
    render: impl Fn(Option<&Registration>) -> Result<(Vec<OsString>, PromptDelivery), AppError>,
) -> Result<(Vec<OsString>, PromptDelivery), AppError> {
    let mcp = registration.unwrap_or_else(|err| {
        tracing::warn!(error = %err, "Skipping unavailable MCP registration");
        None
    });
    match (render(mcp.as_ref()), mcp) {
        (Err(err), Some(registration)) => {
            registration.discard();
            // Only the extra MCP arguments are optional, not the prompt's own checks.
            let plain = render(None)?;
            tracing::warn!(error = %err, "Launching without MCP arguments");
            Ok(plain)
        }
        (result, _) => result,
    }
}

fn render_delivery(
    launch: &LaunchPlan,
    declared: &PromptDelivery,
    templates: &[ArgTemplate],
    runtime: &RuntimeArgs,
    file: &Path,
    sandbox: bool,
    mcp: Option<&Registration>,
) -> Result<(Vec<OsString>, PromptDelivery), AppError> {
    let file_slot =
        |arg: &ArgTemplate| matches!(arg, ArgTemplate::Runtime(RuntimeSlot::PromptFile));
    let count = templates.iter().filter(|arg| file_slot(arg)).count();
    let (delivery, pointer) = select_delivery(declared, launch, file, count)?;
    let mut args = if sandbox {
        render_sandbox_args(templates, launch)?
    } else {
        render_validated_args(templates, launch, runtime, Some(file))?
    };
    if matches!(delivery, PromptDelivery::Pointer)
        && matches!(declared, PromptDelivery::Stdin { arg_marker: Some(marker) } if marker == "-")
        && args.last().is_some_and(|arg| arg == "-")
    {
        args.pop();
    }
    let fixed = args.len();
    args.extend(pointer.map(OsString::from));
    let injected = args
        .iter()
        .enumerate()
        .filter(|(index, _)| *index >= fixed || templates.get(*index).is_some_and(file_slot))
        .map(|(_, value)| value.to_str().unwrap_or_default());
    validate_prompt_argv(launch, declared, injected.clone())?;
    if let Some(registration) = mcp {
        let flags = registration
            .template
            .config_args(launch, &registration.file, injected)?;
        args.splice(0..0, flags);
    }
    Ok((args, delivery))
}

pub(crate) fn render_probe(
    spec: &mut SpawnSpec,
    launch: &LaunchPlan,
    declared: &PromptDelivery,
    templates: &[ArgTemplate],
    text: &str,
) -> Result<(), AppError> {
    let path = spec.cwd.join("prompt.txt");
    let (args, delivery) = render_delivery(
        launch,
        declared,
        templates,
        &RuntimeArgs::default(),
        &path,
        false,
        None,
    )?;
    spec.args = args;
    if matches!(delivery, PromptDelivery::Stdin { .. }) {
        spec.stdin = StdinPlan::WriteAndClose(StdinInput::Bytes(text.as_bytes().to_vec()));
    } else {
        use std::io::Write;
        std::fs::File::create_new(path)
            .and_then(|mut output| output.write_all(text.as_bytes()))
            .map_err(|_| invalid_layout())?;
    }
    Ok(())
}

async fn node_status(
    aliases: &ModelAliasRegistry,
    storage: &Storage,
) -> Result<Vec<NodeStatus>, AppError> {
    let statuses = super::probe::status(aliases, storage).await?;
    let base = aliases.config()?;
    let config = crate::policy::PolicyEngine::runtime_config(storage, &base).await?;
    let nodes = aliases
        .runtime_view(&config)
        .nodes
        .into_iter()
        .filter(|n| n.runner == RunnerKind::Local);
    Ok(nodes
        .map(|node| {
            let agents: Vec<_> = statuses
                .iter()
                .filter(|s| {
                    s.local_enabled
                        && (node.agents.is_empty() || node.agents.contains(&s.executable))
                        && config.executables.get(&s.executable).is_some_and(|exe| {
                            exe.supports_providers
                                .iter()
                                .any(|p| node.providers.contains(p))
                        })
                })
                .collect();
            let online = if agents.iter().any(|s| s.state == CliState::Ready) {
                Some(true)
            } else if agents.is_empty() || agents.iter().any(|s| s.state == CliState::Unknown) {
                None
            } else {
                Some(false)
            };
            NodeStatus {
                id: node.id,
                display: node.display,
                runner: node.runner,
                enabled: node.enabled,
                online,
                agents: agents.iter().map(|s| s.executable.clone()).collect(),
                providers: node.providers,
                running_spans: agents.iter().map(|s| s.running_spans).sum(),
                max_concurrent: None,
                last_probe_at: agents.iter().filter_map(|s| s.last_probe_at).max(),
                detail: None,
            }
        })
        .collect())
}

// Only RunService can supply a managed path. Never accept a path in the
// serialized invocation, or infer one from an untrusted environment entry.
tokio::task_local! {
    pub(crate) static STATE_DIR: Option<(Vec<String>, PathBuf)>;
    pub(crate) static WEB_TOOLS: Option<arr_types::SeatRef>;
}

#[doc(hidden)]
#[derive(Debug, Clone, Copy)]
pub enum OutputSchemaRef {
    PlanProposal,
    PlanSynthesis,
    ReviewR1R3,
    ReviewR2,
    Triage,
}

impl OutputSchemaRef {
    pub(crate) fn for_step(kind: crate::ipc::dto::StepKind) -> Option<Self> {
        use crate::ipc::dto::StepKind::*;
        match kind {
            Proposal => Some(Self::PlanProposal),
            Synthesis | CardRevision => Some(Self::PlanSynthesis),
            R1Review | R3Review => Some(Self::ReviewR1R3),
            R2Review => Some(Self::ReviewR2),
            TriageReview => Some(Self::Triage),
            Execution | Summary => None,
        }
    }

    pub fn enabled(self, declared: &[String], caps: &arr_types::ExeCaps) -> Option<Self> {
        let schema = &caps.supports_json_schema;
        (declared.iter().any(|c| c == "output_schema")
            && schema.declared == Some(true)
            && schema
                .verified
                .as_ref()
                .is_some_and(|p| p.probe_version == arr_types::ExeCaps::PROBE_VERSION))
        .then_some(self)
    }

    pub(crate) fn id(self) -> &'static str {
        match self {
            Self::PlanProposal => "arrangement-plan-proposal.v1",
            Self::PlanSynthesis => "arrangement-plan-synthesis.v1",
            Self::ReviewR1R3 => "arrangement-review-r1r3.v1",
            Self::ReviewR2 => "arrangement-review-r2.v1",
            Self::Triage => "arrangement-triage.v1",
        }
    }

    pub(crate) fn stage(self, prompt_file: &Path) -> Result<PathBuf, AppError> {
        use std::io::Write;
        let file = prompt_file
            .parent()
            .ok_or_else(invalid_layout)?
            .join("output-schema.json");
        let failed = || {
            AppError::new(
                ErrorCode::UnsafeArgument,
                "Could not write managed output schema",
            )
        };
        let mut output = std::fs::File::create_new(&file).map_err(|_| failed())?;
        if output.write_all(self.bytes()).is_err() {
            drop(output);
            let _ = std::fs::remove_file(&file);
            return Err(failed());
        }
        Ok(file)
    }

    pub(crate) fn bytes(self) -> &'static [u8] {
        match self {
            Self::PlanProposal => {
                include_bytes!("../../schemas/arrangement-plan-proposal.v1.strict.schema.json")
            }
            Self::PlanSynthesis => {
                include_bytes!("../../schemas/arrangement-plan-synthesis.v1.strict.schema.json")
            }
            Self::ReviewR1R3 => {
                include_bytes!("../../schemas/arrangement-review-r1r3.v1.strict.schema.json")
            }
            Self::ReviewR2 => {
                include_bytes!("../../schemas/arrangement-review-r2.v1.strict.schema.json")
            }
            Self::Triage => {
                include_bytes!("../../schemas/arrangement-triage.v1.strict.schema.json")
            }
        }
    }
}

// Dispatch owns capability verification and scope selection (M3-B20).
tokio::task_local! {
    pub(crate) static OUTPUT_SCHEMA: Option<OutputSchemaRef>;
}

#[doc(hidden)]
pub fn cli_scopes_for_test(
    _: arr_kernel_api::TestOnly,
) -> (
    &'static tokio::task::LocalKey<Option<OutputSchemaRef>>,
    &'static tokio::task::LocalKey<Option<Vec<OsString>>>,
) {
    (&OUTPUT_SCHEMA, &super::CLI_RESUME)
}

fn inject_output_schema(
    args: &mut Vec<OsString>,
    launch: &LaunchPlan,
    prompt_file: &Path,
    schema: OutputSchemaRef,
) -> Result<(), AppError> {
    const FLAG: &str = "--output-schema";
    if args.first().is_none_or(|arg| arg != "exec") {
        return Err(AppError::new(
            ErrorCode::UnsafeArgument,
            "Managed output schemas require Codex exec arguments",
        ));
    }
    if args
        .iter()
        .filter_map(|arg| arg.to_str())
        .any(|arg| arg == FLAG || arg.starts_with("--output-schema="))
    {
        return Err(AppError::new(
            ErrorCode::UnsafeArgument,
            "Managed output schema conflicts with an existing argument",
        ));
    }

    let file = prompt_file
        .parent()
        .ok_or_else(invalid_layout)?
        .join("output-schema.json");
    arr_types::template::check_path(&file, launch)?;
    if super::SANDBOX_GRANT
        .try_with(|g| {
            matches!(
                &*g.borrow(), Some(super::SandboxGrant::Wrapped { prepared, .. })
                    if prepared.policy().read_roots.contains(&file)
            )
        })
        .unwrap_or(false)
    {
        if !crate::paths::plain_path(&file)
            || !file.is_file()
            || std::fs::read(&file).map_err(|_| invalid_layout())? != schema.bytes()
        {
            return Err(invalid_layout());
        }
    } else {
        schema.stage(prompt_file)?;
    }

    // exec-level options are read by both exec and exec resume. Keep the
    // resume fragment and trailing prompt operand in their original positions.
    args.splice(1..1, [FLAG.into(), file.into_os_string()]);
    Ok(())
}

fn inject_web_tools(
    args: &mut Vec<OsString>,
    resolved: &super::contract::ResolvedInvocation,
    profile: RunProfile,
    resume: Option<&[OsString]>,
) -> Result<(), AppError> {
    use arr_types::catalog::{pinned_network, pinned_template, Carrier};
    let Some(seat) = WEB_TOOLS.try_with(Clone::clone).ok().flatten() else {
        return Ok(());
    };
    let invalid = || crate::aliases::args::unsafe_argument("Untrusted web tool template");
    if crate::storage::repo::exe_caps::invocation_seat(resolved).reference() != seat {
        return Err(invalid());
    }
    // A wrapped launch can normally accept other safe read-only arguments.
    // The web variant requires an exact built-in match, including resume flags.
    let key = match profile {
        RunProfile::ReadOnlyChat
            if crate::aliases::args::readonly_launch_allowed(resolved, false) =>
        {
            "readonly-chat"
        }
        RunProfile::SandboxWrite
            if crate::aliases::args::pinned_write(resolved) == Some(Carrier::Wrap) =>
        {
            "sandbox-write"
        }
        _ => return Err(invalid()),
    };
    let pin = pinned_template(&resolved.executable, key).ok_or_else(invalid)?;
    if let Some(fragment) = resume {
        let expected = pin.resume_args.ok_or_else(invalid)?;
        if expected.len() != fragment.len()
            || !expected.iter().zip(fragment).all(|(pattern, arg)| {
                if pattern == "{session_ref}" {
                    arg.to_str()
                        .is_some_and(arr_types::drivers::valid_session_ref)
                } else {
                    arg == pattern.as_str()
                }
            })
        {
            return Err(invalid());
        }
    }
    let template = pinned_network(&resolved.executable)
        .and_then(|network| network.web_tools_args.as_deref())
        .ok_or_else(invalid)?;
    let tools = pin
        .profile
        .extra_args
        .windows(2)
        .find(|pair| pair[0] == "--tools")
        .ok_or_else(invalid)?;
    let index = args
        .windows(2)
        .position(|pair| pair[0] == tools[0].as_str() && pair[1] == tools[1].as_str())
        .ok_or_else(invalid)?;
    // Replace, never append a second --tools. Both sides of the substitution
    // are from the embedded catalog, not from rendered argv or user patches.
    args.splice(
        index..index + 2,
        template
            .iter()
            .map(|arg| OsString::from(arg.replace("{profileTools}", &tools[1]))),
    );
    Ok(())
}

fn insert_resume_args(
    args: &mut Vec<OsString>,
    delivery: &PromptDelivery,
    fragment: Option<Vec<OsString>>,
) {
    let Some(fragment) = fragment else { return };
    let trailing = match delivery {
        PromptDelivery::Stdin { arg_marker } => arg_marker
            .as_ref()
            .is_some_and(|marker| args.last().is_some_and(|arg| arg == marker.as_str())),
        _ => true,
    };
    let index = args.len().saturating_sub(usize::from(trailing));
    args.splice(index..index, fragment);
}

#[async_trait]
impl AgentRunner for LocalTransport {
    fn id(&self) -> &str {
        "local"
    }

    async fn health_check(&self) -> Result<Vec<NodeStatus>, AppError> {
        self.exec.process()?;
        let runtime =
            self.health.as_ref().ok_or_else(|| {
                AppError::new(ErrorCode::NodeUnavailable, "No probe status source")
            })?()
            .await;
        node_status(&runtime.aliases, &runtime.storage).await
    }

    async fn invoke(&self, req: AgentInvokeRequest) -> Result<AgentEventStream, AppError> {
        let supervisor = self.exec.process()?;
        let launch = self
            .exec
            .launch_plan(&req.resolved.program, req.resolved.program_kind);
        if matches!(launch, LaunchPlan::BatchFallback) {
            arr_kernel_api::exec::validate_launch_path(
                &req.resolved.program,
                req.resolved.program_kind,
            )?;
        }
        let sandbox = check_layout(&req, &launch)?;
        let staged = super::SANDBOX_GRANT
            .try_with(|g| match &*g.borrow() {
                Some(super::SandboxGrant::Wrapped { prompt_index, .. }) => {
                    Some(prompt_index.clone())
                }
                _ => None,
            })
            .ok()
            .flatten();
        let index = match staged {
            Some(index) => index,
            None => {
                crate::runs::RunService::span_prompt_index(&self.exec, &req.prompt_file).await?
            }
        };
        let mcp = match (&self.health, mcp_sidecar()) {
            (Some(runtime), Some(binary)) => runtime().await.register_mcp(&req, &binary).await,
            _ => Ok(None),
        };
        let r = req.resolved;
        let (mut args, delivery) = render_with_optional_mcp(mcp, |registration| {
            render_delivery(
                &launch,
                &r.prompt_delivery,
                &r.args,
                &req.runtime,
                index.as_deref().unwrap_or(&req.prompt_file),
                sandbox,
                registration,
            )
        })?;
        let resume = super::CLI_RESUME.try_with(Clone::clone).ok().flatten();
        inject_web_tools(&mut args, &r, req.profile, resume.as_deref())?;
        insert_resume_args(&mut args, &delivery, resume);
        if let Ok(Some(schema)) = OUTPUT_SCHEMA.try_with(|schema| *schema) {
            inject_output_schema(&mut args, &launch, &req.prompt_file, schema)?;
        }
        let stdin = if matches!(delivery, PromptDelivery::Stdin { .. }) {
            if let Some(index) = index {
                let pointer = arr_types::template::prompt_pointer(&index, false)?;
                StdinPlan::WriteAndClose(StdinInput::Bytes(pointer.into_bytes()))
            } else {
                StdinPlan::WriteAndClose(StdinInput::File(req.prompt_file))
            }
        } else {
            StdinPlan::CloseImmediately
        };
        let spec = SpawnSpec {
            program: r.program,
            cwd: req.cwd,
            env: r.env,
            // RunService owns the normal deadline and aborts with a typed
            // reason. Keep the supervisor deadline as a cleanup fallback.
            timeout: r.timeout.saturating_add(Duration::from_secs(30)),
            args,
            stdin,
            deny_programs: Vec::new(),
            verify_direct: false,
            verifier_argv0: None,
            output_chunk_bytes: arr_kernel_api::exec::MAX_OUTPUT_CHUNK_BYTES,
            idle_timeout: None,
            raw_output: false,
        };
        let spec = wrap(spec, &req.span_id)?;
        let child = supervisor.spawn(spec).await?;
        self.track(req.span_id, child).await
    }

    async fn abort(&self, handle: &ExecutionHandle, reason: AbortReason) -> Result<(), AppError> {
        let cleanup = {
            let mut active = self.active.lock().await;
            let process = active.get_mut(&handle.span_id).ok_or_else(|| {
                AppError::new(ErrorCode::RunNotActive, "No active process for this span")
            })?;
            if !matches!(
                process.reason,
                Some(AbortReason::UserCancel | AbortReason::InterruptGuard)
            ) {
                process.reason = Some(reason);
            }
            process.cancel.cancel();
            process.cleanup.clone()
        };
        wait_cleanup(cleanup).await
    }
}

impl LocalTransport {
    async fn track(
        &self,
        id: String,
        mut child: Box<dyn ProcessHandle>,
    ) -> Result<AgentEventStream, AppError> {
        let Some(mut lines) = child.lines() else {
            child
                .kill_tree()
                .await
                .map_err(arr_kernel_api::exec::unconfirmed_tree)?;
            return Err(AppError::new(
                ErrorCode::ProcessSpawnFailed,
                "Missing output receiver",
            ));
        };
        let handle = ExecutionHandle {
            span_id: id.clone(),
        };
        let cancel = child.cancel_handle();
        let active = self.active.clone();
        let (cleaned, cleanup) = watch::channel(None);
        active.lock().await.insert(
            id.clone(),
            ActiveProcess {
                cancel: cancel.clone(),
                reason: None,
                cleanup: cleanup.clone(),
            },
        );
        let (tx, events) = mpsc::channel(128);
        let (release, released) = oneshot::channel::<()>();
        let mut drain_status = cleanup.clone();
        tokio::spawn(async move {
            let drain = async {
                loop {
                    tokio::select! {
                        line = lines.recv() => match line {
                            Some(line) => if tx.send(line.map(RunnerEvent::RawLine)).await.is_err() { break; },
                            None => return,
                        },
                        _ = tx.closed() => break,
                        _ = async { let _ = drain_status.wait_for(|s| matches!(s, Some(Err(_)))).await; } => break,
                    }
                }
                cancel.cancel();
            };
            let wait = async {
                let exit = child.wait().await;
                let cleanup = match exit {
                    Ok(_) => Ok(()),
                    Err(_) => child
                        .kill_tree()
                        .await
                        .map_err(arr_kernel_api::exec::unconfirmed_tree),
                };
                cleaned.send_replace(Some(cleanup));
                exit
            };
            let (_, exit) = tokio::join!(drain, wait);
            let reason = active
                .lock()
                .await
                .get(&id)
                .and_then(|process| process.reason);
            let end = exit.and_then(|exit| match reason {
                Some(AbortReason::UserCancel) => Err(AppError::new(
                    ErrorCode::CancelledByUser,
                    "Cancelled by user",
                )),
                Some(AbortReason::Timeout) => Err(AppError::new(
                    ErrorCode::ProcessTimeout,
                    "Process exceeded its timeout",
                )),
                Some(AbortReason::InterruptGuard) => Err(AppError::new(
                    ErrorCode::InterruptGuardTriggered,
                    crate::guard::GUARD_STOPPED,
                )),
                _ => Ok(RunnerEvent::Exited(exit)),
            });
            let _ = tx.send(end).await;
            drop(tx);
            // Keep even a negative receipt addressable until its owner has
            // finished draining and adjudicating any concurrent abort.
            let _ = released.await;
            active.lock().await.remove(&id);
        });
        Ok(AgentEventStream {
            handle,
            events,
            cleanup: Some(Box::pin(async move {
                let _release = release;
                wait_cleanup(cleanup).await
            })),
        })
    }
}

async fn wait_cleanup(
    mut cleanup: watch::Receiver<Option<Result<(), AppError>>>,
) -> Result<(), AppError> {
    let result = cleanup
        .wait_for(Option::is_some)
        .await
        .map_err(|_| AppError::new(ErrorCode::ProcessSpawnFailed, "Lost process cleanup status"))?;
    result.as_ref().cloned().unwrap_or_else(|| {
        Err(AppError::new(
            ErrorCode::ProcessSpawnFailed,
            "Missing process cleanup status",
        ))
    })
}

fn check_layout(req: &AgentInvokeRequest, launch: &LaunchPlan) -> Result<bool, AppError> {
    let dir = req.prompt_file.parent().ok_or_else(invalid_layout)?;
    let base = dir.parent().ok_or_else(invalid_layout)?;
    let r = &req.resolved;
    canonical_prompt_in(&req.prompt_file, &req.span_id, launch, base)?;
    let sandbox = req.profile == RunProfile::SandboxWrite;
    let provisioned = sandbox
        && super::CARD_CWD
            .try_with(|cwd| cwd.as_ref() == Some(&req.cwd))
            .unwrap_or(false);
    if (req.cwd != dir.join("work") && !provisioned)
        || !plain_path(&req.cwd)
        || !req.cwd.is_dir()
        || dunce::canonicalize(&req.cwd).ok().as_deref() != Some(&req.cwd)
    {
        return Err(invalid_layout());
    }
    use arr_types::catalog::Carrier;
    let wrapped = super::SANDBOX_GRANT
        .try_with(|g| {
            matches!(
                &*g.borrow(),
                Some(super::SandboxGrant::Wrapped { .. } | super::SandboxGrant::Weak { .. })
            )
        })
        .unwrap_or(false);
    let write = crate::aliases::args::pinned_write(r);
    if !sandbox && write != Some(Carrier::Native) {
        if !crate::aliases::args::readonly_launch_allowed(r, wrapped) {
            return Err(crate::aliases::args::unsafe_argument(
                "Untrusted read-only driver arguments",
            ));
        }
    } else {
        let temp = dunce::canonicalize(env::temp_dir()).map_err(|_| invalid_layout())?;
        if within(&req.cwd, &temp) {
            return Err(crate::sandbox::violation(
                "Sandbox cwd must be outside the temporary directory",
            ));
        }
        use crate::storage::repo::exe_caps::{invocation_seat, WRITE_PERMIT};
        let custom = WRITE_PERMIT
            .try_with(|permit| {
                permit
                    .as_ref()
                    .filter(|p| p.seat == invocation_seat(r))
                    .map(|p| p.custom)
            })
            .ok()
            .flatten()
            .ok_or_else(invalid_layout)?;
        if !sandbox
            || base.file_name().is_none_or(|name| name != "sandbox-work")
            || (!custom
                && match write {
                    Some(Carrier::Native) => false,
                    Some(Carrier::Wrap) => !wrapped,
                    None => true,
                })
            || (!custom && !r.env.inherit)
            || r.env
                .remove
                .iter()
                .chain(r.env.set.keys())
                .any(|key| sandbox_temp_key(key))
        {
            return Err(invalid_layout());
        }
        // Custom DriverSpec invocation templates already went through the structured renderer.
        return Ok(!custom);
    }
    Ok(sandbox)
}

fn wrap(mut spec: SpawnSpec, span: &str) -> Result<SpawnSpec, AppError> {
    use super::{denied, SandboxGrant};
    // Take, don't clone: the registration can authorize at most one spawn.
    let grant = super::SANDBOX_GRANT
        .try_with(|g| g.borrow_mut().take())
        .ok()
        .flatten()
        .ok_or_else(denied)?;
    let home = match &grant {
        SandboxGrant::Native => return Ok(spec),
        SandboxGrant::Wrapped {
            ticket, prepared, ..
        } => {
            if ticket.attempt != span {
                return Err(denied());
            }
            prepared.validate_ticket(ticket)?;
            &prepared.policy().home
        }
        SandboxGrant::Weak { attempt, home } if attempt == span => home,
        _ => return Err(denied()),
    };
    let roots: Vec<_> = ["HOME", "USERPROFILE", "XDG_RUNTIME_DIR"]
        .into_iter()
        .filter_map(env::var_os)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .collect();
    let state = STATE_DIR.try_with(Clone::clone).ok().flatten();
    if let Some((names, path)) = &state {
        if !names.is_empty() {
            arr_kernel_api::sandbox::overlay_state_dir_env(
                &mut spec.env,
                names,
                path,
                env::vars_os(),
                &roots,
            )?;
        }
    }
    // Inherit only the policy intersection, never the launcher's ambient environment.
    if spec.env.inherit {
        for key in ["PATH", "LANG", "SYSTEMROOT", "WINDIR"].into_iter().chain(
            match &grant {
                SandboxGrant::Wrapped { prepared, .. } => prepared.policy().env_allow.as_slice(),
                _ => &[],
            }
            .iter()
            .filter_map(|k| k.to_str()),
        ) {
            if !arr_types::environment::contains_case(&spec.env.remove, key) {
                if let Ok(value) = env::var(key) {
                    if !env::split_paths(&value).any(|p| roots.iter().any(|r| p.starts_with(r))) {
                        spec.env.set.entry(key.into()).or_insert(value);
                    }
                }
            }
        }
    }
    spec.env.inherit = false;
    spec.env.set.retain(|k, _| {
        !k.eq_ignore_ascii_case("SSH_AUTH_SOCK") && !k.to_ascii_uppercase().ends_with("_PROXY")
    });
    spec.env
        .set
        .insert("HOME".into(), home.to_string_lossy().into_owned());
    if let SandboxGrant::Wrapped {
        host,
        prepared,
        ticket,
        ..
    } = grant
    {
        return host.wrap(spec, &prepared, &ticket);
    }
    for (key, leaf) in [
        ("HOME", ""),
        ("USERPROFILE", ""),
        ("APPDATA", "AppData/Roaming"),
        ("LOCALAPPDATA", "AppData/Local"),
        ("TMPDIR", "tmp"),
        ("TEMP", "tmp"),
        ("TMP", "tmp"),
        ("XDG_CONFIG_HOME", ".config"),
        ("XDG_CACHE_HOME", ".cache"),
        ("XDG_DATA_HOME", ".local/share"),
        ("XDG_STATE_HOME", ".local/state"),
        ("XDG_RUNTIME_DIR", "run"),
    ] {
        spec.env.set.retain(|k, _| !k.eq_ignore_ascii_case(key));
        spec.env
            .set
            .insert(key.into(), home.join(leaf).to_string_lossy().into_owned());
    }
    Ok(spec)
}

fn invalid_layout() -> AppError {
    AppError::new(
        ErrorCode::UnsafeArgument,
        "Invalid span working directory or prompt file",
    )
}

pub type LocalCliRunner = LocalTransport;

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::{aliases::model::AliasConfig, runner::contract::RuntimeArgs};
    use std::{fs, path::Path};

    #[test]
    fn resume_preserves_prompt_position_and_unset_argv() {
        for (delivery, tail) in [
            (PromptDelivery::Stdin { arg_marker: None }, None),
            (
                PromptDelivery::Stdin {
                    arg_marker: Some("-".into()),
                },
                Some("-"),
            ),
            (PromptDelivery::Pointer, Some("read prompt.txt")),
            (PromptDelivery::FileRef, Some("prompt.txt")),
        ] {
            let mut args = vec![OsString::from("exec"), OsString::from("--json")];
            args.extend(tail.map(OsString::from));
            let before = args.clone();
            insert_resume_args(&mut args, &delivery, None);
            assert_eq!(args, before);
            let flag = if tail.is_none() { "--resume" } else { "resume" };
            insert_resume_args(
                &mut args,
                &delivery,
                Some(vec![flag.into(), "session".into()]),
            );
            let mut expected = vec!["exec", "--json", flag, "session"];
            expected.extend(tail);
            assert_eq!(args, expected);
        }
    }

    #[tokio::test]
    async fn mcp_registration_requires_local_proof_sidecar_and_live_switch(
    ) -> Result<(), Box<dyn std::error::Error>> {
        use crate::{approval::guard::desktop_owner, ipc::dto::ExeCapsProbeReq, paths::AppPaths};
        use serde_json::{json, Value};
        let tmp = tempfile::tempdir()?;
        let root = dunce::canonicalize(tmp.path())?;
        let file = root.join("aliases.json");
        let storage = Storage::init(&AppPaths {
            data_dir: root.clone(),
            db_path: root.join("test.db"),
            log_dir: root.clone(),
            config_dir: root.clone(),
            aliases_path: file.clone(),
            temp_dir: root.clone(),
            sandbox_work_dir: root.join("sandbox-work"),
        })?;
        let mut raw: Value =
            serde_json::from_str(include_str!("../../../../config/model-aliases.json"))?;
        raw["context"] = json!({"mcp":{"maxResponseBytes":8192}});
        fs::write(&file, raw.to_string())?;
        let aliases = Arc::new(ModelAliasRegistry::watch(&file, |_| {}));
        let runtime = node_health(&aliases, &storage).await;
        let binary = env::current_exe()?;
        assert!(sibling_sidecar(&root.join("controller")).is_none());
        storage.upsert_custom_driver(serde_json::from_value(json!({
            "id":"fixture", "displayName":"Fixture", "defaultModel":"sample", "command":binary,
            "mcpInjection":{"configFlag":"--mcp-config","serverName":"kordox"},
            "invoke":{"baseArgs":[], "promptDelivery":{"mode":"stdin"}, "outputParser":"plain-text"},
            "profiles":{"readonly":{"extraArgs":[]}}
        }))?, true).await?;
        let probe: ExeCapsProbeReq = serde_json::from_value(json!({
            "requestId":crate::ids::new_id(), "executableId":"fixture", "deviceId":"local", "kind":"probe:mcp"
        }))?;
        let base = aliases.config()?;
        let config = crate::policy::PolicyEngine::runtime_config(&storage, &base).await?;
        let span_id = crate::ids::new_id();
        let dir = root.join(&span_id);
        let req = AgentInvokeRequest {
            span_id,
            resolved: crate::storage::repo::exe_caps::probe_invocation(&config, &probe)?,
            cwd: dir.join("work"),
            prompt_file: dir.join("prompt.txt"),
            runtime: RuntimeArgs::default(),
            profile: RunProfile::ReadOnlyChat,
        };
        fs::create_dir_all(&req.cwd)?;
        fs::write(&req.prompt_file, "prompt")?;
        assert!(runtime.register_mcp(&req, &binary).await?.is_none());
        storage
            .exe_caps_probe_with_mcp(
                desktop_owner(),
                probe,
                &base,
                &crate::runner::local_only(),
                Some(binary.clone()),
                |_, _| async {
                    let mut draft = arr_types::ExeCaps::default();
                    draft.supports_mcp.declared = Some(true);
                    draft.supports_mcp.verified = Some(arr_types::VerifiedBy {
                        via: "probe:mcp".into(),
                        at: crate::clock::now_utc_ms(),
                        probe_version: arr_types::ExeCaps::PROBE_VERSION,
                    });
                    Ok(draft)
                },
            )
            .await?;
        let render = |registration: Option<&Registration>| {
            render_delivery(
                &LaunchPlan::Direct,
                &req.resolved.prompt_delivery,
                &req.resolved.args,
                &req.runtime,
                &req.prompt_file,
                false,
                registration,
            )
        };
        let (args, _) =
            render_with_optional_mcp(runtime.register_mcp(&req, &binary).await, render)?;
        assert_eq!(args[0], "--mcp-config");
        assert_eq!(Path::new(&args[1]), dir.join("mcp.json"));
        // A create_new collision must neither abort delivery nor remove the existing file.
        let collision = runtime.register_mcp(&req, &binary).await;
        assert!(collision.is_err());
        assert_eq!(render_with_optional_mcp(collision, render)?, render(None)?);
        let value: Value = serde_json::from_slice(&fs::read(&args[1])?)?;
        let server = &value["mcpServers"]["kordox"];
        assert_eq!(server["command"], json!(binary));
        assert_eq!(server["args"][1], json!(req.cwd));
        assert_eq!(server["args"][5], "8192");
        raw["context"]["mcp"]["enabled"] = json!(false);
        fs::write(&file, raw.to_string())?;
        aliases.reload()?;
        assert!(runtime.register_mcp(&req, &binary).await?.is_none());
        Ok(())
    }

    #[test]
    fn optional_mcp_falls_back_only_when_plain_delivery_is_valid(
    ) -> Result<(), Box<dyn std::error::Error>> {
        use arr_types::{drivers::McpInjection, execution::ARGV_POINTER_MAX};
        let tmp = tempfile::Builder::new().prefix("mcp!").tempdir()?;
        let file = dunce::canonicalize(tmp.path())?.join("mcp.json");
        let full = format!("C:/{}", "p".repeat(ARGV_POINTER_MAX - 3));
        let over = format!("{full}p");
        for (launch, prompt, error) in [
            (LaunchPlan::Direct, full.as_str(), ErrorCode::PromptTooLarge),
            (
                LaunchPlan::BatchFallback,
                "C:/prompt.txt",
                ErrorCode::UnsafeArgument,
            ),
            (LaunchPlan::Direct, over.as_str(), ErrorCode::PromptTooLarge),
        ] {
            fs::write(&file, "{}")?;
            let registration = Registration {
                template: McpInjection {
                    config_flag: "--mcp-config".into(),
                    server_name: "kordox".into(),
                },
                file: file.clone(),
            };
            let render = |mcp: Option<&Registration>| {
                render_delivery(
                    &launch,
                    &PromptDelivery::FileRef,
                    &[ArgTemplate::Runtime(RuntimeSlot::PromptFile)],
                    &RuntimeArgs::default(),
                    Path::new(prompt),
                    false,
                    mcp,
                )
            };
            assert_eq!(render(Some(&registration)).unwrap_err().code, error);
            let result = render_with_optional_mcp(Ok(Some(registration)), render);
            assert!(!file.exists());
            if prompt.len() > ARGV_POINTER_MAX {
                assert_eq!(result.unwrap_err().code, ErrorCode::PromptTooLarge);
                assert_eq!(
                    render_with_optional_mcp(Ok(None), render).unwrap_err().code,
                    ErrorCode::PromptTooLarge
                );
            } else {
                assert_eq!(result?, render(None)?);
            }
        }
        Ok(())
    }

    struct Unreaped {
        entered: Arc<tokio::sync::Notify>,
        release: Arc<tokio::sync::Notify>,
        lines: Option<mpsc::Receiver<Result<super::super::contract::RawLine, AppError>>>,
    }

    struct Stop;
    impl ProcessControl for Stop {
        fn cancel(&self) {}
    }

    #[async_trait]
    impl ProcessHandle for Unreaped {
        fn lines(
            &mut self,
        ) -> Option<mpsc::Receiver<Result<super::super::contract::RawLine, AppError>>> {
            self.lines.take()
        }
        fn cancel_handle(&self) -> Arc<dyn ProcessControl> {
            Arc::new(Stop)
        }
        async fn wait(&mut self) -> Result<super::super::contract::ExitInfo, AppError> {
            Err(AppError::new(
                ErrorCode::ProcessSpawnFailed,
                "fixture wait failed",
            ))
        }
        async fn kill_tree(&mut self) -> Result<(), AppError> {
            self.entered.notify_one();
            self.release.notified().await;
            Err(AppError::new(
                ErrorCode::ProcessSpawnFailed,
                "fixture tree unconfirmed",
            ))
        }
    }

    #[tokio::test]
    async fn racing_abort_and_natural_completion_require_the_same_tree_receipt() {
        let runner = LocalTransport::new(Default::default());
        for after_terminal in [false, true] {
            let entered = Arc::new(tokio::sync::Notify::new());
            let release = Arc::new(tokio::sync::Notify::new());
            let (_open_pipe, lines) = mpsc::channel(1);
            let mut stream = runner
                .track(
                    crate::ids::new_id(),
                    Box::new(Unreaped {
                        entered: entered.clone(),
                        release: release.clone(),
                        lines: Some(lines),
                    }),
                )
                .await
                .assert_value();
            entered.notified().await;
            let mut receipt = stream.cleanup.take().assert_value();
            if after_terminal {
                release.notify_one();
                assert!(stream.events.recv().await.assert_value().is_err());
                assert!(stream.events.recv().await.is_none());
            }
            let abort = runner.abort(&stream.handle, AbortReason::UserCancel);
            tokio::pin!(abort);
            if !after_terminal {
                tokio::select! { biased;
                    _ = &mut abort => panic!("abort acknowledged a pending tree"),
                    _ = &mut receipt => panic!("completion acknowledged a pending tree"),
                    _ = std::future::ready(()) => (),
                }
                release.notify_one();
            }
            // Observe stop before releasing ownership of the span receipt.
            let stop = abort.await.err().assert_value();
            let finished = receipt.await.err().assert_value();
            assert!(arr_kernel_api::exec::tree_unconfirmed(&stop));
            assert!(arr_kernel_api::exec::tree_unconfirmed(&finished));
        }
    }

    #[test]
    fn workspace_write_cannot_launch_in_temp_even_with_valid_argv() {
        let temp = tempfile::tempdir().assert_value();
        let outside = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR")).assert_value();
        let span_id = crate::ids::new_id();
        let layout = |base: &Path| {
            let span = dunce::canonicalize(base)
                .assert_value()
                .join("sandbox-work")
                .join(&span_id);
            let cwd = span.join("work");
            let prompt_file = span.join("prompt.txt");
            fs::create_dir_all(&cwd).assert_value();
            fs::write(&prompt_file, "").assert_value();
            (cwd, prompt_file)
        };
        let mut config: AliasConfig =
            serde_json::from_str(include_str!("../../../../config/model-aliases.json"))
                .assert_value();
        let role = crate::storage::lane::role(arr_types::WorkflowSlot::Executor);
        let alias = &config.roles[crate::storage::lane::role_id(role)]
            .default
            .alias;
        config
            .executables
            .get_mut(&config.aliases[alias].executable)
            .assert_value()
            .command = Some(
            env::current_exe()
                .assert_value()
                .to_string_lossy()
                .into_owned(),
        );
        let default = &config.roles[crate::storage::lane::role_id(role)].default;
        let effort = serde_json::from_value(serde_json::json!(default.effort)).assert_value();
        let resolved = config
            .resolve_probe(role, alias, effort, &default.node)
            .assert_value();
        let (cwd, prompt_file) = layout(temp.path());
        let mut req = AgentInvokeRequest {
            span_id: span_id.clone(),
            resolved,
            cwd,
            prompt_file,
            runtime: RuntimeArgs::default(),
            profile: RunProfile::SandboxWrite,
        };
        assert_eq!(
            check_layout(&req, &LaunchPlan::Direct)
                .err()
                .assert_value()
                .code,
            ErrorCode::SandboxViolation
        );
        req.profile = RunProfile::ReadOnlyChat;
        assert_eq!(
            check_layout(&req, &LaunchPlan::Direct)
                .err()
                .assert_value()
                .code,
            ErrorCode::SandboxViolation
        );
        req.profile = RunProfile::SandboxWrite;
        // Both cases use the exact argv, including the quotes in the TOML settings.
        let args = render_sandbox_args(&req.resolved.args, &LaunchPlan::Direct).assert_value();
        assert_eq!(
            args.iter()
                .any(|arg| arg == r#"windows.sandbox="elevated""#),
            cfg!(windows)
        );
        assert!(render_sandbox_args(&req.resolved.args, &LaunchPlan::BatchFallback).is_err());
        (req.cwd, req.prompt_file) = layout(outside.path());
        use crate::storage::repo::exe_caps::{invocation_seat, WritePermit, WRITE_PERMIT};
        let permit = WritePermit {
            seat: invocation_seat(&req.resolved),
            custom: false,
            scope: vec![],
        };
        assert!(WRITE_PERMIT
            .sync_scope(Some(permit), || check_layout(&req, &LaunchPlan::Direct))
            .assert_value());
    }
}
