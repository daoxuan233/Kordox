use crate::{error::AppError, RunnerKind};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum Role {
    Controller,
    Claude,
    Gemini,
    Codex,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum Effort {
    Low,
    Medium,
    High,
    Xhigh,
    Max,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum VerifiedLevel {
    Live,
    Listed,
    Pending,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum TranscriptStream {
    Stdout,
    Stderr,
    Meta,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct NodeStatus {
    pub id: String,
    pub display: String,
    pub runner: RunnerKind,
    pub enabled: bool,
    pub online: Option<bool>,
    pub agents: Vec<String>,
    pub providers: Vec<String>,
    pub running_spans: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_concurrent: Option<u64>,
    pub last_probe_at: Option<i64>,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum IsoRefState {
    Held,
    Released,
    GcDeleted,
    KeptUncertain,
    KeptUnknown,
    KeptMoved,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum IsoRefOrigin {
    Recorded,
    LegacyInventory,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct IsoRefView {
    pub project_id: String,
    pub ref_name: String,
    pub span_id: Option<String>,
    pub base_sha: String,
    pub current_sha: Option<String>,
    pub state: IsoRefState,
    pub origin: IsoRefOrigin,
    pub remote_task_id: Option<String>,
    pub remote_state: Option<String>,
    pub reason: String,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BridgeTaskCancelReq {
    pub span_id: String,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BridgeTaskReq {
    pub task_id: String,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BridgeTaskSummary {
    pub task_id: String,
    pub state: String,
    pub thread_id: Option<String>,
    pub node_id: Option<String>,
    pub outcome: Option<String>,
    pub diagnostic_code: Option<String>,
    pub report_status: Option<String>,
    pub report_message: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BridgeTaskInspect {
    pub task: BridgeTaskSummary,
    #[ts(type = "unknown")]
    pub verification: Option<serde_json::Value>,
    #[ts(type = "Array<unknown>")]
    pub recent_events: Vec<serde_json::Value>,
    pub events_has_more: bool,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BridgeTaskDiff {
    pub stat: Option<String>,
    pub patch: Option<String>,
    pub truncated: bool,
    pub next_offset: Option<u64>,
    pub preview_limit: Option<u64>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BridgeRoutePreviewReq {
    pub project_id: String,
    #[ts(optional)]
    pub agent: Option<String>,
    #[ts(optional)]
    pub node: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BridgeRouteCandidate {
    pub node_id: String,
    pub agent: Option<String>,
    pub eligible: bool,
    pub reasons: Vec<String>,
    pub active_sessions: Option<u32>,
    pub effective_max_sessions: Option<u32>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BridgeRoutePreview {
    pub selected_node_id: Option<String>,
    pub selected_agent: Option<String>,
    pub reason: Option<String>,
    pub candidates: Vec<BridgeRouteCandidate>,
}

#[derive(Clone, Copy, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum BridgeReviewDecision {
    Approve,
    Return,
    Reject,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BridgeTaskReviewReq {
    pub task_id: String,
    pub decision: BridgeReviewDecision,
    #[ts(optional)]
    pub reason: Option<String>,
    #[serde(default)]
    pub confirmed: bool,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BridgeTaskMergeReq {
    pub task_id: String,
    #[serde(default)]
    pub confirmed: bool,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BridgeLegacySyncPauseReq {
    pub project_id: String,
    #[serde(default)]
    pub confirmed: bool,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BridgeIsoGcReq {
    pub dry_run: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub confirm_legacy: Option<Vec<BridgeIsoGcConfirmation>>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BridgeIsoGcConfirmation {
    pub project_id: String,
    pub ref_name: String,
    pub observed_sha: String,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BridgeIsoGcReport {
    pub scanned_projects: u32,
    pub deleted: Vec<IsoRefView>,
    pub kept: Vec<IsoRefView>,
    pub legacy: Vec<IsoRefView>,
    pub errors: Vec<AppError>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BridgeDiscardTarget {
    pub project_id: String,
    pub ref_name: String,
    pub remote_task_id: String,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BridgeTaskDiscardReq {
    pub confirmed: bool,
    pub targets: Vec<BridgeDiscardTarget>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BridgeTaskDiscardSkip {
    pub remote_task_id: String,
    pub reason: String,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BridgeTaskDiscardReport {
    pub discarded: Vec<String>,
    pub skipped: Vec<BridgeTaskDiscardSkip>,
    pub errors: Vec<AppError>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RemoteTaskCancelReq {
    pub span_id: String,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RemoteTaskReq {
    pub task_id: String,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RemoteTaskSummary {
    pub task_id: String,
    pub state: String,
    pub thread_id: Option<String>,
    pub node_id: Option<String>,
    pub outcome: Option<String>,
    pub diagnostic_code: Option<String>,
    pub report_status: Option<String>,
    pub report_message: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RemoteTaskInspect {
    pub task: RemoteTaskSummary,
    #[ts(type = "unknown")]
    pub verification: Option<serde_json::Value>,
    #[ts(type = "Array<unknown>")]
    pub recent_events: Vec<serde_json::Value>,
    pub events_has_more: bool,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RemoteTaskDiff {
    pub stat: Option<String>,
    pub patch: Option<String>,
    pub truncated: bool,
    pub next_offset: Option<u64>,
    pub preview_limit: Option<u64>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RemoteRoutePreviewReq {
    pub project_id: String,
    #[ts(optional)]
    pub agent: Option<String>,
    #[ts(optional)]
    pub node: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RemoteRouteCandidate {
    pub node_id: String,
    pub agent: Option<String>,
    pub eligible: bool,
    pub reasons: Vec<String>,
    pub active_sessions: Option<u32>,
    pub effective_max_sessions: Option<u32>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RemoteRoutePreview {
    pub selected_node_id: Option<String>,
    pub selected_agent: Option<String>,
    pub reason: Option<String>,
    pub candidates: Vec<RemoteRouteCandidate>,
}

#[derive(Clone, Copy, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum RemoteReviewDecision {
    Approve,
    Return,
    Reject,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RemoteTaskReviewReq {
    pub task_id: String,
    pub decision: RemoteReviewDecision,
    #[ts(optional)]
    pub reason: Option<String>,
    #[serde(default)]
    pub confirmed: bool,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RemoteTaskMergeReq {
    pub task_id: String,
    #[serde(default)]
    pub confirmed: bool,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RemoteLegacySyncPauseReq {
    pub project_id: String,
    #[serde(default)]
    pub confirmed: bool,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RemoteIsoGcReq {
    pub dry_run: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub confirm_legacy: Option<Vec<RemoteIsoGcConfirmation>>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RemoteIsoGcConfirmation {
    pub project_id: String,
    pub ref_name: String,
    pub observed_sha: String,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RemoteIsoGcReport {
    pub scanned_projects: u32,
    pub deleted: Vec<IsoRefView>,
    pub kept: Vec<IsoRefView>,
    pub legacy: Vec<IsoRefView>,
    pub errors: Vec<AppError>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RemoteDiscardTarget {
    pub project_id: String,
    pub ref_name: String,
    pub remote_task_id: String,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RemoteTaskDiscardReq {
    pub confirmed: bool,
    pub targets: Vec<RemoteDiscardTarget>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RemoteTaskDiscardSkip {
    pub remote_task_id: String,
    pub reason: String,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RemoteTaskDiscardReport {
    pub discarded: Vec<String>,
    pub skipped: Vec<RemoteTaskDiscardSkip>,
    pub errors: Vec<AppError>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(default, rename_all = "camelCase")]
pub struct TransportCapabilities {
    pub invoke: bool,
    pub abort: bool,
    pub remote_tasks: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct NodeCapabilities {
    pub transport: RunnerKind,
    pub drivers: Vec<String>,
    pub sandbox_write: bool,
    pub max_concurrent: Option<u32>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PluginStatusView {
    pub id: String,
    pub name: String,
    pub state: PluginState,
    pub transports: Vec<String>,
    pub capabilities: TransportCapabilities,
    pub detail: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum PluginState {
    Loaded,
    Failed,
    NotInstalled,
}
