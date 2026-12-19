use std::{
    collections::HashMap,
    ffi::OsString,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, RwLock, Weak},
    time::Duration,
};

use crate::runner::contract::{AgentEventStream, AgentInvokeRequest, EventSink, ParserId};
use crate::transport::wire::{
    git::{self, Git, GitRunner},
    io_error,
    wire::{self, Session},
};
use arc_swap::ArcSwap;
use arr_cnp::{
    crypto::{sha256, Identity},
    node::*,
    rpc::{
        protocol_at_least, version_unsupported, CnpIncoming, CnpOutcome, JSON_RPC_VERSION,
        PROTOCOL_VERSION, SANDBOX_PROTOCOL_VERSION,
    },
};
use arr_kernel_api::exec::{
    tree_unconfirmed, unconfirmed_tree, ExecServices, ProcessHandle, SpawnSpec,
};
use arr_types::{
    error::{AppError, ErrorCode},
    execution::{
        AbortReason, AgentEvent, EnvPlan, ExecutionHandle, RawLine, RunProfile, RunnerEvent,
    },
    types::{NodeStatus, TranscriptStream},
};
use base64::{prelude::BASE64_STANDARD, Engine};
use tokio::{
    io::{AsyncReadExt, AsyncSeekExt},
    sync::{mpsc, oneshot, watch, Mutex},
};

use super::{lan, ssh};
use crate::{
    clock::now_utc_ms,
    storage::{
        repo::{
            cnp_tasks::CnpTask,
            devices::{DeviceEndpoint, DeviceRecord, SshMode},
        },
        Storage,
    },
};

mod context;
mod sandbox;
mod tasks;
pub use sandbox::{
    decode_run_event, decode_sandbox_caps, encode_sandbox_caps, probe_live, verify_remote_receipt,
    verify_run,
};
#[cfg(test)]
mod tests;

type BundleLocks = Mutex<HashMap<(String, String), Weak<Mutex<()>>>>;

const CANCEL_LIMIT: Duration = Duration::from_secs(15);

static NODE_STATUS_CHANGES: LazyLock<watch::Sender<()>> = LazyLock::new(|| watch::channel(()).0);

pub(crate) fn subscribe_node_status() -> watch::Receiver<()> {
    NODE_STATUS_CHANGES.subscribe()
}

pub(crate) fn notify_node_status() {
    NODE_STATUS_CHANGES.send_replace(());
}

pub(crate) struct SupervisedGit(pub(crate) ExecServices);

impl GitRunner for SupervisedGit {
    async fn run(
        &self,
        root: &Path,
        args: Vec<OsString>,
        env: EnvPlan,
        allow_difference: bool,
    ) -> Result<Vec<u8>, AppError> {
        let mut spec = SpawnSpec::new("git".into(), root.into(), env);
        spec.args = args;
        spec.timeout = Duration::from_secs(60);
        spec.raw_output = true;
        let mut child = self.0.process()?.spawn(spec).await?;
        let (stdout, exit) = git_output(child.as_mut()).await?;
        if exit == Some(0) || (allow_difference && exit == Some(1)) {
            Ok(stdout)
        } else {
            Err(git::conflict("Git rejected the workspace operation"))
        }
    }
}

async fn git_output(child: &mut dyn ProcessHandle) -> Result<(Vec<u8>, Option<i32>), AppError> {
    let result = async {
        let mut lines = child
            .lines()
            .ok_or_else(|| git::conflict("Could not read Git output"))?;
        let mut stdout = Vec::new();
        while let Some(line) = lines.recv().await {
            let line = line?;
            if line.stream == TranscriptStream::Stdout {
                if stdout.len().saturating_add(line.bytes.len()) > git::MAX_GIT_OUTPUT_BYTES {
                    return Err(git::conflict("Git output exceeds the transfer limit"));
                }
                stdout.extend(line.bytes);
            }
        }
        Ok((stdout, child.wait().await?))
    }
    .await;
    match result {
        Ok((stdout, exit)) => Ok((stdout, exit.code)),
        Err(error) => {
            // Dropping the pipes or requesting cancellation is not a tree receipt.
            child.kill_tree().await.map_err(unconfirmed_tree)?;
            Err(error)
        }
    }
}

#[derive(Clone)]
pub(super) enum Channel {
    Lan,
    Ssh(PathBuf),
}

#[derive(Clone)]
pub(super) struct CnpTransport {
    pub(super) storage: Storage,
    pub(super) exec: Arc<ArcSwap<ExecServices>>,
    pub(super) channel: Channel,
    root: PathBuf,
    active: Arc<Mutex<HashMap<String, Active>>>,
    cached: Arc<RwLock<Vec<NodeStatus>>>,
    sandbox_caps: Arc<RwLock<HashMap<String, sandbox::RemoteCaps>>>,
    decisions: Arc<Mutex<()>>,
    bundle_locks: Arc<BundleLocks>,
}

struct Active {
    node_id: String,
    stop: watch::Sender<Option<AbortReason>>,
    done: watch::Receiver<Option<Result<(), AppError>>>,
}

impl CnpTransport {
    pub(super) fn new(storage: Storage, data: &Path, channel: Channel) -> Self {
        Self {
            storage,
            channel,
            exec: Default::default(),
            root: data.join("cnp"),
            active: Arc::default(),
            cached: Arc::default(),
            sandbox_caps: Arc::default(),
            decisions: Arc::default(),
            bundle_locks: Arc::default(),
        }
    }

