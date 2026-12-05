use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, RwLock},
    time::Duration,
};

use arr_cnp::{
    crypto::Identity,
    error::{AppError, ErrorCode},
    execution::{AbortReason, AgentEvent, ExecutionHandle, RawLine, RunProfile, RunnerEvent},
    node::*,
    rpc::{CnpNotification, JSON_RPC_VERSION},
    types::{NodeStatus, TranscriptStream},
};
use arr_drivers::runner::{
    contract::{AgentEventStream, AgentInvokeRequest, EventSink, ParserId},
    supervisor::{ProcessSupervisor, SpawnSpec},
};
use asnode::{
    git,
    wire::{self, Session},
};
use base64::{prelude::BASE64_STANDARD, Engine};
use tokio::{
    io::AsyncReadExt,
    sync::{mpsc, watch, Mutex},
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

mod tasks;

const CANCEL_LIMIT: Duration = Duration::from_secs(15);

#[derive(Clone)]
pub(super) enum Channel {
    Lan,
    Ssh(PathBuf),
}

#[derive(Clone)]
pub(super) struct CnpTransport {
    pub(super) storage: Storage,
    pub(super) channel: Channel,
    root: PathBuf,
    active: Arc<Mutex<HashMap<String, Active>>>,
    cached: Arc<RwLock<Vec<NodeStatus>>>,
    decisions: Arc<Mutex<()>>,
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
            root: data.join("cnp"),
            active: Arc::default(),
            cached: Arc::default(),
            decisions: Arc::default(),
        }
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
        asnode::load_identity(&self.root.join("controller.pkcs8"))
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
        match &device.endpoint {
            DeviceEndpoint::Lan { .. } => lan::session(device, &self.controller_identity()?).await,
            DeviceEndpoint::Ssh {
                mode: SshMode::Asnode,
                ..
            } => {
                let mut session = ssh::session(self.ssh_program()?, &device.endpoint).await?;
                ssh::checked_info(&mut session, device.pubkey.as_deref()).await?;
                Ok(session)
            }
            _ => Err(AppError::new(
                ErrorCode::ExecutionModeForbidden,
                "Device has no CNP session",
            )),
        }
    }

    pub(super) fn cached_health(&self) -> Vec<NodeStatus> {
        self.cached
            .read()
            .map_or_else(|_| Vec::new(), |rows| rows.clone())
    }

    pub(super) async fn health_check(&self) -> Result<Vec<NodeStatus>, AppError> {
        let mut checks = tokio::task::JoinSet::new();
        for device in self
            .storage
            .list_devices()
            .await?
            .into_iter()
            .filter(|device| device.endpoint.kind() == self.id())
        {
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
        let online = if !device.enabled {
            false
        } else if is_direct(&device) {
            !ssh::direct_probe(self.ssh_program()?, &device.endpoint)
                .await
                .unwrap_or_default()
                .is_empty()
        } else {
            match self.session(&device).await {
                Ok(mut session) => ssh::check(&mut session).await.is_ok(),
                Err(_) => false,
            }
        };
        if online {
            self.storage.touch_device(&device.id).await?;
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
        let id = asnode::span_id(&req.span_id)?;
        let prompt = read_prompt(&req.prompt_file).await?;
        let direct = is_direct(&device);
        let seed = crate::runner::REMOTE_SEED
            .try_with(Clone::clone)
            .ok()
            .flatten();
        let seeded_workspace = seed.as_ref().map(|_| req.cwd.clone());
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
            scope: seed.as_ref().map(|seed| seed.write_scope.clone()),
        };
        let source = if direct {
            None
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
        self.storage.reserve_cnp_task(task.clone()).await?;
        let start = async {
            if let Some(session) = session.as_mut() {
                let workspace_ref = if let Some(root) = &task.root {
                    let source = seed
                        .as_ref()
                        .map_or(root.as_path(), |seed| seed.project_root.as_path());
                    let dir = self.task_dir(&id)?;
                    task.base = Some(
                        sync(
                            session,
                            source,
                            &id,
                            &dir,
                            task.scope.as_deref().zip(seeded_workspace.as_deref()),
                        )
                        .await?,
                    );
                    self.storage.update_cnp_task(&task, "dispatching").await?;
                    Some(id.clone())
                } else {
                    None
                };
                let accepted = session
                    .call::<_, RunStatus>(
                        RUN_START,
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
                    )
                    .await
                    .map_err(|error| {
                        if error.code == ErrorCode::RemoteNodeOffline {
                            unknown()
                        } else {
                            error
                        }
                    })?;
                if accepted.span_id != id || accepted.state != RunState::Running {
                    return Err(unknown());
                }
            }
            Ok::<_, AppError>(())
        }
        .await;
        if let Err(error) = start {
            task.state = if error.code == ErrorCode::BridgeResultUnknown {
                "result_unknown"
            } else {
                "failed"
            }
            .into();
            task.error = Some(error.clone());
            self.storage.update_cnp_task(&task, "dispatching").await?;
            return Err(error);
        }
        task.state = "running".into();
        self.storage.update_cnp_task(&task, "dispatching").await?;
        let (stop, token) = watch::channel(None);
        let (done, wait) = watch::channel(None);
        let (tx, events) = mpsc::channel(128);
        self.active.lock().await.insert(
            id.clone(),
            Active {
                node_id: device.id.clone(),
                stop,
                done: wait,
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
                events: vec![AgentEvent::RemoteTask {
                    task_id: task_id.clone(),
                    state: Some("running".into()),
                }],
            };
            let _ = tx.send(Ok(marker)).await;
            let mut result = if let Some(mut session) = session {
                transport
                    .stream(&mut session, &mut task, write, token, &tx)
                    .await
            } else if let Some((spec, parser)) = direct_spec {
                direct_stream(spec, parser, token, &tx).await
            } else {
                Err(wire::protocol_error())
            };
            if let (Ok(exit), Some(work)) = (&result, seeded_workspace.as_deref()) {
                if exit.code == Some(0) {
                    if let Err(error) = transport.materialize(&task, work).await {
                        result = Err(error);
                    }
                }
            }
            task.state = match &result {
                Ok(exit) if exit.code == Some(0) => "succeeded",
                Err(error)
                    if matches!(
                        error.code,
                        ErrorCode::CancelledByUser | ErrorCode::InterruptGuardTriggered
                    ) =>
                {
                    "cancelled"
                }
                Err(error) if error.code == ErrorCode::BridgeResultUnknown => "result_unknown",
                _ => "failed",
            }
            .into();
            task.error = result.as_ref().err().cloned();
            let saved = transport.storage.update_cnp_task(&task, "running").await;
            let clean = result.as_ref().err().filter(|error| {
                matches!(
                    error.code,
                    ErrorCode::BridgeResultUnknown | ErrorCode::ProcessSpawnFailed
                )
            });
            done.send_replace(Some(clean.map_or(Ok(()), |err| Err(err.clone()))));
            transport.active.lock().await.remove(&task_id);
            let _ = tx.send(saved.and(result).map(RunnerEvent::Exited)).await;
        });
        Ok(AgentEventStream {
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
        write: bool,
        mut stop: watch::Receiver<Option<AbortReason>>,
        tx: &EventSink,
    ) -> Result<arr_cnp::execution::ExitInfo, AppError> {
        let mut cancel = None;
        loop {
            let frame = tokio::select! {
                reason = cancellation(&mut stop), if cancel.is_none() => {
                    send_cancel(session, &task.id, reason).await?;
                    cancel = Some(reason);
                    continue;
                }
                frame = session.wire.reader.required::<serde_json::Value>() => frame.map_err(|_| unknown())?,
                _ = tx.closed() => return Err(unknown()),
            };
            if frame.get("id").is_some() {
                let response = wire::parse(frame)?;
                if let Err(error) = wire::response_result::<()>(0, response) {
                    if error.code != ErrorCode::RunNotActive {
                        return Err(error);
                    }
                }
                continue;
            }
            let notification: CnpNotification = wire::parse(frame)?;
            if notification.jsonrpc != JSON_RPC_VERSION || notification.method != RUN_EVENT {
                return Err(wire::protocol_error());
            }
            let event: RunEvent = wire::parse(notification.params)?;
            if event.span_id != task.id {
                return Err(wire::protocol_error());
            }
            if let Some(error) = event.error {
                return Err(error);
            }
            if let Some(exit) = event.exit {
                if exit.code == Some(0) && write {
                    let head = self.harvest(session, task).await.map_err(|error| {
                        if error.code == ErrorCode::RemoteNodeOffline {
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
                            cancel = Some(reason);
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
        let mut done = {
            let active = self.active.lock().await;
            let run = active.get(&handle.span_id).ok_or_else(|| {
                AppError::new(ErrorCode::RunNotActive, "Remote task is not active")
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
        tokio::time::timeout(CANCEL_LIMIT, async {
            let result = done
                .wait_for(Option::is_some)
                .await
                .map_err(|_| unknown())?;
            result.as_ref().cloned().ok_or_else(unknown)?
        })
        .await
        .map_err(|_| unknown())?
    }
}

async fn send_cancel(session: &mut Session, id: &str, reason: AbortReason) -> Result<(), AppError> {
    tokio::time::timeout(
        CANCEL_LIMIT,
        session.wire.writer.request(
            0,
            RUN_CANCEL,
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
    spec: SpawnSpec,
    parser: ParserId,
    mut stop: watch::Receiver<Option<AbortReason>>,
    tx: &EventSink,
) -> Result<arr_cnp::execution::ExitInfo, AppError> {
    let mut child = ProcessSupervisor::new()?.spawn(spec).await?;
    let mut lines = child.lines().ok_or_else(wire::offline)?;
    let mut parser = parser.create();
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
    child.wait().await
}

async fn sync(
    session: &mut Session,
    root: &Path,
    id: &str,
    dir: &Path,
    seed: Option<(&[String], &Path)>,
) -> Result<String, AppError> {
    tokio::fs::create_dir_all(dir)
        .await
        .map_err(asnode::io_error("Could not stage Git bundle"))?;
    let path = dir.join("input.bundle");
    let base = git::bundle(root, &path, None).await?;
    git::verify_tree(root, &base).await?;
    if let Some((scope, work)) = seed {
        let check = tempfile::tempdir_in(dir)
            .map_err(asnode::io_error("Could not isolate seed verification"))?;
        git::checkout_bundle(check.path(), &path, &base).await?;
        git::check_scope(check.path(), scope)?;
        for path in scope {
            let base = git::file_at(check.path(), &base, path).await?;
            let staged = match tokio::fs::read(work.join(path)).await {
                Ok(bytes) => Some(bytes),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                Err(error) => return Err(asnode::io_error("Could not read sandbox seed")(error)),
            };
            if base != staged {
                return Err(git::conflict(
                    "Remote sandbox seed differs from the committed Git base",
                ));
            }
        }
    }
    let mut file = tokio::fs::File::open(path)
        .await
        .map_err(asnode::io_error("Could not read Git bundle"))?;
    let len = file
        .metadata()
        .await
        .map_err(asnode::io_error("Could not read Git bundle"))?
        .len();
    let mut offset = 0;
    while offset < len {
        let count = (len - offset).min(BUNDLE_CHUNK_BYTES as u64) as usize;
        let mut data = vec![0; count];
        file.read_exact(&mut data)
            .await
            .map_err(asnode::io_error("Could not read Git bundle"))?;
        let end = offset + count as u64;
        let progress: BundleProgress = session
            .call(
                SYNC_BUNDLE,
                SyncBundle {
                    span_id: id.into(),
                    base: base.clone(),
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
    Ok(base)
}

async fn read_prompt(path: &Path) -> Result<String, AppError> {
    let mut bytes = String::new();
    let file = tokio::fs::File::open(path)
        .await
        .map_err(asnode::io_error("Could not read node prompt"))?;
    file.take(1024 * 1024 + 1)
        .read_to_string(&mut bytes)
        .await
        .map_err(asnode::io_error("Could not read node prompt"))?;
    if bytes.len() > 1024 * 1024 || bytes.contains('\0') {
        return Err(wire::protocol_error());
    }
    Ok(bytes)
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
        ErrorCode::BridgeResultUnknown,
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

pub(super) async fn probe(session: &mut Session) -> Result<Vec<DriverProbeResult>, AppError> {
    grant(session).await?;
    session
        .call(DRIVER_PROBE, DriverProbeRequest::default())
        .await
}

pub(crate) fn device_routes(
    probes: impl IntoIterator<Item = DriverProbeResult>,
) -> (Vec<String>, Vec<String>) {
    let mut agents = Vec::new();
    let mut providers = std::collections::BTreeSet::new();
    for probe in probes {
        if matches!(probe.driver_id.as_str(), "codex" | "claude") {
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
