use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use crate::runner::contract::{
    AbortReason, AgentEventStream, AgentInvokeRequest, EventSink, ExecutionHandle,
};
use arr_cnp::rpc::{
    advertised_protocol, method, version_unsupported, CnpIncoming, CnpOutcome, CnpRequest,
    InvocationEvent, InvokeAbort, PluginManifest, TransportParams, JSON_RPC_VERSION,
    MAX_FRAME_BYTES,
};
use arr_types::{
    redact::Redactor,
    types::{NodeStatus, TransportCapabilities},
};
use async_trait::async_trait;
use ring::digest::Digest;
use serde::{de::DeserializeOwned, Serialize};
use serde_json::Value;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    sync::{mpsc, oneshot, Mutex as AsyncMutex},
    time::timeout,
};

use super::{discovery::executable_sha256, RemoteJobTransport, Transport};
use crate::{
    error::{AppError, ErrorCode},
    paths::AppPaths,
};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(45);

pub struct PluginTransport {
    exec: arr_kernel_api::exec::ExecServices,
    id: String,
    name: String,
    capabilities: TransportCapabilities,
    protocol: Option<&'static str>,
    binary: PathBuf,
    verified_digest: Option<Digest>,
    args: Vec<String>,
    db_path: PathBuf,
    aliases_path: PathBuf,
    session: AsyncMutex<Option<Arc<Session>>>,
    health: Mutex<Health>,
}

#[derive(Default)]
struct Health {
    nodes: Vec<NodeStatus>,
    failure: Option<String>,
}

impl PluginTransport {
    pub fn with_exec(mut self, exec: arr_kernel_api::exec::ExecServices) -> Self {
        self.exec = exec;
        self
    }

    pub fn new(id: String, manifest: &PluginManifest, binary: PathBuf, paths: &AppPaths) -> Self {
        Self {
            id,
            name: manifest.name.clone(),
            capabilities: manifest.capabilities.clone(),
            protocol: advertised_protocol(&manifest.protocol_version, &manifest.protocols),
            args: manifest.args.clone(),
            binary,
            exec: Default::default(),
            verified_digest: None,
            db_path: paths.db_path.clone(),
            aliases_path: paths.aliases_path.clone(),
            session: AsyncMutex::new(None),
            health: Mutex::default(),
        }
    }

    pub(super) fn with_verified_digest(mut self, digest: Option<Digest>) -> Self {
        self.verified_digest = digest;
        self
    }

    pub(super) fn health_failure(&self) -> Option<String> {
        self.health
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .failure
            .clone()
    }

