pub mod cnp;
pub(crate) use cnp::SupervisedGit;
mod discovery;
mod lan;
mod plugin;
mod ssh;

// The server half is only for simulated nodes and protocol parity tests.
// Format upstream: reflowing the extracted Git module and longer TLS paths
// would add/remove tokens (trailing commas and closure braces).
#[doc(hidden)]
#[expect(clippy::module_inception, reason = "mirror the node's wire::Wire API")]
#[rustfmt::skip]
pub mod wire;

use std::{collections::BTreeMap, sync::Arc};

use crate::runner::contract::{AbortReason, AgentEventStream, AgentInvokeRequest, ExecutionHandle};
use arr_cnp::{
    node::{LiveProbeRequest, LiveProbeResult},
    rpc::method,
};
use arr_kernel_api::sandbox::SandboxCaps;
use arr_types::types::*;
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
            remote_jobs: Vec::new(),
        }
    }
    fn remote_ext(&self) -> Option<&dyn RemoteJobTransport> {
        None
    }
    fn cached_health(&self) -> Vec<NodeStatus> {
        Vec::new()
    }
    /// Latest in-memory capability observation from an authenticated CNP 0.3 peer.
    fn cached_sandbox_caps(&self, _device: &str) -> Option<SandboxCaps> {
        None
    }
    /// A locally derived label digest, never the account label itself.
    fn cached_node_quota_scope(
        &self,
        _device: &str,
        _driver: &str,
        _alias: &str,
        _provider: &str,
    ) -> Option<String> {
        None
    }
    async fn probe_live(
        &self,
        _device: &str,
        _request: LiveProbeRequest,
    ) -> Result<LiveProbeResult, AppError> {
        Err(AppError::not_implemented(arr_cnp::node::PROBE_LIVE))
    }
    /// Return a verified, untrimmed patch when the transport owns a Git result.
    async fn context_diff(&self, _span_id: &str) -> Result<Option<Vec<u8>>, AppError> {
        Ok(None)
    }
    async fn health_check(&self) -> Result<Vec<NodeStatus>, AppError>;
    async fn invoke(&self, req: AgentInvokeRequest) -> Result<AgentEventStream, AppError>;
    async fn abort(&self, handle: &ExecutionHandle, reason: AbortReason) -> Result<(), AppError>;
}

macro_rules! remote_operations {
    ($($name:ident($input:ty) -> $output:ty => $method:ident),+ $(,)?) => {
        #[async_trait]
        pub trait RemoteJobTransport: Send + Sync {
            $(async fn $name(&self, _request: $input) -> Result<$output, AppError> {
                Err(AppError::not_implemented(method::$method))
            })+
        }

        #[async_trait]
        impl RemoteJobTransport for PluginTransport {
            $(async fn $name(&self, request: $input) -> Result<$output, AppError> {
                self.remote_call(method::$method, request).await
            })+
        }
    };
}

remote_operations! {
    inspect(RemoteJobReq) -> RemoteJobInspect => INSPECT,
    diff(RemoteJobReq) -> RemoteJobDiff => DIFF,
    review(RemoteJobReviewReq) -> RemoteJobSummary => REVIEW,
    merge(RemoteJobMergeReq) -> RemoteJobSummary => MERGE,
    discard(RemoteJobDiscardReq) -> RemoteJobDiscardReport => DISCARD,
    cancel(RemoteJobCancelReq) -> () => CANCEL,
    iso_gc(RemoteIsoGcReq) -> RemoteIsoGcReport => ISO_GC,
    route_preview(RemoteRoutePreviewReq) -> RemoteRoutePreview => ROUTE_PREVIEW,
}

#[derive(Clone, Default)]
pub struct TransportRegistry {
    exec: arr_kernel_api::exec::ExecServices,
    device_exec: Arc<arc_swap::ArcSwap<arr_kernel_api::exec::ExecServices>>,
    transports: BTreeMap<String, Arc<dyn Transport>>,
}

impl TransportRegistry {
    pub fn with_local(local: Arc<dyn Transport>) -> Self {
        Self {
            exec: Default::default(),
            device_exec: Default::default(),
            transports: BTreeMap::from([(local.id().to_owned(), local)]),
        }
    }

