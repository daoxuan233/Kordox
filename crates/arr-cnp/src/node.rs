use crate::{
    error::AppError,
    execution::{AbortReason, AgentEvent, ExitInfo, RawLine},
    types::Effort,
};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub const NODE_INFO: &str = "node.info";
pub const NODE_HELLO: &str = "node.hello";
pub const NODE_PAIR: &str = "node.pair";
pub const CONSENT_DESCRIBE: &str = "consent.describe";
pub const CONSENT_GRANT: &str = "consent.grant";
pub const DRIVER_PROBE: &str = "driver.probe";
pub const PROBE_PASSIVE: &str = "probe.passive";
pub const PROBE_LIVE: &str = "probe.live";
pub const RUN_START: &str = "run.start";
pub const RUN_CANCEL: &str = "run.cancel";
pub const RUN_EVENT: &str = "run.event";
pub const TASK_CREATE: &str = "task.create";
pub const TASK_EVENTS: &str = "task.events";
pub const TASK_CANCEL: &str = "task.cancel";
pub const TASK_READBACK: &str = "task.readback";
pub const SYNC_BUNDLE: &str = "workspace.sync_bundle";
pub const FETCH_DIFF: &str = "workspace.fetch_diff";
pub const HARVEST_BUNDLE: &str = "workspace.harvest_bundle";
pub const WORKSPACE_PREPARE: &str = "workspace.prepare";
pub const WORKSPACE_COLLECT: &str = "workspace.collect";
pub const WORKSPACE_DISCARD: &str = "workspace.discard";
pub const HEALTH_PING: &str = "health.ping";
pub const BUNDLE_PUT: &str = "bundle.put";
pub const BUNDLE_ACK: &str = "bundle.ack";
pub const BUNDLE_COMMIT: &str = "bundle.commit";
pub const JOB_CREATE: &str = "job.create";
pub const JOB_EVENTS: &str = "job.events";
pub const JOB_CANCEL: &str = "job.cancel";
pub const JOB_READBACK: &str = "job.readback";
pub const CAPS_REPORT: &str = "caps.report";
pub const VERIFY_RUN: &str = "verify.run";

pub const BUNDLE_CHUNK_BYTES: usize = 256 * 1024;
pub const BUNDLE_V2_CHUNK_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_BUNDLE_BYTES: u64 = 128 * 1024 * 1024;