    async fn session(&self) -> Result<Arc<Session>, AppError> {
        self.protocol.ok_or_else(version_unsupported)?;
        let mut slot = self.session.lock().await;
        if let Some(session) = slot
            .as_ref()
            .filter(|session| !session.dead.load(Ordering::Acquire))
        {
            return Ok(session.clone());
        }
        if let Some(expected) = self.verified_digest {
            let path = self.binary.clone();
            let actual = tokio::task::spawn_blocking(move || executable_sha256(&path))
                .await
                .ok()
                .and_then(Result::ok)
                .ok_or_else(|| unavailable("Could not recheck the plugin executable"))?;
            if actual.as_ref() != expected.as_ref() {
                return Err(unavailable("Plugin executable changed after verification"));
            }
        }
        let strip = arr_types::environment::EnvStrip::default().effective();
        let pipes = self
            .exec
            .process()?
            .open_pipes(arr_kernel_api::exec::PipeSpec {
                program: self.binary.clone(),
                args: self.args.clone(),
                cwd: self.binary.parent().map(ToOwned::to_owned),
                set_env: vec![
                    (
                        "ARRANGEMENT_DB_PATH".into(),
                        self.db_path.clone().into_os_string(),
                    ),
                    (
                        "ARRANGEMENT_ALIASES_PATH".into(),
                        self.aliases_path.clone().into_os_string(),
                    ),
                ],
                remove_env: std::env::vars_os()
                    .map(|(key, _)| key)
                    .filter(|key| key.to_str().is_some_and(|name| strip.matches(name)))
                    .collect(),
            })
            .map_err(|_| unavailable("Could not start plugin process"))?;
        let mut stdin = pipes.stdin;
        let stdout = pipes.stdout;
        let (outbound, mut frames) = mpsc::channel::<Vec<u8>>(64);
        tokio::spawn(async move {
            while let Some(frame) = frames.recv().await {
                if stdin.write_all(&frame).await.is_err() || stdin.flush().await.is_err() {
                    break;
                }
            }
        });
        let session = Arc::new(Session {
            outbound,
            pending: Default::default(),
            id: AtomicU64::new(1),
            dead: Default::default(),
        });
        let target = Arc::downgrade(&session);
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            let failure = loop {
                let mut frame = Vec::new();
                let count = match (&mut reader)
                    .take((MAX_FRAME_BYTES + 1) as u64)
                    .read_until(b'\n', &mut frame)
                    .await
                {
                    Ok(count) => count,
                    Err(_) => break unavailable("Could not read from plugin"),
                };
                if count == 0 {
                    break unavailable("Plugin closed its response stream");
                }
                if count > MAX_FRAME_BYTES || !frame.ends_with(b"\n") {
                    break unavailable("Plugin response exceeded the CNP frame limit");
                }
                let Some(session) = target.upgrade() else {
                    break unavailable("Plugin session closed");
                };
                if let Err(error) = session.dispatch(&frame) {
                    break error;
                }
            };
            if let Some(session) = target.upgrade() {
                session.dead.store(true, Ordering::Release);
                let pending = std::mem::take(&mut *session.pending());
                for entry in pending.into_values() {
                    let _ = entry.response.send(Err(failure.clone()));
                }
            }
        });
        *slot = Some(session.clone());
        Ok(session)
    }

    async fn request<T: Serialize>(
        &self,
        method: &str,
        request: T,
        events: Option<EventSink>,
    ) -> Result<PendingCall, AppError> {
        let params = serde_json::to_value(TransportParams {
            transport_id: self.id.clone(),
            request,
        })
        .map_err(|_| unavailable("Could not encode plugin request"))?;
        let session = self.session().await?;
        let id = session.id.fetch_add(1, Ordering::Relaxed);
        let req = CnpRequest {
            jsonrpc: JSON_RPC_VERSION.into(),
            id,
            method: method.into(),
            params,
        };
        let mut frame =
            serde_json::to_vec(&req).map_err(|_| unavailable("Could not encode plugin request"))?;
        frame.push(b'\n');
        if frame.len() > MAX_FRAME_BYTES {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "Plugin request exceeds the CNP frame limit",
            ));
        }
        let (response, receiver) = oneshot::channel();
        let pending = PendingCall {
            session,
            id,
            receiver,
        };
        pending
            .session
            .pending()
            .insert(id, Pending { response, events });
        pending
            .session
            .outbound
            .send(frame)
            .await
            .map_err(|_| unavailable("Could not send plugin request"))?;
        Ok(pending)
    }

    async fn call<T: Serialize, R: DeserializeOwned>(
        &self,
        method: &str,
        request: T,
    ) -> Result<R, AppError> {
        let raw = timeout(REQUEST_TIMEOUT, async {
            self.request(method, request, None).await?.response().await
        })
        .await
        .map_err(|_| timed_out())??;
        serde_json::from_value(raw).map_err(|_| unavailable("Plugin returned an invalid result"))
    }

    pub(super) async fn remote_call<T: Serialize, R: DeserializeOwned>(
        &self,
        method: &str,
        request: T,
    ) -> Result<R, AppError> {
        let advertised = method::advertised_job_method(method, &self.capabilities.remote_jobs)
            .ok_or_else(|| AppError::not_implemented(method))?;
        self.call(advertised, request).await
    }
}

#[async_trait]
impl Transport for PluginTransport {
    fn id(&self) -> &str {
        &self.id
    }
    fn display_name(&self) -> &str {
        &self.name
    }
    fn capabilities(&self) -> TransportCapabilities {
        self.capabilities.clone()
    }

    fn remote_ext(&self) -> Option<&dyn RemoteJobTransport> {
        (!self.capabilities.remote_jobs.is_empty()).then_some(self)
    }

    fn cached_health(&self) -> Vec<NodeStatus> {
        self.health
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .nodes
            .clone()
    }