    fn git(&self) -> Git<SupervisedGit> {
        Git(SupervisedGit(self.exec().as_ref().clone()))
    }

    pub(super) fn exec(&self) -> Arc<ExecServices> {
        self.exec.load_full()
    }

    pub(super) fn id(&self) -> &'static str {
        match self.channel {
            Channel::Lan => "lan",
            Channel::Ssh(_) => "ssh",
        }
    }

    pub(super) fn ssh_program(&self) -> Result<&Path, AppError> {
        match &self.channel {
            Channel::Ssh(program) => Ok(program),
            Channel::Lan => Err(wire::protocol_error()),
        }
    }

    pub(super) fn controller_identity(&self) -> Result<Identity, AppError> {
        crate::transport::wire::load_identity(&self.root.join("controller.pkcs8"))
    }

    async fn device(&self, id: &str) -> Result<DeviceRecord, AppError> {
        self.storage
            .get_device(id)
            .await?
            .filter(|device| device.enabled && device.endpoint.kind() == self.id())
            .ok_or_else(|| {
                AppError::new(
                    ErrorCode::NodeUnavailable,
                    "Compute device is missing or disabled",
                )
            })
    }

    async fn session(&self, device: &DeviceRecord) -> Result<Session, AppError> {
        self.session_with_peer(device)
            .await
            .map(|(session, _)| session)
    }

    async fn session_with_peer(
        &self,
        device: &DeviceRecord,
    ) -> Result<(Session, String), AppError> {
        match &device.endpoint {
            DeviceEndpoint::Lan { .. } => {
                let session =
                    lan::session(&self.storage, device, &self.controller_identity()?).await?;
                Ok((session, device.id.clone()))
            }
            DeviceEndpoint::Ssh {
                mode: SshMode::Asnode,
                target,
                port,
            } => {
                let mut session =
                    ssh::session(&self.exec(), self.ssh_program()?, &device.endpoint).await?;
                let info = ssh::checked_info(&mut session, device.pubkey.as_deref()).await?;
                // Deferred SSH registration has an endpoint ID, not a public-key fingerprint.
                let deferred =
                    device.pubkey.is_none() && device.id == ssh::endpoint_id(target, *port);
                if !deferred && info.device_id != device.id {
                    return Err(arr_cnp::crypto::auth_error());
                }
                let floor = self.storage.cnp_protocol_floor(&info.device_id).await?;
                if !protocol_at_least(session.protocol(), floor) {
                    return Err(version_unsupported());
                }
                session.check_hello(&info).await?;
                ssh::check(&mut session).await?;
                if deferred {
                    self.storage
                        .pin_ssh_peer(&device.id, &info.device_id)
                        .await?;
                }
                self.storage
                    .record_cnp_protocol(&info.device_id, session.protocol())
                    .await?;
                Ok((session, info.device_id))
            }
            _ => Err(AppError::new(
                ErrorCode::ExecutionModeForbidden,
                "Device has no CNP session",
            )),
        }
    }

    pub(super) async fn transfer_context(
        &self,
        device_id: &str,
        span_id: &str,
        manifest: &arr_kernel_api::context::ContextManifest,
        provider: Arc<dyn arr_kernel_api::context::ContextBundleProvider>,
    ) -> Result<usize, AppError> {
        let device = self.device(device_id).await?;
        let mut session = self.session(&device).await?;
        self.deliver_context(&device, &mut session, span_id, None, manifest, provider)
            .await
    }

    pub(super) fn cached_health(&self) -> Vec<NodeStatus> {
        self.cached
            .read()
            .map_or_else(|_| Vec::new(), |rows| rows.clone())
    }

    pub(super) async fn health_check(&self) -> Result<Vec<NodeStatus>, AppError> {
        let result = self.refresh_health().await;
        // Failed checks can also invalidate cached capabilities.
        notify_node_status();
        result
    }

    async fn refresh_health(&self) -> Result<Vec<NodeStatus>, AppError> {
        let mut checks = tokio::task::JoinSet::new();
        let devices: Vec<_> = self
            .storage
            .list_devices()
            .await?
            .into_iter()
            .filter(|device| device.endpoint.kind() == self.id())
            .collect();
        if let Ok(mut caps) = self.sandbox_caps.write() {
            caps.retain(|id, _| {
                devices
                    .iter()
                    .any(|device| device.enabled && &device.id == id)
            });
        }
        for device in devices {
            let transport = self.clone();
            checks.spawn(async move { transport.check_device(device).await });
        }
        let mut rows = Vec::new();
        while let Some(status) = checks.join_next().await {
            rows.push(status.map_err(|_| wire::offline())??);
        }
        rows.sort_by(|left, right| left.id.cmp(&right.id));
        if let Ok(mut cached) = self.cached.write() {
            *cached = rows.clone();
        }
        Ok(rows)
    }

    async fn check_device(&self, device: DeviceRecord) -> Result<NodeStatus, AppError> {
        if let Ok(mut caps) = self.sandbox_caps.write() {
            caps.remove(&device.id);
        }
        let probes = if !device.enabled {
            None
        } else if is_direct(&device) {
            ssh::direct_probe(&self.exec(), self.ssh_program()?, &device.endpoint)
                .await
                .ok()
        } else {
            match self.session_with_peer(&device).await {
                Ok((mut session, peer_id)) => Some(
                    self.refresh_probe(&mut session, &device.id, &peer_id)
                        .await?,
                ),
                Err(_) => None,
            }
        };
        let online = probes
            .as_ref()
            .is_some_and(|rows| !is_direct(&device) || !rows.is_empty());
        if let Some(rows) = probes.filter(|_| online) {
            let mut refreshed = device.clone();
            refreshed.last_seen_at = Some(now_utc_ms());
            self.storage.upsert_device(refreshed, Some(rows)).await?;
        }
        let probes = self.storage.list_device_executors(&device.id).await?;
        let last_probe_at = probes.iter().map(|row| row.probe.last_probed_at).max();
        let (agents, providers) = device_routes(probes.into_iter().map(|row| row.probe));
        Ok(NodeStatus {
            id: device.id.clone(),
            display: device.display_name,
            runner: self.id().into(),
            enabled: device.enabled,
            online: Some(online),
            agents,
            providers,
            running_spans: self
                .active
                .lock()
                .await
                .values()
                .filter(|run| run.node_id == device.id)
                .count() as u32,
            max_concurrent: Some(4),
            last_probe_at,
            detail: None,
        })
    }

    pub(super) async fn invoke(
        &self,
        req: AgentInvokeRequest,
    ) -> Result<AgentEventStream, AppError> {
        let device = self.device(&req.resolved.node).await?;
        let id = crate::transport::wire::span_id(&req.span_id)?;
        let receipt_gate = self.run_receipt_gate(&device, &id).await?;
        let prompt = read_prompt(&req.prompt_file).await?;
        let direct = is_direct(&device);
        let switch_scope: Option<String> = self.storage.read({
            let id = id.clone();
            move |c| {
                use rusqlite::OptionalExtension;
                c.query_row(
                    "SELECT json_extract(output_json,'$.seatSwitch.scope') FROM orchestration_steps WHERE span_id=?1",
                    [id], |r| r.get(0),
                ).optional().map_err(crate::storage::repo::approval_audit::db_error)
                    .map(Option::flatten)
            }
        }).await?;
        let context = crate::runner::REMOTE_CONTEXT
            .try_with(Clone::clone)
            .ok()
            .flatten();
        if context.is_some() && (direct || req.profile != RunProfile::ReadOnlyChat) {
            return Err(AppError::new(
                ErrorCode::ContextBundleIncomplete,
                "Managed context requires a read-only job on a context-capable node",
            ));
        }
        let seed = crate::runner::REMOTE_SEED
            .try_with(Clone::clone)
            .ok()
            .flatten();
        use crate::storage::repo::exe_caps::{invocation_seat, WRITE_PERMIT};
        let scope = WRITE_PERMIT
            .try_with(|permit| {
                permit
                    .as_ref()
                    .filter(|p| p.seat == invocation_seat(&req.resolved))
                    .map(|p| p.scope.clone())
            })
            .ok()
            .flatten();
        let managed = crate::runner::CARD_CWD
            .try_with(|cwd| cwd.as_ref() == Some(&req.cwd))
            .unwrap_or(false);
        if (scope.is_some() && !managed && seed.is_none())
            || ((managed || seed.is_some())
                && (scope.is_none() || direct || req.profile != RunProfile::SandboxWrite))
        {
            return Err(AppError::new(
                ErrorCode::ExecutionModeForbidden,
                "Missing RemoteJob write permit",
            ));
        }
        let seeded_workspace = scope.as_ref().map(|_| req.cwd.clone());
        let mut task = CnpTask {
            id: id.clone(),
            node_id: device.id.clone(),
            transport: self.id().into(),
            root: None,
            project_id: None,
            base: None,
            head: None,
            state: "dispatching".into(),
            error: None,
            write: req.profile == RunProfile::SandboxWrite,
            scope,
        };
        let source = if direct {
            None
        } else if managed {
            Some((req.cwd.clone(), None))
        } else {
            self.source(&req).await?
        };
        if let Some((root, project)) = source {
            task.root = Some(root);
            task.project_id = project;
        }
        let write = req.profile == RunProfile::SandboxWrite;
        if write && task.root.is_none() {
            return Err(AppError::new(
                ErrorCode::ExecutionModeForbidden,
                "Remote writes require a Git project and a synchronized workspace",
            ));
        }
        let mut session = if direct {
            None
        } else {
            Some(self.session(&device).await?)
        };
        if (receipt_gate.is_some() || switch_scope.is_some())
            && session
                .as_ref()
                .is_none_or(|session| session.protocol() != SANDBOX_PROTOCOL_VERSION)
        {
            return Err(version_unsupported());
        }
        if switch_scope.is_some()
            && switch_scope
                != self.cached_node_quota_scope(
                    &device.id,
                    &req.resolved.executable,
                    &req.resolved.alias,
                    &req.resolved.provider,
                )
        {
            return Err(AppError::new(
                ErrorCode::NodeUnavailable,
                "Remote seat account evidence changed",
            ));
        }
        let direct_spec = if direct {
            Some(ssh::direct_run(
                self.ssh_program()?,
                &device.endpoint,
                &req,
                prompt.as_bytes().to_vec(),
            )?)
        } else {
            None
        };
        self.storage
            .reserve_cnp_task(task.clone())
            .await
            .map_err(|error| {
                if error.code == ErrorCode::RemoteResultUnknown {
                    unconfirmed_tree(error)
                } else {
                    error
                }
            })?;
        let start = async {
            if let Some(session) = session.as_mut() {
                let workspace_ref = if let Some(root) = &task.root {
                    let source = seed
                        .as_ref()
                        .map_or(root.as_path(), |gate| gate.seed.project_root.as_path());
                    let dir = self.task_dir(&id)?;
                    let base = prepare_bundle(
                        &self.git(),
                        source,
                        &dir,
                        task.scope.as_deref().zip(seeded_workspace.as_deref()),
                    )
                    .await?;
                    let path = dir.join("input.bundle");
                    if protocol_at_least(session.protocol(), PROTOCOL_VERSION) {
                        let manifest = bundle_manifest(&path, &id, &base).await?;
                        match send_bundle(session, &path, &manifest).await {
                            Err(error) if error.code == ErrorCode::RemoteNodeOffline => {
                                // Nothing has started yet. Reconnect to the same pinned node and
                                // resume only the content-addressed workspace transfer.
                                *session = self.session(&device).await?;
                                if !protocol_at_least(session.protocol(), PROTOCOL_VERSION)
                                    || ((receipt_gate.is_some() || switch_scope.is_some())
                                        && session.protocol() != SANDBOX_PROTOCOL_VERSION)
                                {
                                    return Err(version_unsupported());
                                }
                                send_bundle(session, &path, &manifest).await?;
                            }
                            result => result?,
                        }
                    } else {
                        sync_legacy(session, &path, &id, &base).await?;
                    }
                    task.base = Some(base);
                    self.storage.update_cnp_task(&task, "dispatching").await?;
                    Some(id.clone())
                } else {
                    None
                };
                if let Some(context) = context {
                    let supported = if protocol_at_least(session.protocol(), PROTOCOL_VERSION) {
                        match session
                            .call::<_, bool>(arr_kernel_api::context::CONTEXT_SUPPORTED, ())
                            .await
                        {
                            Ok(supported) => supported,
                            Err(error) if error.code == ErrorCode::NotImplemented => false,
                            Err(error) => return Err(error),
                        }
                    } else {
                        false
                    };
                    if supported {
                        self.deliver_context(
                            &device,
                            session,
                            &id,
                            Some(&context.run_id),
                            &context.manifest,
                            context.provider,
                        )
                        .await?;
                    } else {
                        return Err(AppError::new(
                            ErrorCode::ContextBundleIncomplete,
                            "The selected node cannot deliver the full review context",
                        ));
                    }
                }
                if let Some(gate) = &receipt_gate {
                    self.storage.claim_remote_sandbox(&gate.ticket).await?;
                }
                start_run(
                    session,
                    RunStart {
                        span_id: id.clone(),
                        driver_id: req.resolved.executable,
                        model: req.resolved.cli_model,
                        effort: req.resolved.effort,
                        prompt,
                        workspace_ref,
                        allowed_paths: task.scope.clone(),
                        write_scope: if write {
                            WriteScope::WorkspaceWrite
                        } else {
                            WriteScope::ReadOnly
                        },
                    },
                    receipt_gate
                        .as_ref()
                        .map(|gate| gate.ticket.request().clone()),
                )
                .await?;
            }
            task.state = "running".into();
            self.storage
                .update_cnp_task(&task, "dispatching")
                .await
                .map_err(|error| {
                    // The CNP peer accepted CREATE. Direct SSH, in contrast, has
                    // not even spawned its local client at this point.
                    if session.is_some() {
                        unconfirmed_tree(error)
                    } else {
                        error
                    }
                })
        }
        .await;
        if let Err(error) = start {
            task.state =
                if tree_unconfirmed(&error) || error.code == ErrorCode::RemoteResultUnknown {
                    "result_unknown"
                } else {
                    "failed"
                }
                .into();
            task.error = Some(error.clone());
            if let Err(save) = self.storage.update_cnp_task(&task, "dispatching").await {
                if !tree_unconfirmed(&error) {
                    return Err(save);
                }
                tracing::warn!(code = ?save.code, "Could not record unconfirmed remote dispatch");
            }
            return Err(error);
        }
        let (stop, token) = watch::channel(None);
        let (done, wait) = watch::channel(None);
        let (release, released) = oneshot::channel::<()>();
        let (tx, events) = mpsc::channel(128);
        self.active.lock().await.insert(
            id.clone(),
            Active {
                node_id: device.id.clone(),
                stop,
                done: wait.clone(),
            },
        );
        let transport = self.clone();
        let task_id = id.clone();
        tokio::spawn(async move {
            let marker = RunnerEvent::Parsed {
                raw: RawLine {
                    stream: TranscriptStream::Meta,
                    bytes: Vec::new(),
                    received_at: now_utc_ms(),
                },
                events: vec![AgentEvent::RemoteJob {
                    task_id: task_id.clone(),
                    state: Some("running".into()),
                }],
            };
            let _ = tx.send(Ok(marker)).await;
            let mut terminated = false;
            let mut result = if let Some(mut session) = session {
                transport
                    .stream(
                        &mut session,
                        &mut task,
                        token,
                        &tx,
                        &mut terminated,
                        (seed.as_ref(), receipt_gate.as_ref()),
                    )
                    .await
            } else if let Some((spec, parser)) = direct_spec {
                direct_stream(&transport.exec(), spec, parser, token, &tx, &mut terminated).await
            } else {
                Err(wire::protocol_error())
            };
            if let (Ok(exit), Some(work)) = (&result, seeded_workspace.as_deref()) {
                if exit.code == Some(0) {
                    if let Err(error) = transport.materialize(&task, work).await {
                        task.head = None;
                        result = Err(error);
                    }
                }
            }
            let cleanup = cleanup_receipt(terminated, &result);
            task.state = match &result {
                _ if cleanup.is_err() => "result_unknown",
                Ok(exit) if exit.code == Some(0) => "succeeded",
                Err(error)
                    if matches!(
                        error.code,
                        ErrorCode::CancelledByUser | ErrorCode::InterruptGuardTriggered
                    ) =>
                {
                    "cancelled"
                }
                Err(error) if error.code == ErrorCode::RemoteResultUnknown => "result_unknown",
                _ => "failed",
            }
            .into();
            task.error = cleanup.as_ref().err().or(result.as_ref().err()).cloned();
            done.send_replace(Some(cleanup));
            let saved = transport.storage.update_cnp_task(&task, "running").await;
            let _ = tx.send(saved.and(result).map(RunnerEvent::Exited)).await;
            drop(tx);
            // Abort and natural completion address the same receipt, even
            // after the consumer has observed the terminal event and EOF.
            let _ = released.await;
            transport.active.lock().await.remove(&task_id);
        });
        Ok(AgentEventStream {
            cleanup: Some(Box::pin(async move {
                let _release = release;
                wait_cleanup(wait).await
            })),
            handle: ExecutionHandle { span_id: id },
            events,
        })
    }

    async fn source(
        &self,
        req: &AgentInvokeRequest,
    ) -> Result<Option<(PathBuf, Option<String>)>, AppError> {
        if let Some(span) = self.storage.get_span(&req.span_id).await? {
            let turn = self
                .storage
                .get_turn(&span.view.turn_id)
                .await?
                .ok_or_else(wire::protocol_error)?;
            let session = self
                .storage
                .get_session(&turn.session_id)
                .await?
                .ok_or_else(wire::protocol_error)?;
            let project = self
                .storage
                .get_project(&session.summary.project_id)
                .await?
                .ok_or_else(wire::protocol_error)?;
            let root = PathBuf::from(project.project.root_path);
            return Ok(root
                .join(".git")
                .exists()
                .then_some((root, Some(project.project.id))));
        }
        Ok(req
            .cwd
            .join(".git")
            .exists()
            .then(|| (req.cwd.clone(), None)))
    }

    async fn stream(
        &self,
        session: &mut Session,
        task: &mut CnpTask,
        mut stop: watch::Receiver<Option<AbortReason>>,
        tx: &EventSink,
        terminated: &mut bool,
        (seed, receipt_gate): (
            Option<&crate::sandbox::SeedGate>,
            Option<&tasks::RunReceiptGate>,
        ),
    ) -> Result<arr_types::execution::ExitInfo, AppError> {
        let mut cancel = None;
        loop {
            let frame = tokio::select! {
                reason = cancellation(&mut stop), if cancel.is_none() => {
                    send_cancel(session, &task.id, reason).await?;
                    cancel = Some(tokio::time::Instant::now() + CANCEL_LIMIT);
                    continue;
                }
                _ = async {
                    if let Some(deadline) = cancel {
                        tokio::time::sleep_until(deadline).await;
                    }
                }, if cancel.is_some() => return Err(unknown()),
                frame = session.wire.reader.required::<CnpIncoming>() => frame.map_err(|_| unknown())?,
                _ = tx.closed() => return Err(unknown()),
            };
            let notification = match frame {
                CnpIncoming::Response(response) => {
                    if let Err(error) = wire::response_result::<()>(0, response) {
                        if error.code != ErrorCode::RunNotActive {
                            return Err(error);
                        }
                    }
                    continue;
                }
                CnpIncoming::Notification(notification) => notification,
            };
            if notification.jsonrpc != JSON_RPC_VERSION
                || notification.method != session.method(JOB_EVENTS, RUN_EVENT)
            {
                return Err(wire::protocol_error());
            }
            let (event, receipt) =
                tasks::decode_job_event(session.protocol(), notification.params)?;
            if event.span_id != task.id {
                return Err(wire::protocol_error());
            }
            if let Some(error) = event.error {
                // Asnode sends these terminal reasons after reaping the tree.
                // A protocol/connection failure or an unknown result is not an exit.
                *terminated = !tree_unconfirmed(&error)
                    && matches!(
                        error.code,
                        ErrorCode::CancelledByUser
                            | ErrorCode::InterruptGuardTriggered
                            | ErrorCode::ProcessTimeout
                    );
                return Err(error);
            }
            if let Some(exit) = event.exit {
                *terminated = true;
                if let Some(gate) = receipt_gate {
                    self.check_run_receipt(gate, receipt.as_ref()).await?;
                }
                if exit.code == Some(0) && task.write {
                    // A managed checkout has its own executing card and harvest gate. Fetch
                    // the Git objects, then materialize verifies the original scope before
                    // projecting any files. The persisted job stays scoped and unmergeable.
                    let mut objects = task.clone();
                    if seed.is_none() && objects.scope.is_some() {
                        if task.project_id.is_some() || task.root.is_none() {
                            return Err(wire::protocol_error());
                        }
                        objects.scope = None;
                    }
                    let head = self
                        .harvest(session, &objects, seed)
                        .await
                        .map_err(|error| {
                            if error.code == ErrorCode::RemoteNodeOffline
                                && !tree_unconfirmed(&error)
                            {
                                unknown()
                            } else {
                                error
                            }
                        })?;
                    task.head = Some(head);
                }
                return Ok(exit);
            }
            if cancel.is_none() {
                if let Some(raw) = event.raw {
                    tokio::select! {
                        reason = cancellation(&mut stop) => {
                            send_cancel(session, &task.id, reason).await?;
                            cancel = Some(tokio::time::Instant::now() + CANCEL_LIMIT);
                        }
                        sent = tx.send(Ok(RunnerEvent::Parsed { raw, events: event.events })) => {
                            sent.map_err(|_| unknown())?;
                        }
                    }
                }
            }
        }
    }

    pub(super) async fn abort(
        &self,
        handle: &ExecutionHandle,
        reason: AbortReason,
    ) -> Result<(), AppError> {
        let done = {
            let active = self.active.lock().await;
            let run = active.get(&handle.span_id).ok_or_else(|| {
                AppError::new(ErrorCode::RunNotActive, "Remote job is not active")
            })?;
            run.stop.send_if_modified(|value| {
                if value.is_some() {
                    false
                } else {
                    *value = Some(reason);
                    true
                }
            });
            run.done.clone()
        };
        // Bound the stop caller's wait, not the invocation's final receipt.
        // A local harvest can still be reaping Git after the peer has exited.
        tokio::time::timeout(CANCEL_LIMIT, wait_cleanup(done))
            .await
            .map_err(|_| unconfirmed_tree(unknown()))?
    }
}