macro_rules! dto {
    ($($(#[$attr:meta])* struct $name:ident { $($field:tt)* })*) => {
        $(
            #[derive(Clone, Debug, Serialize, Deserialize, TS)]
            #[serde(deny_unknown_fields)]
            #[serde(rename_all = "camelCase")]
            $(#[$attr])*
            pub struct $name { $($field)* }
        )*
    };
}

dto! {
    struct NodeInfo {
        pub device_id: String,
        pub display_name: String,
        pub os: String,
        pub arch: String,
        pub protocol_version: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        pub protocols: Vec<String>,
        pub pubkey: String,
        pub capabilities: NodeFeatures,
    }
    struct NodeFeatures {
        pub drivers: Vec<String>,
        pub workspace_write: bool,
        pub max_concurrent: u32,
    }
    struct NodeHello {
        pub protocol: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        pub protocols: Vec<String>,
        pub device_id: String,
        pub pubkey: String,
        pub os: String,
        pub arch: String,
        pub agent_version: String,
    }
    struct PairRequest {
        pub code: String,
        pub pubkey: String,
        pub signature: String,
    }
    struct PairResponse {
        pub node: NodeInfo,
        pub controller_id: String,
        pub signature: String,
    }
    struct ConsentDescription {
        pub path_lookup: bool,
        pub env_names: Vec<String>,
        pub directories: Vec<String>,
        pub granted: bool,
    }
    struct ConsentGrant {
        pub confirmed: bool,
    }
    #[derive(Default)]
    struct DriverProbeRequest {
        #[serde(default)]
        pub driver_id: Option<String>,
    }
    #[ts(rename = "NodeDriverProbeResult")]
    struct DriverProbeResult {
        pub driver_id: String,
        pub resolved_path: String,
        pub version: Option<String>,
        pub models: Vec<String>,
        pub providers: Vec<String>,
        pub last_probed_at: i64,
    }
    struct LiveProbeRequest {
        pub driver_id: String,
        pub model: String,
        pub confirmed: bool,
    }
    struct LiveProbeResult {
        pub ok: bool,
        pub probed_at: i64,
    }
    struct RunStart {
        pub span_id: String,
        pub driver_id: String,
        pub model: String,
        pub effort: Effort,
        pub prompt: String,
        pub write_scope: WriteScope,
        #[serde(default)]
        pub allowed_paths: Option<Vec<String>>,
        #[serde(default)]
        pub workspace_ref: Option<String>,
    }
    struct RunCancel {
        pub span_id: String,
        pub reason: AbortReason,
    }
    struct SpanRequest {
        pub span_id: String,
    }
    struct RunStatus {
        pub span_id: String,
        pub state: RunState,
        pub error: Option<AppError>,
    }
    struct RunEvent {
        pub span_id: String,
        pub events: Vec<AgentEvent>,
        pub raw: Option<RawLine>,
        pub exit: Option<ExitInfo>,
        pub error: Option<AppError>,
    }
    struct SyncBundle {
        pub span_id: String,
        pub base: String,
        pub offset: u64,
        pub data: String,
        pub done: bool,
    }
    struct BundleProgress {
        pub next_offset: u64,
        pub ready: bool,
    }
    struct FetchDiff {
        pub span_id: String,
    }
    struct WorkspaceDiff {
        pub base: String,
        pub head: String,
        pub stat: String,
        pub patch: String,
    }
    struct HarvestBundle {
        pub span_id: String,
        pub offset: u64,
    }
    struct BundleChunk {
        pub base: String,
        pub head: String,
        pub offset: u64,
        pub data: String,
        pub done: bool,
    }
    struct HealthPong {
        pub protocol_version: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        pub protocols: Vec<String>,
        pub active_runs: u32,
    }
    struct ProtocolOffer {
        pub protocols: Vec<String>,
    }
    struct CapsReport {
        pub device_id: String,
        pub drivers: Vec<DriverProbeResult>,
    }
    #[derive(PartialEq, Eq)]
    struct BundleManifest {
        pub span_id: String,
        pub base: String,
        pub bytes: u64,
        pub sha256: Vec<String>,
    }
    struct BundlePut {
        pub manifest: BundleManifest,
        #[serde(default)]
        pub chunk: Option<BundlePart>,
    }
    struct BundlePart {
        pub index: u32,
        pub data: String,
    }
    struct BundleAck {
        pub received: Vec<bool>,
        pub ready: bool,
    }
}

impl BundleManifest {
    pub fn chunk_size(&self, index: usize) -> Option<usize> {
        let offset = (index as u64).checked_mul(BUNDLE_V2_CHUNK_BYTES as u64)?;
        let remaining = self.bytes.checked_sub(offset)?;
        (remaining != 0).then_some(remaining.min(BUNDLE_V2_CHUNK_BYTES as u64) as usize)
    }
}

impl NodeInfo {
    pub fn for_session(&self, protocol: &str) -> Self {
        let mut info = self.clone();
        info.protocol_version = protocol.into();
        if protocol == crate::rpc::LEGACY_PROTOCOL_VERSION {
            // The historical reader denies unknown fields.
            info.protocols.clear();
        }
        if !info.protocols.is_empty() {
            // Do not advertise a version higher than the node implements or
            // than the session selected (an older controller may be connected).
            info.protocols.retain(|version| {
                crate::rpc::protocol_at_least(&self.protocol_version, version)
                    && crate::rpc::protocol_at_least(protocol, version)
            });
        }
        info
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum WriteScope {
    ReadOnly,
    WorkspaceWrite,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum RunState {
    Running,
    Succeeded,
    Failed,
    Cancelled,
    ResultUnknown,
}

dto! {
    struct WireSandboxCaps {
        pub kind: String,
        pub fs: String,
        pub net: String,
        pub local_sockets: bool,
        pub landlock_abi: Option<u8>,
        pub userns: bool,
        pub probe_version: u32,
    }
    struct NodeAccountLabel {
        pub driver_id: String,
        pub alias: String,
        pub provider: String,
        #[ts(type = "string")]
        pub label: RawAccountLabel,
    }
    struct CapsReportV3 {
        pub device_id: String,
        pub drivers: Vec<DriverProbeResult>,
        pub sandbox: WireSandboxCaps,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        pub account_labels: Vec<NodeAccountLabel>,
    }
    struct SandboxRequest {
        pub policy_sha256: String,
        pub min_fs: String,
        pub net_need: WireNetNeed,
        pub local_sockets: bool,
        pub attempt: String,
        pub nonce: String,
    }
    struct RunStartV3 {
        pub span_id: String,
        pub driver_id: String,
        pub model: String,
        pub effort: Effort,
        pub prompt: String,
        pub write_scope: WriteScope,
        #[serde(default)]
        pub allowed_paths: Option<Vec<String>>,
        #[serde(default)]
        pub workspace_ref: Option<String>,
        // Present even when null, to keep the two session payloads distinct.
        #[serde(deserialize_with = "Deserialize::deserialize")]
        pub sandbox: Option<SandboxRequest>,
    }
    struct VerifyJob {
        pub verify_job_id: String,
        #[ts(type = "unknown")]
        pub profile: serde_json::Value,
        pub harvest_sha256: String,
        pub checks: Vec<String>,
        pub sandbox: SandboxRequest,
    }
    struct SandboxReceipt {
        pub node_id: String,
        pub span_id: Option<String>,
        pub verify_job_id: Option<String>,
        pub attempt: String,
        pub nonce: String,
        pub fs: String,
        pub net: String,
        pub policy_sha256: String,
        pub profile_sha256: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub isolation_strength: Option<String>,
        pub signature: String,
    }
    struct VerifyCheckResult {
        pub check_id: String,
        pub status: String,
        pub exit_code: Option<i32>,
    }
    /// Decoded wire data, not a validated receipt or a trusted check result.
    struct UnverifiedVerifyResult {
        pub checks: Vec<VerifyCheckResult>,
        pub receipt: SandboxReceipt,
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(transparent)]
pub struct RawAccountLabel(pub String);

impl std::fmt::Debug for RawAccountLabel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("[redacted]")
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum WireNetNeed {
    Offline {},
    Proxy { allow_hosts: Vec<String> },
}

impl SandboxRequest {
    /// Hash the portable enforcement policy, not the controller's or node's paths.
    pub fn policy_digest(&self) -> Result<String, AppError> {
        let bytes = serde_json::to_vec(&(&self.min_fs, &self.net_need, self.local_sockets))
            .map_err(|_| crate::crypto::auth_error())?;
        Ok(crate::crypto::sha256(&bytes))
    }
}

impl SandboxReceipt {
    /// Sign the effective enforcement, not the requested minimum.
    pub fn signing_bytes(&self) -> Result<Vec<u8>, AppError> {
        serde_json::to_vec(&(
            "cnp/0.3/sandbox-receipt/v1",
            &self.node_id,
            &self.span_id,
            &self.verify_job_id,
            &self.attempt,
            &self.nonce,
            &self.fs,
            &self.net,
            &self.policy_sha256,
            &self.profile_sha256,
            &self.isolation_strength,
        ))
        .map_err(|_| crate::crypto::auth_error())
    }
}

impl RunStartV3 {
    pub fn from_start(start: RunStart, sandbox: Option<SandboxRequest>) -> Self {
        Self {
            span_id: start.span_id,
            driver_id: start.driver_id,
            model: start.model,
            effort: start.effort,
            prompt: start.prompt,
            write_scope: start.write_scope,
            allowed_paths: start.allowed_paths,
            workspace_ref: start.workspace_ref,
            sandbox,
        }
    }
}

#[cfg(test)]
mod v03_tests {
    use super::*;
    use serde::{de::DeserializeOwned, Serialize};
    use serde_json::{json, Value};

    fn strict<T: DeserializeOwned + Serialize>(mut value: Value) -> serde_json::Result<()> {
        let decoded: T = serde_json::from_value(value.clone())?;
        assert_eq!(serde_json::to_value(decoded)?, value);
        value["unexpected"] = json!(true);
        assert!(serde_json::from_value::<T>(value).is_err());
        Ok(())
    }

    #[test]
    fn v03_dtos_roundtrip_and_deny_unknown_fields() -> serde_json::Result<()> {
        let caps = json!({"kind":"landlock","fs":"strong","net":"proxy_only",
            "localSockets":true,"landlockAbi":3,"userns":true,"probeVersion":1});
        strict::<WireSandboxCaps>(caps.clone())?;
        strict::<CapsReportV3>(json!({"deviceId":"fixture","drivers":[],"sandbox":caps,
            "accountLabels":[{"driverId":"driver","alias":"seat","provider":"demo","label":"private"}]}))?;
        let sandbox = json!({"policySha256":"policy","minFs":"standard",
            "netNeed":{"kind":"offline"},"localSockets":false,"attempt":"a","nonce":"n"});
        strict::<SandboxRequest>(sandbox.clone())?;
        let mut bad_request = sandbox.clone();
        bad_request["netNeed"]["unexpected"] = json!(true);
        assert!(serde_json::from_value::<SandboxRequest>(bad_request).is_err());
        let start = json!({"spanId":"run","driverId":"driver","model":"model","effort":"low",
            "prompt":"test","writeScope":"read-only","allowedPaths":null,"workspaceRef":null});
        strict::<RunStart>(start.clone())?;
        assert!(serde_json::from_value::<RunStartV3>(start.clone()).is_err());
        let mut start_v3 = start;
        start_v3["sandbox"] = json!(null);
        strict::<RunStartV3>(start_v3.clone())?;
        start_v3["sandbox"] = sandbox.clone();
        strict::<RunStartV3>(start_v3.clone())?;
        assert!(serde_json::from_value::<RunStart>(start_v3).is_err());
        strict::<VerifyJob>(json!({"verifyJobId":"verify","profile":{"version":1},
            "harvestSha256":"harvest","checks":["fmt"],"sandbox":sandbox}))?;
        strict::<SandboxReceipt>(
            json!({"nodeId":"fixture","spanId":null,"verifyJobId":"verify",
            "attempt":"a","nonce":"n","fs":"standard","net":"deny_all","policySha256":"policy",
            "profileSha256":"profile","signature":"sig"}),
        )
    }
}