    pub fn with_exec(mut self, exec: arr_kernel_api::exec::ExecServices) -> Self {
        self.device_exec.store(Arc::new(exec.clone()));
        self.exec = exec;
        self
    }
    pub fn exec(&self) -> &arr_kernel_api::exec::ExecServices {
        &self.exec
    }

    pub fn with_devices(
        mut self,
        storage: crate::storage::Storage,
        data: &std::path::Path,
    ) -> Result<(Self, Arc<SshTransport>, Arc<LanNodeTransport>), AppError> {
        let mut ssh = SshTransport::new(storage.clone(), data);
        let mut lan = LanNodeTransport::new(storage, data);
        ssh.0.exec = self.device_exec.clone();
        lan.0.exec = self.device_exec.clone();
        let (ssh, lan) = (Arc::new(ssh), Arc::new(lan));
        self.register(ssh.clone())?;
        self.register(lan.clone())?;
        Ok((self, ssh, lan))
    }

    pub fn register(&mut self, transport: Arc<dyn Transport>) -> Result<(), AppError> {
        let id = transport.id().to_owned();
        if !valid_id(&id) || arr_types::RunnerKind::is_retired_id(&id) || self.contains(&id) {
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
                    ErrorCode::RemoteUnavailable,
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
                    "summary": arr_types::redact::Redactor::diagnostics().text(&error.message)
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

    pub fn remote_ext(&self, id: &str) -> Result<&dyn RemoteJobTransport, AppError> {
        self.get(id)?
            .remote_ext()
            .ok_or_else(|| AppError::not_implemented("Remote jobs for this transport"))
    }
}

fn valid_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{paths::AppPaths, storage::Storage};
    use arr_cnp::rpc::{LEGACY_PROTOCOL_VERSION, PROTOCOL_VERSION};

    fn paths(root: &std::path::Path) -> AppPaths {
        AppPaths {
            data_dir: root.into(),
            db_path: root.join("test.db"),
            log_dir: root.join("logs"),
            config_dir: root.join("config"),
            aliases_path: root.join("aliases.json"),
            temp_dir: root.join("temp"),
            sandbox_work_dir: root.join("work"),
        }
    }

    #[tokio::test]
    async fn device_exec_wiring_is_order_independent() -> Result<(), Box<dyn std::error::Error>> {
        let root = tempfile::tempdir()?;
        let storage = Storage::init(&paths(root.path()))?;
        for exec_first in [true, false] {
            let registry = TransportRegistry::default();
            let unloaded = registry.device_exec.load_full();
            let registry = if exec_first {
                registry.with_exec(Default::default())
            } else {
                registry
            };
            let (registry, ssh, lan) = registry.with_devices(storage.clone(), root.path())?;
            let registry = if exec_first {
                registry
            } else {
                registry.with_exec(Default::default())
            };
            let loaded = registry.device_exec.load_full();
            assert!(!Arc::ptr_eq(&unloaded, &loaded));
            assert!(Arc::ptr_eq(&loaded, &ssh.0.exec()));
            assert!(Arc::ptr_eq(&loaded, &lan.0.exec()));
        }
        Ok(())
    }

    #[tokio::test]
    async fn cnp_floor_remembers_the_authenticated_fingerprint(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let root = tempfile::tempdir()?;
        let paths = paths(root.path());
        let fingerprint = &"a".repeat(64);
        let unknown = &"b".repeat(64);
        let storage = Storage::init(&paths)?;
        storage
            .record_cnp_protocol(fingerprint, LEGACY_PROTOCOL_VERSION)
            .await?;
        storage
            .record_cnp_protocol(fingerprint, PROTOCOL_VERSION)
            .await?;
        drop(storage);

        let reopened = Storage::init(&paths)?;
        assert_eq!(
            reopened.cnp_protocol_floor(fingerprint).await?,
            PROTOCOL_VERSION
        );
        assert_eq!(
            reopened
                .record_cnp_protocol(fingerprint, LEGACY_PROTOCOL_VERSION)
                .await
                .err()
                .ok_or_else(|| std::io::Error::other("remembered node was downgraded"))?
                .code,
            ErrorCode::CnpVersionUnsupported
        );
        reopened
            .record_cnp_protocol(unknown, LEGACY_PROTOCOL_VERSION)
            .await?;
        Ok(())
    }
}