fn cleanup_receipt<T>(terminated: bool, result: &Result<T, AppError>) -> Result<(), AppError> {
    match result {
        Err(error) if !terminated || tree_unconfirmed(error) => {
            Err(unconfirmed_tree(error.clone()))
        }
        _ if !terminated => Err(unconfirmed_tree(unknown())),
        _ => Ok(()),
    }
}

/// Dispatch CREATE on an already negotiated session. This does not grant
/// admission or validate a sandbox receipt.
pub async fn start_run(
    session: &mut Session,
    start: RunStart,
    sandbox: Option<SandboxRequest>,
) -> Result<(), AppError> {
    let method = session.method(JOB_CREATE, RUN_START);
    let span_id = start.span_id.clone();
    let params = if session.protocol() == SANDBOX_PROTOCOL_VERSION {
        wire::value(RunStartV3::from_start(start, sandbox))?
    } else if sandbox.is_some() {
        return Err(version_unsupported());
    } else {
        wire::value(start)?
    };
    let outcome = session
        .call_outcome(method, params)
        .await
        .map_err(|_| unconfirmed_tree(unknown()))?;
    match outcome {
        CnpOutcome::Failure { error } => {
            let error = AppError::from(error);
            if matches!(
                error.code,
                ErrorCode::RemoteResultUnknown | ErrorCode::RemoteNodeOffline
            ) {
                Err(unconfirmed_tree(error))
            } else {
                Err(error)
            }
        }
        CnpOutcome::Success { result } => {
            let status: RunStatus = wire::parse(result).map_err(|_| unconfirmed_tree(unknown()))?;
            if status.span_id == span_id
                && status.state == RunState::Running
                && status.error.is_none()
            {
                Ok(())
            } else {
                Err(unconfirmed_tree(unknown()))
            }
        }
    }
}

