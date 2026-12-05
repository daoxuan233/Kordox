use serde::{Deserialize, Deserializer, Serialize, Serializer};
use ts_rs::TS;

use crate::error::AppError;
pub use arr_cnp::types::*;

pub use crate::{
    drivers::{CustomDriver, DriverSpec},
    policy::{PolicyPresetId, PolicyProfile, PolicyRules},
    storage::repo::consents::{ConsentRecord, ConsentScope},
};

pub use crate::runner::contract::{
    AgentEvent as AgentEventDto, ParserCapabilities, ProgramKind, RunnerKind, ShapeType,
};

pub const IPC_VERSION: u32 = 1;
pub const PROJECT_FILES_PAGE_MAX: u32 = 200;
pub const TRANSCRIPT_PAGE_MAX: u32 = 2_000;
pub const ARTIFACT_TEXT_PREVIEW_MAX: u64 = 2 * 1024 * 1024;
pub const ARTIFACT_IMAGE_INLINE_MAX: u64 = 8 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum SessionStatus {
    Idle,
    Running,
    WaitingUser,
    Done,
    Failed,
    Interrupted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum SpanState {
    Queued,
    Running,
    WaitingUser,
    Done,
    Failed,
    Interrupted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ThemePreference {
    Dark,
    Light,
    System,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum CliState {
    Ready,
    Missing,
    Error,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ProxyEnvState {
    Present,
    Missing,
    #[serde(rename = "n/a")]
    NotApplicable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ArtifactKind {
    Text,
    Image,
    Binary,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ArtifactEncoding {
    Utf8,
    Base64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum FileKind {
    File,
    Dir,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum IssueLevel {
    Error,
    Warning,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub version: String,
    pub ipc_version: u32,
    pub data_dir: String,
    pub db_path: String,
    pub aliases_path: String,
    pub platform: String,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub theme: ThemePreference,
    pub sidebar_collapsed: bool,
    pub drawer_width: u32,
    #[serde(default)]
    pub debug_direct_target: bool,
    #[serde(default)]
    pub review: ReviewConfig,
    #[serde(default)]
    pub route_mode: RouteMode,
    #[serde(default)]
    pub route_pins: RoutePins,
    #[serde(default)]
    pub write_isolation: WriteIsolationMode,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub name: String,
    pub root_path: String,
    pub ui_collapsed: bool,
    pub sort_order: i64,
    pub created_at: i64,
    pub bridge_project_id: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub rel_path: String,
    pub name: String,
    pub kind: FileKind,
    pub bytes: Option<u64>,
    pub modified_at: Option<i64>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Page<T> {
    pub items: Vec<T>,
    pub next_cursor: Option<String>,
    pub truncated: bool,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub status: SessionStatus,
    pub updated_at: i64,
    pub last_reply_preview: Option<String>,
    pub active_span_count: u32,
    pub last_error_code: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SpanView {
    pub id: String,
    pub session_id: String,
    pub turn_id: String,
    pub parent_span_id: Option<String>,
    pub role: Role,
    pub provider: String,
    pub executable: String,
    pub model_alias: String,
    pub cli_model: String,
    pub effort: Effort,
    pub exec_node: String,
    pub runner: RunnerKind,
    pub state: SpanState,
    pub queued_at: i64,
    pub started_at: Option<i64>,
    pub ended_at: Option<i64>,
    pub exit_code: Option<i32>,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub final_text: Option<String>,
    pub transcript_lines: u64,
    pub transcript_sha256: Option<String>,
    pub parser_caps: ParserCapabilities,
    pub remote_task_id: Option<String>,
    pub remote_state: Option<String>,
    pub rev: u64,
    #[serde(default)]
    pub dispatched_at: Option<i64>,
    #[serde(default)]
    pub usage: Option<SpanUsageView>,
    #[serde(default)]
    pub step: Option<StepRef>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TurnView {
    pub id: String,
    pub seq: u64,
    pub user_prompt: String,
    pub refs: Vec<String>,
    pub created_at: i64,
    pub reply_text: Option<String>,
    pub spans: Vec<SpanView>,
    #[serde(default)]
    pub reply_span_id: Option<String>,
    #[serde(default)]
    pub orchestration: Option<OrchTurnRef>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionDetail {
    pub session: SessionSummary,
    pub turns: Vec<TurnView>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptLine {
    pub seq: u64,
    pub stream: TranscriptStream,
    pub text: String,
    pub lossy: bool,
    pub received_at: i64,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactContent {
    pub project_id: String,
    pub rel_path: String,
    pub bytes: u64,
    /// SHA-256 of the full file, including bytes outside the preview.
    pub sha256: String,
    pub mime: String,
    pub kind: ArtifactKind,
    pub encoding: Option<ArtifactEncoding>,
    pub content: Option<String>,
    pub truncated: bool,
    pub utf8_lossy: bool,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AliasIssue {
    pub rule: String,
    pub level: IssueLevel,
    pub path: String,
    pub message: String,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AliasEffortView {
    pub effort: Effort,
    pub cli_model: Option<String>,
    pub verified: VerifiedLevel,
    pub verified_at: Option<String>,
    pub verified_via: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AliasView {
    pub id: String,
    pub display: String,
    pub provider: String,
    pub executable: String,
    pub enabled: bool,
    pub cli_model: Option<String>,
    pub efforts: Vec<AliasEffortView>,
    pub notes: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RoleDefault {
    pub alias: String,
    pub effort: Effort,
    pub node: String,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RoleView {
    pub id: Role,
    pub display: String,
    pub providers: Vec<String>,
    pub aliases: Vec<String>,
    pub efforts: Vec<Effort>,
    pub nodes: Vec<String>,
    pub default: RoleDefault,
    pub available: bool,
    pub unavailable_reason: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ExecutableView {
    pub id: String,
    pub display: String,
    pub enabled: bool,
    pub local_enabled: bool,
    pub local_disabled_reason: Option<String>,
    pub bridge_agent: Option<String>,
    pub supports_providers: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub profiles: Option<std::collections::BTreeMap<String, ProfileVerificationView>>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
pub struct ProfileVerificationView {
    pub verified: VerifiedLevel,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct NodeConfigView {
    pub id: String,
    pub display: String,
    pub runner: RunnerKind,
    pub enabled: bool,
    pub providers: Vec<String>,
    pub agents: Vec<String>,
    pub bridge_node: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RunnerView {
    pub id: RunnerKind,
    pub display: String,
    pub enabled: bool,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AliasPolicies {
    pub allow_local_anthropic: bool,
    pub env_strip_patterns: Vec<String>,
    pub env_strip_names: Vec<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AliasLimits {
    pub max_prompt_bytes: u64,
    pub default_timeout_sec: u64,
    pub history_max_turns: u32,
    pub history_max_bytes: u64,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AliasSnapshot {
    pub schema_version: String,
    pub revision: String,
    pub source_path: String,
    pub source_sha256: String,
    pub loaded_at: i64,
    pub issues: Vec<AliasIssue>,
    pub policies: AliasPolicies,
    pub limits: AliasLimits,
    pub roles: Vec<RoleView>,
    pub aliases: Vec<AliasView>,
    pub executables: Vec<ExecutableView>,
    pub runners: Vec<RunnerView>,
    pub nodes: Vec<NodeConfigView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub bridge_fallback_auto: Option<bool>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CommandPreview {
    pub program: String,
    pub resolved_path: Option<String>,
    pub args: Vec<String>,
    pub prompt_delivery: String,
    pub env_removed: Vec<String>,
    pub env_set_keys: Vec<String>,
    pub warnings: Vec<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CliStatus {
    pub executable: String,
    pub display: String,
    pub resolved_path: Option<String>,
    pub program_kind: Option<ProgramKind>,
    pub version: Option<String>,
    pub state: CliState,
    pub proxy_env: ProxyEnvState,
    pub api_key_env_masked: Vec<String>,
    pub running_spans: u32,
    pub last_probe_at: Option<i64>,
    pub detail: Option<String>,
    pub local_enabled: bool,
    pub disabled_reason: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CliProbeResult {
    pub executable: String,
    pub ok: bool,
    pub live: bool,
    pub version: Option<String>,
    pub resolved_path: Option<String>,
    pub program_kind: Option<ProgramKind>,
    pub error_code: Option<String>,
    pub detail: Option<String>,
    pub duration_ms: Option<u64>,
    pub probed_at: i64,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AppMarkReadyReq {
    pub first_paint_ms: u64,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SettingsUpdateReq {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub theme: Option<ThemePreference>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub sidebar_collapsed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub drawer_width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub debug_direct_target: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub review: Option<ReviewConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub route_mode: Option<RouteMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub route_pins: Option<RoutePins>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub write_isolation: Option<WriteIsolationMode>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRegisterReq {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub name: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProjectUpdateReq {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub ui_collapsed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub sort_order: Option<i64>,
    // Omitted leaves the mapping unchanged; an explicit null clears it.
    #[serde(default, skip_serializing_if = "BridgeProjectPatch::is_unchanged")]
    #[ts(as = "Option<String>", optional = nullable)]
    pub bridge_project_id: BridgeProjectPatch,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum BridgeProjectPatch {
    #[default]
    Unchanged,
    Clear,
    Set(String),
}

impl BridgeProjectPatch {
    fn is_unchanged(&self) -> bool {
        matches!(self, Self::Unchanged)
    }
}

impl Serialize for BridgeProjectPatch {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Set(id) => serializer.serialize_str(id),
            Self::Unchanged | Self::Clear => serializer.serialize_none(),
        }
    }
}

impl<'de> Deserialize<'de> for BridgeProjectPatch {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Ok(Option::<String>::deserialize(deserializer)?.map_or(Self::Clear, Self::Set))
    }
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProjectUnregisterReq {
    pub id: String,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFilesReq {
    pub project_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub query: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cursor: Option<String>,
    pub limit: u32,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionListReq {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub include_archived: Option<bool>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionCreateReq {
    pub project_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionUpdateReq {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub archived: Option<bool>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionDetailReq {
    pub session_id: String,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RunTarget {
    pub role: Role,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub alias: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub effort: Option<Effort>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub node: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RunStartReq {
    pub session_id: String,
    pub prompt: String,
    pub refs: Vec<String>,
    pub target: RunTarget,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RunStartRes {
    pub turn_id: String,
    pub span_id: String,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RunCancelReq {
    pub span_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reason: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptPageReq {
    pub span_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub after_seq: Option<u64>,
    pub limit: u32,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptPageRes {
    pub lines: Vec<TranscriptLine>,
    pub last_seq: u64,
    pub eof: bool,
}

/// When `maxPreviewBytes` is omitted, text is truncated at 2 MiB. Images up to
/// 8 MiB are returned in full as base64; larger images return
/// `content = null, truncated = true`.
/// An explicit `n` caps the preview at `min(n, limit)` for the file kind; `0`
/// returns `INVALID_ARGUMENT`. `sha256` always hashes the full file.
#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactReadReq {
    pub project_id: String,
    pub rel_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_preview_bytes: Option<u64>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AliasesPreviewReq {
    pub role: Role,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub alias: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub effort: Option<Effort>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub node: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CliProbeReq {
    pub live: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub executables: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ConsentGetReq {
    pub scope: ConsentScope,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ConsentGrantReq {
    pub scope: ConsentScope,
    pub granted: bool,
    pub version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PolicyUpdateReq {
    pub id: PolicyPresetId,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub rules: Option<PolicyRules>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub passthrough_allowlist: Option<crate::policy::PassthroughAllowlist>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DriverUpsertReq {
    pub spec: DriverSpec,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub enabled: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DriverDeleteReq {
    pub id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DriverProbeReq {
    pub id: String,
    #[serde(default)]
    #[ts(as = "Option<bool>", optional)]
    pub live: bool,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub model: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DriverProbeResult {
    pub id: String,
    pub resolved_path: Option<String>,
    pub version: Option<String>,
    pub models: Vec<String>,
    pub authenticated: Option<bool>,
    pub live_ok: Option<bool>,
    pub error: Option<AppError>,
    pub probed_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PreflightReq {
    pub project_id: String,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub workflow_id: Option<String>,
    #[serde(default)]
    #[ts(as = "Option<Vec<PreflightTarget>>", optional)]
    pub targets: Vec<PreflightTarget>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub execution_mode: Option<ExecutionMode>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub write_isolation: Option<WriteIsolationMode>,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PreflightTarget {
    pub driver_id: String,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub model_id: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub device_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PreflightReport {
    pub ready: bool,
    pub project_id: String,
    pub workflow_id: Option<String>,
    pub policy: PolicyPresetId,
    pub project_path_valid: bool,
    pub active_write_run_id: Option<String>,
    pub git_index_locked: Option<bool>,
    pub targets: Vec<PreflightTarget>,
    pub issues: Vec<PreflightIssue>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PreflightIssue {
    pub check: PreflightCheck,
    pub driver_id: Option<String>,
    pub error: AppError,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum PreflightCheck {
    Project,
    Workflow,
    Driver,
    Policy,
    Git,
    WriteLock,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum OrchestrationState {
    Planning,
    AssignTasks,
    Execution,
    AwaitingDecision,
    Reporting,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub enum TriageLevel {
    L1,
    L2,
    L3,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum RouteMode {
    #[default]
    Auto,
    Manual,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionMode {
    Sandbox,
    PlanOnly,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum WriteIsolationMode {
    #[default]
    WriteLock,
    GitWorktree,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum StepPhase {
    Triage,
    Planning,
    AssignTasks,
    Execution,
    Reporting,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum StepKind {
    TriageReview,
    Proposal,
    R1Review,
    Synthesis,
    R2Review,
    CardRevision,
    Execution,
    R3Review,
    Summary,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum StepState {
    Pending,
    Running,
    Done,
    Failed,
    Skipped,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum TaskCardStage {
    Issued,
    R2Review,
    R2Result,
    Dispatched,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum R2Result {
    Passed,
    Returned,
    Skipped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum CardExecState {
    Pending,
    Running,
    Reviewing,
    Passed,
    Fused,
    Accepted,
    Failed,
    Cancelled,
    NotRun,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ReviewGate {
    R1,
    R2,
    R3,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ReviewVerdict {
    Pass,
    ChangesRequested,
    Blocking,
    Unparsed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum DecisionKind {
    D4PlanDispute,
    D4TaskcardDispute,
    R3Fuse,
    StepFailure,
    PlanInvalid,
    AppRestarted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum DecisionState {
    Pending,
    Resolved,
    Superseded,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum DecisionChoiceKind {
    SynthesizeWithDispute,
    AdoptClaude,
    AdoptGemini,
    ForceDispatch,
    ReviseOnce,
    AuthorizeExtraRound,
    AcceptCurrent,
    Replan,
    RetryStep,
    Resume,
    Stop,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum RouteSource {
    Tier,
    Pin,
    Default,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum DispatchKind {
    Fanout,
    Relay,
    Single,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum GroupPattern {
    Idle,
    Serial,
    Parallel,
    Mixed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum BoardEventOrigin {
    Parser,
    Orchestrator,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum TriageBand {
    Clear,
    Boundary,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ReviewSeverity {
    Blocking,
    Major,
    Minor,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum SandboxChangeKind {
    Added,
    Modified,
    Deleted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum BoardLaneRole {
    Controller,
    Claude,
    Gemini,
    Codex,
    Dispatcher,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum BoardLaneState {
    Run,
    Wait,
    Done,
    Queue,
    Err,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, TS)]
#[ts(type = "1 | 2")]
pub enum R3Limit {
    One = 1,
    Two = 2,
}

impl TryFrom<u8> for R3Limit {
    type Error = &'static str;

    fn try_from(value: u8) -> Result<Self, Self::Error> {
        match value {
            1 => Ok(Self::One),
            2 => Ok(Self::Two),
            _ => Err("r3Limit must be 1 or 2"),
        }
    }
}

impl Serialize for R3Limit {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_u8(*self as u8)
    }
}

impl<'de> Deserialize<'de> for R3Limit {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Self::try_from(u8::deserialize(deserializer)?).map_err(serde::de::Error::custom)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(untagged)]
pub enum WorkGroupState {
    // Both enums serialize Failed identically; WorkGroup.run_id identifies the group kind.
    Orchestration(OrchestrationState),
    Span(SpanState),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ReviewConfig {
    pub master: bool,
    pub r1: bool,
    pub r2: bool,
    pub r3: bool,
    pub r3_limit: R3Limit,
}

impl Default for ReviewConfig {
    fn default() -> Self {
        Self {
            master: true,
            r1: true,
            r2: true,
            r3: true,
            r3_limit: R3Limit::Two,
        }
    }
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RolePin {
    pub alias: Option<String>,
    pub effort: Option<Effort>,
    pub node: Option<String>,
}

#[derive(Clone, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RoutePins {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub controller: Option<RolePin>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub claude: Option<RolePin>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub gemini: Option<RolePin>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub codex: Option<RolePin>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SpanUsageView {
    pub tokens_in: Option<u64>,
    pub tokens_out: Option<u64>,
    pub tokens_cached: Option<u64>,
    pub source_seq: Option<u64>,
    pub occurred_at: i64,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct StepRef {
    pub run_id: String,
    pub step_id: String,
    pub phase: StepPhase,
    pub kind: StepKind,
    pub round: u32,
    pub attempt: u32,
    pub task_card_key: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct OrchTurnRef {
    pub run_id: String,
    pub state: OrchestrationState,
    pub level: Option<TriageLevel>,
    pub pending_decision_id: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SpanToolEvent {
    pub id: String,
    pub span_id: String,
    pub shape: ShapeType,
    pub title: String,
    pub target: Option<String>,
    pub duration_ms: Option<u64>,
    pub tokens_in: Option<u64>,
    pub tokens_out: Option<u64>,
    pub ok: Option<bool>,
    pub call_id: Option<String>,
    pub source_seq: Option<u64>,
    pub occurred_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub detail: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SpanToolEventsReq {
    pub span_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cursor: Option<String>,
    pub limit: u32,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct OrchTriagePreviewReq {
    pub session_id: String,
    pub prompt: String,
    pub refs: Vec<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TriageView {
    pub level: TriageLevel,
    pub score_x10: u32,
    pub reasons: Vec<String>,
    pub band: TriageBand,
    pub llm_reviewed: bool,
    pub llm_span_id: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RouteEntryView {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workflow_node_id: Option<String>,
    pub role: Role,
    pub alias: String,
    pub effort: Effort,
    pub node: String,
    // V1.1 canvas and mock fixtures use a narrower handwritten route type.
    #[ts(type = "\"local\" | \"mac-bridge\"")]
    pub runner: RunnerKind,
    pub source: RouteSource,
    pub adjustment: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TriagePreview {
    pub triage: TriageView,
    pub route: Vec<RouteEntryView>,
    pub issues: Vec<AppError>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct OrchStartReq {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workflow_id: Option<String>,
    pub session_id: String,
    pub prompt: String,
    pub refs: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub review: Option<ReviewConfig>,
    pub mode: RouteMode,
    pub pins: RoutePins,
    pub execution: ExecutionMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub write_isolation: Option<WriteIsolationMode>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct OrchStartRes {
    pub run_id: String,
    pub turn_id: String,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct OrchGetReq {
    pub run_id: String,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct OrchDecideReq {
    pub run_id: String,
    pub decision_id: String,
    pub rev: u64,
    pub choice: DecisionChoiceKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub options: Option<OrchDecideOptions>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub note: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct OrchDecideOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub effort_max: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub confirm_new_remote_task: Option<bool>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct OrchCancelReq {
    pub run_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum InterruptScope {
    WholeRun,
    SubordinatesOnly,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct OrchInterruptReq {
    pub run_id: String,
    pub scope: InterruptScope,
}

#[derive(Clone, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AuditLogQueryReq {
    #[ts(optional)]
    pub project_id: Option<String>,
    #[ts(optional)]
    pub run_id: Option<String>,
    #[ts(optional)]
    pub subject_id: Option<String>,
    #[ts(optional)]
    pub actor: Option<String>,
    #[ts(optional)]
    pub action: Option<String>,
    #[ts(optional)]
    pub limit: Option<u32>,
    #[ts(optional)]
    pub offset: Option<u64>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AuditLogView {
    pub id: String,
    pub at: i64,
    pub actor: String,
    pub action: String,
    pub subject_type: Option<String>,
    pub subject_id: Option<String>,
    #[ts(type = "Record<string, unknown> | null")]
    pub payload: Option<serde_json::Value>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AuditLogQueryRes {
    pub items: Vec<AuditLogView>,
    pub total: u64,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct OrchExportReq {
    pub run_id: String,
    pub output_path: String,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct OrchExportRes {
    pub output_path: String,
    pub bytes: u64,
    pub files_count: u32,
    pub manifest_sha256: String,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct StepView {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workflow_node_id: Option<String>,
    pub id: String,
    pub seq: u32,
    pub phase: StepPhase,
    pub kind: StepKind,
    pub role: Role,
    pub round: u32,
    pub attempt: u32,
    pub task_card_id: Option<String>,
    pub subject_step_id: Option<String>,
    pub span_id: Option<String>,
    pub state: StepState,
    pub output_summary: Option<String>,
    pub output_error: Option<String>,
    pub created_at: i64,
    pub started_at: Option<i64>,
    pub ended_at: Option<i64>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ReviewPoint {
    pub severity: ReviewSeverity,
    pub text: String,
    pub r#ref: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ReviewRoundView {
    pub id: String,
    pub gate: ReviewGate,
    pub round: u32,
    pub reviewer_role: Role,
    pub reviewer_step_id: String,
    pub subject_step_id: Option<String>,
    pub task_card_id: Option<String>,
    pub verdict: Option<ReviewVerdict>,
    pub points: Vec<ReviewPoint>,
    pub authorized_by_decision_id: Option<String>,
    pub created_at: i64,
    pub decided_at: Option<i64>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SandboxOutputView {
    pub rel_path: String,
    pub change_kind: SandboxChangeKind,
    pub in_scope: bool,
    pub sha256: Option<String>,
    pub bytes: Option<u64>,
    pub attempt: u32,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TaskCardView {
    pub id: String,
    pub card_key: String,
    pub seq: u32,
    pub revision: u32,
    pub title: String,
    pub goal: String,
    pub write_scope: Vec<String>,
    pub acceptance: Vec<String>,
    pub depends_on: Vec<String>,
    pub effort_hint: Option<Effort>,
    pub stage: TaskCardStage,
    pub r2_result: Option<R2Result>,
    pub r2_note: Option<String>,
    pub exec_state: CardExecState,
    pub attempts: u32,
    pub r3_limit: R3Limit,
    pub r3_extra_rounds: u32,
    pub outputs: Vec<SandboxOutputView>,
    pub updated_at: i64,
    pub rev: u64,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DecisionOption {
    pub choice: DecisionChoiceKind,
    pub label: String,
    pub recommended: bool,
    pub requires_confirm: bool,
    pub disabled_reason: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DecisionView {
    pub id: String,
    pub kind: DecisionKind,
    pub state: DecisionState,
    pub task_card_id: Option<String>,
    pub step_id: Option<String>,
    pub anchor_span_id: Option<String>,
    pub title: String,
    pub context: String,
    pub options: Vec<DecisionOption>,
    pub choice: Option<DecisionChoiceKind>,
    pub note: Option<String>,
    pub created_at: i64,
    pub resolved_at: Option<i64>,
    pub rev: u64,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationRunView {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workflow_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workflow_template: Option<crate::orchestrator::workflow::WorkflowTemplateSpec>,
    pub id: String,
    pub session_id: String,
    pub turn_id: String,
    pub project_id: String,
    pub state: OrchestrationState,
    pub resume_state: Option<OrchestrationState>,
    pub mode: RouteMode,
    pub execution: ExecutionMode,
    #[serde(default)]
    pub write_isolation: WriteIsolationMode,
    pub triage: Option<TriageView>,
    pub route: Vec<RouteEntryView>,
    pub review: ReviewConfig,
    pub aliases_revision: String,
    pub steps: Vec<StepView>,
    pub task_cards: Vec<TaskCardView>,
    pub reviews: Vec<ReviewRoundView>,
    pub decisions: Vec<DecisionView>,
    pub summary_span_id: Option<String>,
    pub replan_count: u32,
    pub created_at: i64,
    pub updated_at: i64,
    pub ended_at: Option<i64>,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub rev: u64,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BoardSnapshotReq {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub since: Option<i64>,
    pub limit: u32,
    pub only_waiting: bool,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct StepPoint {
    pub t: i64,
    pub level: u32,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ConcurrencySeries {
    pub points: Vec<StepPoint>,
    pub peak: u32,
    pub serial_ms: u64,
    pub parallel_ms: u64,
    pub excluded_unrecorded: u32,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ShapeCounts {
    pub file: Option<u32>,
    pub skill: Option<u32>,
    pub mcp: Option<u32>,
    pub tool: Option<u32>,
    pub approval: Option<u32>,
    pub subtask: Option<u32>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BoardEvent {
    pub id: String,
    pub shape: ShapeType,
    pub origin: BoardEventOrigin,
    pub title: String,
    pub target: Option<String>,
    pub node: Option<String>,
    pub duration_ms: Option<u64>,
    pub tokens_in: Option<u64>,
    pub tokens_out: Option<u64>,
    pub occurred_at: i64,
    pub span_id: Option<String>,
    pub source_seq: Option<u64>,
    pub decision_id: Option<String>,
    pub detail: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LaneSegment {
    pub span_id: String,
    pub state: SpanState,
    pub queued_at: i64,
    pub dispatched_at: Option<i64>,
    pub started_at: Option<i64>,
    pub ended_at: Option<i64>,
    pub step_kind: Option<StepKind>,
    pub caption: String,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BoardLane {
    pub key: String,
    pub role: BoardLaneRole,
    pub alias: Option<String>,
    pub cli_model: Option<String>,
    pub effort: Option<Effort>,
    pub node: Option<String>,
    pub runner: Option<RunnerKind>,
    pub state: BoardLaneState,
    pub segments: Vec<LaneSegment>,
    pub events: Vec<BoardEvent>,
    pub events_truncated: u32,
    pub counts: ShapeCounts,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DispatchEdge {
    pub from_span_id: Option<String>,
    pub to_span_id: String,
    pub at: Option<i64>,
    pub kind: DispatchKind,
    pub label: String,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorkGroup {
    pub key: String,
    pub project_id: String,
    pub session_id: String,
    pub run_id: Option<String>,
    pub title: String,
    pub state: WorkGroupState,
    pub pattern: GroupPattern,
    pub waiting_count: u32,
    pub from: i64,
    pub to: i64,
    pub concurrency: ConcurrencySeries,
    pub dispatches: Vec<DispatchEdge>,
    pub lanes: Vec<BoardLane>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorkBoardSnapshot {
    pub generated_at: i64,
    pub groups: Vec<WorkGroup>,
    pub session_concurrency: ConcurrencySeries,
    pub waiting_count: u32,
    pub running_sessions: u32,
    pub truncated_groups: u32,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SandboxArtifactReadReq {
    pub run_id: String,
    pub task_card_id: String,
    pub rel_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub attempt: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_preview_bytes: Option<u64>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SandboxMergeReq {
    pub run_id: String,
    pub task_card_id: String,
    #[ts(optional)]
    pub attempt: Option<u32>,
    #[ts(optional)]
    pub target_worktree_id: Option<String>,
    #[serde(default)]
    pub confirmed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SandboxMergeRes {
    pub merged_files: Vec<String>,
    pub target_path: String,
    pub commit_sha: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProjectWriteLockStatusReq {
    pub project_id: String,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProjectWriteLockStatus {
    pub project_id: String,
    pub active_run_id: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProjectWorktreeListReq {
    pub project_id: String,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProjectWorktreeDiscardReq {
    pub worktree_id: String,
    #[serde(default)]
    pub confirmed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProjectWorktreeView {
    pub id: String,
    pub project_id: String,
    pub run_id: String,
    pub path: String,
    pub branch: String,
    pub base_sha: String,
    pub run_state: OrchestrationState,
    pub created_at: i64,
    pub discarded_at: Option<i64>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowGetReq {
    pub id: String,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowSaveReq {
    pub template: crate::orchestrator::workflow::WorkflowTemplateSpec,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowCloneReq {
    pub source_id: String,
    pub name: String,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowDeleteReq {
    pub id: String,
}
