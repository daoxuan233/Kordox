mod cnp;
mod discovery;
mod lan;
mod plugin;
mod ssh;

use std::{collections::BTreeMap, sync::Arc};

use arr_cnp::{rpc::method, types::*};
use arr_drivers::runner::contract::{
    AbortReason, AgentEventStream, AgentInvokeRequest, ExecutionHandle,
};
use async_trait::async_trait;

use crate::error::{AppError, ErrorCode};

pub use crate::runner::local_cli::LocalTransport;
pub(crate) use cnp::device_routes;
pub use discovery::SidecarManager;
pub use lan::LanNodeTransport;
pub use plugin::PluginTransport;
pub use ssh::SshTransport;

#[async_trait]
pub trait Transport: Send + Sync {
    fn id(&self) -> &str;
    fn display_name(&self) -> &str {
        self.id()
    }
    fn capabilities(&self) -> TransportCapabilities {
        TransportCapabilities {
            invoke: true,
            abort: true,
            remote_tasks: Vec::new(),
        }
    }
    fn remote_ext(&self) -> Option<&dyn RemoteTaskTransport> {
        None
    }
    fn cached_health(&self) -> Vec<NodeStatus> {
        Vec::new()
    }
    async fn health_check(&self) -> Result<Vec<NodeStatus>, AppError>;
    async fn invoke(&self, req: AgentInvokeRequest) -> Result<AgentEventStream, AppError>;
    async fn abort(&self, handle: &ExecutionHandle, reason: AbortReason) -> Result<(), AppError>;
}

macro_rules! remote_operations {
    ($($name:ident($input:ty) -> $output:ty => $method:ident),+ $(,)?) => {
        #[async_trait]
        pub trait RemoteTaskTransport: Send + Sync {
            $(async fn $name(&self, _request: $input) -> Result<$output, AppError> {
                Err(AppError::not_implemented(method::$method))
            })+
        }

        #[async_trait]
        impl RemoteTaskTransport for PluginTransport {
            $(async fn $name(&self, request: $input) -> Result<$output, AppError> {
                self.remote_call(method::$method, request).await
            })+
        }
    };
}

remote_operations! {
    inspect(RemoteTaskReq) -> RemoteTaskInspect => INSPECT,
    diff(RemoteTaskReq) -> RemoteTaskDiff => DIFF,
    review(RemoteTaskReviewReq) -> RemoteTaskSummary => REVIEW,
    merge(RemoteTaskMergeReq) -> RemoteTaskSummary => MERGE,
    discard(RemoteTaskDiscardReq) -> RemoteTaskDiscardReport => DISCARD,
    cancel(RemoteTaskCancelReq) -> () => CANCEL,
    iso_gc(RemoteIsoGcReq) -> RemoteIsoGcReport => ISO_GC,
    route_preview(RemoteRoutePreviewReq) -> RemoteRoutePreview => ROUTE_PREVIEW,
    legacy_sync_pause(RemoteLegacySyncPauseReq) -> () => LEGACY_SYNC_PAUSE,
}

#[derive(Clone, Default)]
pub struct TransportRegistry {
    transports: BTreeMap<String, Arc<dyn Transport>>,
}

impl TransportRegistry {
    pub fn with_local(local: Arc<dyn Transport>) -> Self {
        Self {
            transports: BTreeMap::from([(local.id().to_owned(), local)]),
        }
    }

    pub fn with_devices(
        mut self,
        storage: crate::storage::Storage,
        data: &std::path::Path,
    ) -> Result<(Self, Arc<SshTransport>, Arc<LanNodeTransport>), AppError> {
        let ssh = Arc::new(SshTransport::new(storage.clone(), data));
        let lan = Arc::new(LanNodeTransport::new(storage, data));
        self.register(ssh.clone())?;
        self.register(lan.clone())?;
        Ok((self, ssh, lan))
    }

    pub fn register(&mut self, transport: Arc<dyn Transport>) -> Result<(), AppError> {
        let id = transport.id().to_owned();
        if !valid_id(&id) || self.contains(&id) {
            return Err(AppError::new(
                ErrorCode::ConfigInvalid,
                format!("Invalid or duplicate transport ID {id}"),
            ));
        }
        self.transports.insert(id, transport);
        Ok(())
    }

    pub fn contains(&self, id: &str) -> bool {
        self.transports.contains_key(id)
    }

    pub fn ids(&self) -> impl Iterator<Item = &str> {
        self.transports.keys().map(String::as_str)
    }