async fn wait_cleanup(
    mut done: watch::Receiver<Option<Result<(), AppError>>>,
) -> Result<(), AppError> {
    let receipt = done
        .wait_for(Option::is_some)
        .await
        .map_err(|_| unconfirmed_tree(unknown()))?;
    receipt
        .as_ref()
        .cloned()
        .unwrap_or_else(|| Err(unconfirmed_tree(unknown())))
}

async fn send_cancel(session: &mut Session, id: &str, reason: AbortReason) -> Result<(), AppError> {
    tokio::time::timeout(
        CANCEL_LIMIT,
        session.wire.writer.request(
            0,
            session.method(JOB_CANCEL, RUN_CANCEL),
            RunCancel {
                span_id: id.into(),
                reason,
            },
        ),
    )
    .await
    .map_err(|_| unknown())?
    .map_err(|_| unknown())
}

async fn cancellation(stop: &mut watch::Receiver<Option<AbortReason>>) -> AbortReason {
    stop.wait_for(Option::is_some)
        .await
        .ok()
        .and_then(|reason| *reason)
        .unwrap_or(AbortReason::AppShutdown)
}

async fn direct_stream(
    exec: &ExecServices,
    spec: SpawnSpec,
    parser: ParserId,
    mut stop: watch::Receiver<Option<AbortReason>>,
    tx: &EventSink,
    terminated: &mut bool,
) -> Result<arr_types::execution::ExitInfo, AppError> {
    *terminated = true;
    let mut child = exec.process()?.spawn(spec).await?;
    *terminated = false;
    let mut lines = child.lines().ok_or_else(wire::offline)?;
    let mut parser = exec.drivers()?.parser(parser);
    let drain = async {
        while let Some(raw) = lines.recv().await {
            let raw = raw?;
            let events = parser.feed(&raw);
            tx.send(Ok(RunnerEvent::Parsed { raw, events }))
                .await
                .map_err(|_| wire::offline())?;
        }
        let raw = RawLine {
            stream: TranscriptStream::Meta,
            bytes: Vec::new(),
            received_at: now_utc_ms(),
        };
        tx.send(Ok(RunnerEvent::Parsed {
            raw,
            events: parser.finish(),
        }))
        .await
        .map_err(|_| wire::offline())
    };
    let result = tokio::select! {
        reason = cancellation(&mut stop) => Err(cancelled(reason)),
        result = drain => result,
    };
    if let Err(error) = result {
        drop(lines);
        child.kill_tree().await?;
        return Err(error);
    }
    let exit = child.wait().await?;
    // 255 (or a lost SSH client) does not confirm the remote command exited.
    *terminated = exit.code.is_some_and(|code| code != 255);
    Ok(exit)
}