    async fn health_check(&self) -> Result<Vec<NodeStatus>, AppError> {
        let mut result: Result<Vec<NodeStatus>, _> = self.call(method::HEALTH, ()).await;
        let mut cached = self
            .health
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match &mut result {
            Ok(nodes) => {
                for node in &mut *nodes {
                    if let Some(detail) = &mut node.detail {
                        *detail = Redactor::diagnostics().text(detail);
                    }
                }
                cached.nodes.clone_from(nodes);
                cached.failure = None;
            }
            Err(error) => {
                cached.nodes.clear();
                let detail = Redactor::diagnostics().text(&error.message);
                cached.failure = Some(format!("Plugin health check failed. {detail}"));
            }
        }
        result
    }

    async fn invoke(&self, req: AgentInvokeRequest) -> Result<AgentEventStream, AppError> {
        if !self.capabilities.invoke {
            return Err(AppError::not_implemented(method::INVOKE));
        }
        let handle = ExecutionHandle {
            span_id: req.span_id.clone(),
        };
        let limit = req.resolved.timeout.saturating_add(REQUEST_TIMEOUT);
        let (tx, events) = mpsc::channel(1024);
        let pending = timeout(
            REQUEST_TIMEOUT,
            self.request(method::INVOKE, req, Some(tx.clone())),
        )
        .await
        .map_err(|_| timed_out())??;
        tokio::spawn(async move {
            let result = timeout(limit, pending.response())
                .await
                .map_err(|_| timed_out())
                .and_then(|value| value);
            if let Err(error) = result {
                let _ = tx.send(Err(error)).await;
            }
        });
        Ok(AgentEventStream {
            handle,
            events,
            cleanup: None,
        })
    }

    async fn abort(&self, handle: &ExecutionHandle, reason: AbortReason) -> Result<(), AppError> {
        if !self.capabilities.abort {
            return Err(AppError::not_implemented(method::ABORT));
        }
        self.call(
            method::ABORT,
            InvokeAbort {
                span_id: handle.span_id.clone(),
                reason,
            },
        )
        .await
    }
}

struct Pending {
    response: oneshot::Sender<Result<Value, AppError>>,
    events: Option<EventSink>,
}

struct Session {
    outbound: mpsc::Sender<Vec<u8>>,
    pending: Mutex<HashMap<u64, Pending>>,
    id: AtomicU64,
    dead: std::sync::atomic::AtomicBool,
}

impl Session {
    fn pending(&self) -> std::sync::MutexGuard<'_, HashMap<u64, Pending>> {
        self.pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn dispatch(&self, bytes: &[u8]) -> Result<(), AppError> {
        let invalid = || unavailable("Plugin sent an invalid CNP message");
        match serde_json::from_slice(bytes).map_err(|_| invalid())? {
            CnpIncoming::Notification(notice) if notice.jsonrpc == JSON_RPC_VERSION => {
                if notice.method != method::EVENT {
                    return Ok(());
                }
                let event: InvocationEvent =
                    serde_json::from_value(notice.params).map_err(|_| invalid())?;
                let mut pending = self.pending();
                if let Some(sink) = pending
                    .get(&event.request_id)
                    .and_then(|entry| entry.events.as_ref())
                {
                    if let Err(mpsc::error::TrySendError::Full(_)) = sink.try_send(Ok(event.event))
                    {
                        if let Some(entry) = pending.remove(&event.request_id) {
                            let _ = entry
                                .response
                                .send(Err(unavailable("Plugin event consumer fell behind")));
                        }
                    }
                }
            }
            CnpIncoming::Response(response) if response.jsonrpc == JSON_RPC_VERSION => {
                if let Some(entry) = self.pending().remove(&response.id) {
                    let result = match response.outcome {
                        CnpOutcome::Success { result } => Ok(result),
                        CnpOutcome::Failure { error } => Err(error.into()),
                    };
                    let _ = entry.response.send(result);
                }
            }
            _ => return Err(invalid()),
        }
        Ok(())
    }
}

struct PendingCall {
    session: Arc<Session>,
    id: u64,
    receiver: oneshot::Receiver<Result<Value, AppError>>,
}

impl PendingCall {
    async fn response(mut self) -> Result<Value, AppError> {
        (&mut self.receiver)
            .await
            .map_err(|_| unavailable("Plugin response was lost"))?
    }
}

impl Drop for PendingCall {
    fn drop(&mut self) {
        self.session.pending().remove(&self.id);
    }
}

fn unavailable(message: &str) -> AppError {
    AppError::new(ErrorCode::RemoteUnavailable, message)
}

fn timed_out() -> AppError {
    AppError::new(ErrorCode::ProcessTimeout, "Plugin request timed out")
}