    pub fn get(&self, id: impl AsRef<str>) -> Result<&dyn Transport, AppError> {
        self.transports
            .get(id.as_ref())
            .map(Arc::as_ref)
            .ok_or_else(|| {
                AppError::new(
                    ErrorCode::BridgeUnavailable,
                    format!("Transport {} is not installed", id.as_ref()),
                )
            })
    }

    pub async fn probe_health(
        &self,
        storage: &crate::storage::Storage,
        id: &str,
    ) -> Result<Vec<NodeStatus>, AppError> {
        use crate::{clock::now_utc_ms, storage::repo::cli_probes::CliProbe};

        let started = now_utc_ms();
        let result = self.get(id)?.health_check().await;
        let previous = storage.latest_cli_probe(id, Some(false)).await?;
        if previous
            .is_none_or(|row| row.probe.probed_at < started || row.probe.ok != result.is_ok())
        {
            let detail = match &result {
                Ok(nodes) => serde_json::json!({ "nodes": nodes }),
                Err(error) => serde_json::json!({
                    "summary": arr_cnp::redact::Redactor::diagnostics().text(&error.message)
                }),
            };
            storage
                .record_cli_probe(CliProbe {
                    executable: id.into(),
                    resolved_path: None,
                    program_kind: None,
                    version: None,
                    ok: result.is_ok(),
                    live: false,
                    error_code: result.as_ref().err().map(|error| error.code),
                    detail: Some(detail),
                    probed_at: now_utc_ms(),
                })
                .await?;
        }
        result
    }

    pub async fn node_status(
        &self,
        storage: &crate::storage::Storage,
        config: &crate::aliases::model::AliasConfig,
    ) -> Result<Vec<NodeStatus>, AppError> {
        let mut nodes = self.get("local")?.health_check().await?;
        for (id, node) in config
            .nodes
            .iter()
            .filter(|(_, node)| node.runner != "local")
        {
            nodes.push(NodeStatus {
                id: id.clone(),
                display: node.display.clone(),
                runner: node.runner.as_str().into(),
                enabled: node.enabled,
                online: (!self.contains(&node.runner)).then_some(false),
                agents: node.agents.clone(),
                providers: node.providers.clone(),
                running_spans: 0,
                max_concurrent: None,
                last_probe_at: None,
                detail: (!self.contains(&node.runner)).then(|| "Transport is not installed".into()),
            });
        }
        let devices = crate::devices::list(storage).await?;
        for device in devices
            .iter()
            .filter(|device| matches!(device.transport_kind.as_str(), "lan" | "ssh"))
        {
            nodes.retain(|node| node.id != device.id);
            let (agents, providers) = device_routes(device.executors.clone());
            nodes.push(NodeStatus {
                id: device.id.clone(),
                display: device.display_name.clone(),
                runner: device.transport_kind.as_str().into(),
                enabled: device.enabled,
                online: device
                    .last_seen_at
                    .map(|seen| crate::clock::now_utc_ms().saturating_sub(seen) < 60_000),
                agents,
                providers,
                running_spans: 0,
                max_concurrent: Some(4),
                last_probe_at: device.executors.iter().map(|row| row.last_probed_at).max(),
                detail: None,
            });
        }
        for (id, transport) in &self.transports {
            if id == "local" {
                continue;
            }
            let mut cached = transport.cached_health();
            if matches!(id.as_str(), "lan" | "ssh") {
                cached.retain(|row| {
                    devices
                        .iter()
                        .any(|device| device.id == row.id && device.enabled == row.enabled)
                });
            }
            if !cached.is_empty() {
                nodes.retain(|node| !cached.iter().any(|cached| cached.id == node.id));
                nodes.extend(cached);
            } else if let Some(probe) = storage.latest_cli_probe(id, Some(false)).await? {
                let observation = probe
                    .probe
                    .detail
                    .as_ref()
                    .and_then(|detail| detail["nodes"].as_array());
                for node in nodes.iter_mut().filter(|node| node.runner.as_str() == id) {
                    node.last_probe_at = Some(probe.probe.probed_at);
                    node.online = observation
                        .and_then(|rows| rows.iter().find(|row| row["id"] == node.id))
                        .and_then(|row| row["online"].as_bool())
                        .or(Some(false));
                }
            }
        }
        Ok(nodes)
    }

    pub fn remote_ext(&self, id: &str) -> Result<&dyn RemoteTaskTransport, AppError> {
        self.get(id)?
            .remote_ext()
            .ok_or_else(|| AppError::not_implemented("Remote tasks for this transport"))
    }
}

fn valid_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}