async fn prepare_bundle(
    git: &Git<SupervisedGit>,
    root: &Path,
    dir: &Path,
    seed: Option<(&[String], &Path)>,
) -> Result<String, AppError> {
    tokio::fs::create_dir_all(dir)
        .await
        .map_err(io_error("Could not stage Git bundle"))?;
    let path = dir.join("input.bundle");
    let base = git.bundle(root, &path, None).await?;
    git.verify_tree(root, &base).await?;
    if let Some((scope, work)) = seed {
        let check =
            tempfile::tempdir_in(dir).map_err(io_error("Could not isolate seed verification"))?;
        git.checkout_bundle(check.path(), &path, &base).await?;
        git::check_scope(check.path(), scope)?;
        for path in scope {
            let base = git.file_at(check.path(), &base, path).await?;
            let staged = match tokio::fs::read(work.join(path)).await {
                Ok(bytes) => Some(bytes),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                Err(error) => return Err(io_error("Could not read sandbox seed")(error)),
            };
            if base != staged {
                return Err(git::conflict(
                    "Remote sandbox seed differs from the committed Git base",
                ));
            }
        }
    }
    Ok(base)
}

async fn bundle_manifest(path: &Path, id: &str, base: &str) -> Result<BundleManifest, AppError> {
    let mut file = tokio::fs::File::open(path)
        .await
        .map_err(io_error("Could not read Git bundle"))?;
    let bytes = file
        .metadata()
        .await
        .map_err(io_error("Could not read Git bundle"))?
        .len();
    if !(1..=MAX_BUNDLE_BYTES).contains(&bytes) {
        return Err(incomplete_bundle());
    }
    let mut manifest = BundleManifest {
        span_id: id.into(),
        base: base.into(),
        bytes,
        sha256: Vec::new(),
    };
    let mut chunk = vec![0; BUNDLE_V2_CHUNK_BYTES];
    while let Some(size) = manifest.chunk_size(manifest.sha256.len()) {
        file.read_exact(&mut chunk[..size])
            .await
            .map_err(io_error("Could not read Git bundle"))?;
        manifest.sha256.push(sha256(&chunk[..size]));
    }
    Ok(manifest)
}

