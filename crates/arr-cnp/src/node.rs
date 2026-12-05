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

pub const BUNDLE_CHUNK_BYTES: usize = 256 * 1024;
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
        pub active_runs: u32,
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