async fn send_bundle(
    session: &mut Session,
    path: &Path,
    manifest: &BundleManifest,
) -> Result<(), AppError> {
    session
        .call::<_, ()>(
            BUNDLE_PUT,
            BundlePut {
                manifest: manifest.clone(),
                chunk: None,
            },
        )
        .await?;
    let ack: BundleAck = session.call(BUNDLE_ACK, manifest).await?;
    if ack.received.len() != manifest.sha256.len() || (ack.ready && ack.received.contains(&false)) {
        return Err(incomplete_bundle());
    }
    let mut file = tokio::fs::File::open(path)
        .await
        .map_err(io_error("Could not read Git bundle"))?;
    for (index, received) in ack.received.into_iter().enumerate() {
        if received {
            continue;
        }
        let mut bytes = vec![0; manifest.chunk_size(index).ok_or_else(incomplete_bundle)?];
        file.seek(std::io::SeekFrom::Start(
            index as u64 * BUNDLE_V2_CHUNK_BYTES as u64,
        ))
        .await
        .map_err(io_error("Could not seek Git bundle"))?;
        file.read_exact(&mut bytes)
            .await
            .map_err(io_error("Could not read Git bundle"))?;
        if sha256(&bytes) != manifest.sha256[index] {
            return Err(incomplete_bundle());
        }
        session
            .call::<_, ()>(
                BUNDLE_PUT,
                BundlePut {
                    manifest: manifest.clone(),
                    chunk: Some(BundlePart {
                        index: index as u32,
                        data: BASE64_STANDARD.encode(bytes),
                    }),
                },
            )
            .await?;
    }
    let progress: BundleProgress = session.call(BUNDLE_COMMIT, manifest).await?;
    if !progress.ready || progress.next_offset != manifest.bytes {
        return Err(incomplete_bundle());
    }
    Ok(())
}

fn incomplete_bundle() -> AppError {
    AppError::new(
        ErrorCode::ContextBundleIncomplete,
        "Workspace bundle is incomplete or changed",
    )
}

async fn sync_legacy(
    session: &mut Session,
    path: &Path,
    id: &str,
    base: &str,
) -> Result<(), AppError> {
    let mut file = tokio::fs::File::open(path)
        .await
        .map_err(io_error("Could not read Git bundle"))?;
    let len = file
        .metadata()
        .await
        .map_err(io_error("Could not read Git bundle"))?
        .len();
    let mut offset = 0;
    while offset < len {
        let count = (len - offset).min(BUNDLE_CHUNK_BYTES as u64) as usize;
        let mut data = vec![0; count];
        file.read_exact(&mut data)
            .await
            .map_err(io_error("Could not read Git bundle"))?;
        let end = offset + count as u64;
        let progress: BundleProgress = session
            .call(
                SYNC_BUNDLE,
                SyncBundle {
                    span_id: id.into(),
                    base: base.into(),
                    offset,
                    data: BASE64_STANDARD.encode(data),
                    done: end == len,
                },
            )
            .await?;
        if progress.next_offset != end || progress.ready != (end == len) {
            return Err(wire::protocol_error());
        }
        offset = end;
    }
    Ok(())
}

async fn read_prompt(path: &Path) -> Result<String, AppError> {
    const LIMIT: usize = 1024 * 1024;
    let mut bytes = Vec::new();
    let file = tokio::fs::File::open(path)
        .await
        .map_err(io_error("Could not read node prompt"))?;
    // Check length before decoding: the extra byte may split a UTF-8 character.
    file.take(LIMIT as u64 + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(io_error("Could not read node prompt"))?;
    if bytes.len() > LIMIT {
        return Err(AppError::new(
            ErrorCode::PromptTooLarge,
            "Remote prompt exceeds the 1 MiB limit",
        ));
    }
    if bytes.contains(&0) {
        return Err(wire::protocol_error());
    }
    String::from_utf8(bytes).map_err(|_| wire::protocol_error())
}

fn cancelled(reason: AbortReason) -> AppError {
    let code = match reason {
        AbortReason::InterruptGuard => ErrorCode::InterruptGuardTriggered,
        AbortReason::Timeout => ErrorCode::ProcessTimeout,
        _ => ErrorCode::CancelledByUser,
    };
    AppError::new(code, "Remote execution stopped")
}

fn unknown() -> AppError {
    AppError::new(
        ErrorCode::RemoteResultUnknown,
        "Remote result is unknown. Inspect the task before retrying.",
    )
}

pub(super) fn node_info_record(info: NodeInfo, endpoint: DeviceEndpoint) -> DeviceRecord {
    DeviceRecord {
        id: info.device_id,
        display_name: info.display_name,
        os: info.os,
        arch: info.arch,
        endpoint,
        pubkey: Some(info.pubkey),
        enabled: true,
        last_seen_at: Some(now_utc_ms()),
    }
}

pub(super) async fn grant(session: &mut Session) -> Result<(), AppError> {
    let _: ConsentDescription = session.call(CONSENT_DESCRIBE, ()).await?;
    let _: ConsentDescription = session
        .call(CONSENT_GRANT, ConsentGrant { confirmed: true })
        .await?;
    Ok(())
}

pub(super) async fn probe(
    session: &mut Session,
    device_id: &str,
) -> Result<Vec<DriverProbeResult>, AppError> {
    grant(session).await?;
    Ok(match capability_report(session, device_id).await? {
        CapabilityReport::Legacy(drivers) => drivers,
        CapabilityReport::Sandbox(report) => report.drivers,
    })
}

enum CapabilityReport {
    Legacy(Vec<DriverProbeResult>),
    Sandbox(CapsReportV3),
}

async fn capability_report(
    session: &mut Session,
    device_id: &str,
) -> Result<CapabilityReport, AppError> {
    if session.protocol() == SANDBOX_PROTOCOL_VERSION {
        let report: CapsReportV3 = session
            .call(CAPS_REPORT, DriverProbeRequest::default())
            .await?;
        if report.device_id != device_id {
            return Err(arr_cnp::crypto::auth_error());
        }
        Ok(CapabilityReport::Sandbox(report))
    } else if session.protocol() == PROTOCOL_VERSION {
        let report: CapsReport = session
            .call(CAPS_REPORT, DriverProbeRequest::default())
            .await?;
        crate::storage::repo::exe_caps::checked_report(device_id, report)
            .map(CapabilityReport::Legacy)
    } else {
        let drivers = session
            .call(DRIVER_PROBE, DriverProbeRequest::default())
            .await?;
        Ok(CapabilityReport::Legacy(drivers))
    }
}

pub(crate) fn device_routes(
    probes: impl IntoIterator<Item = DriverProbeResult>,
) -> (Vec<String>, Vec<String>) {
    let mut agents = Vec::new();
    let mut providers = std::collections::BTreeSet::new();
    let catalog = arr_types::catalog::builtin_drivers().unwrap_or_default();
    for probe in probes {
        if catalog.get(&probe.driver_id).is_some_and(|driver| {
            ["readonly-chat", "sandbox-write"]
                .iter()
                .any(|key| arr_types::catalog::node_profile_spec(driver, key).is_some())
        }) {
            agents.push(probe.driver_id);
            providers.extend(probe.providers);
        }
    }
    (agents, providers.into_iter().collect())
}

fn is_direct(device: &DeviceRecord) -> bool {
    matches!(
        device.endpoint,
        DeviceEndpoint::Ssh {
            mode: SshMode::Direct,
            ..
        }
    )
}
