pub use arr_kernel_api::{ConfirmGate, ConfirmReason};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use ts_rs::TS;

use crate::error::AppError;
pub use arr_types::types::*;

pub use crate::{
    drivers::{CustomDriver, DriverSpec},
    policy::{PolicyPresetId, PolicyProfile, PolicyRules},
    storage::repo::approval_audit::{AuditChainReport, AuditRecord as ApprovalAuditRecord},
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

#[derive(Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LegacyRefsPreviewReq {
    pub project_id: String,
}

#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LegacyRefPreview {
    // Project-scoped ID: the full Git ref name, never an abbreviated name.
    pub id: String,
    pub project_id: String,
    pub state: Option<IsoRefState>,
    pub origin: IsoRefOrigin,
    pub base_sha: Option<String>,
    pub current_sha: Option<String>,
    pub created_at: Option<i64>,
    pub merged_into_head: bool,
    pub cleanable: bool,
    pub blocked_reason: Option<String>,
}

#[derive(Clone, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LegacyRefTarget {
    pub id: String,
    pub expected_sha: String,
}

#[derive(Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LegacyRefsCleanupReq {
    pub project_id: String,
    pub targets: Vec<LegacyRefTarget>,
    #[serde(default)]
    #[ts(as = "Option<ConfirmGateTs>", optional)]
    pub confirm: Option<ConfirmGate>,
}

#[derive(Serialize, TS)]
pub struct LegacyRefsCleanupReport {
    pub deleted: Vec<String>,
    pub skipped: Vec<String>,
}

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

pub use arr_types::{
    execution::LaunchKind, ExeCaps, ExecutionSeat, ModelFamilyKey, RouteAdjustment, SeatRef,
    WorkflowSlot,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SlotSeats {
    pub slot: WorkflowSlot,
    pub seats: Vec<ExecutionSeat>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SlotSeatsSetReq {
    pub request_id: String,
    pub expected_revision: u32,
    pub slots: Vec<SlotSeats>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(as = "Option<ConfirmGateTs>", optional)]
    pub confirm: Option<ConfirmGate>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SlotSeatIssue {
    pub seat: arr_types::SeatRef,
    pub code: crate::error::ErrorCode,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SlotSeatsEntryView {
    pub slot: WorkflowSlot,
    pub seats: Vec<ExecutionSeat>,
    pub issues: Vec<SlotSeatIssue>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SlotSeatsView {
    pub revision: u32,
    pub slots: Vec<SlotSeatsEntryView>,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum NetworkLevel {
    Off,
    #[default]
    Api,
    Allowlist,
    Open,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum NetworkEnforcement {
    Proxy,
    NativeFlag,
    #[default]
    None,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SeatNetworkSetReq {
    pub request_id: String,
    pub seat: SeatRef,
    pub level: NetworkLevel,
    pub hosts: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(as = "Option<ConfirmGateTs>", optional)]
    pub confirm: Option<ConfirmGate>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SeatNetworkView {
    pub level: NetworkLevel,
    pub hosts: Vec<String>,
    pub enforcement: NetworkEnforcement,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub grant_audit_seq: Option<i64>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExeCapsProbeReq {
    pub request_id: String,
    pub executable_id: String,
    pub device_id: String,
    // Preserve B10's Rust literals and its flat wire/receipt shape, including
    // aliasId:null. The probe kind must participate in the guard's replay key.
    #[serde(
        flatten,
        serialize_with = "serialize_probe_target",
        deserialize_with = "deserialize_probe_target"
    )]
    pub alias_id: Option<ExeCapsProbeTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirm: Option<ConfirmGate>,
}

// ts-rs cannot flatten Option<T>. The wire always emits a target object
// (including the legacy null alias), so flatten its non-optional mirror.
#[derive(TS)]
#[ts(rename = "ExeCapsProbeReq", rename_all = "camelCase")]
pub struct ExeCapsProbeReqTs {
    pub request_id: String,
    pub executable_id: String,
    pub device_id: String,
    #[ts(flatten)]
    pub target: ExeCapsProbeTarget,
    #[ts(optional)]
    pub confirm: Option<ConfirmGateTs>,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub enum ExeCapsProbeKind {
    #[serde(rename = "probe:mcp", alias = "mcp")]
    Mcp,
}

#[derive(Clone, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExeCapsProbeTarget {
    pub alias_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub kind: Option<ExeCapsProbeKind>,
}

impl From<&str> for ExeCapsProbeTarget {
    fn from(id: &str) -> Self {
        Self {
            alias_id: Some(id.to_owned()),
            kind: None,
        }
    }
}

fn serialize_probe_target<S: Serializer>(
    target: &Option<ExeCapsProbeTarget>,
    s: S,
) -> Result<S::Ok, S::Error> {
    target
        .as_ref()
        .unwrap_or(&ExeCapsProbeTarget::default())
        .serialize(s)
}

fn deserialize_probe_target<'de, D: Deserializer<'de>>(
    d: D,
) -> Result<Option<ExeCapsProbeTarget>, D::Error> {
    // Deserialize strictly: Option's flattened decoder can swallow invalid kinds.
    ExeCapsProbeTarget::deserialize(d).map(Some)
}

impl ExeCapsProbeReq {
    pub fn is_mcp(&self) -> bool {
        self.alias_id.as_ref().and_then(|target| target.kind) == Some(ExeCapsProbeKind::Mcp)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ExeCapsEntry {
    pub executable_id: String,
    pub device_id: String,
    pub caps: ExeCaps,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ExeCapsList {
    pub entries: Vec<ExeCapsEntry>,
    pub enabled_modules: Vec<String>,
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
    #[serde(default)]
    pub features: FeatureSettings,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FeatureSettings {
    pub evidence_report: EvidenceReportSetting,
    pub routing_learning: RoutingLearningSetting,
    pub ast_grep: AstGrepSource,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct EvidenceReportSetting {
    pub enabled: bool,
}

pub use arr_types::evidence::EvidenceReportView;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvidenceReportGetRes {
    pub view: Option<EvidenceReportView>,
}

impl Default for EvidenceReportSetting {
    fn default() -> Self {
        Self { enabled: true }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct RoutingLearningSetting {
    pub suggest: bool,
    pub auto: bool,
    pub mode: RoutingLearningMode,
}

impl RoutingLearningSetting {
    pub(crate) fn from_switches(suggest: bool, auto: bool) -> Self {
        let mode = if auto {
            RoutingLearningMode::Auto
        } else if suggest {
            RoutingLearningMode::Suggest
        } else {
            RoutingLearningMode::Off
        };
        Self {
            suggest,
            auto,
            mode,
        }
    }
}

impl Default for RoutingLearningSetting {
    fn default() -> Self {
        Self::from_switches(true, false)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum RoutingLearningMode {
    Off,
    Suggest,
    Auto,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "source", rename_all = "camelCase")]
pub enum AstGrepSource {
    #[default]
    Bundled,
    External {
        path: String,
        sha256: String,
        version: String,
        #[serde(rename = "confirmedAt")]
        confirmed_at: u64,
    },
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
    pub remote_project_id: Option<String>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub slot: Option<Slot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(type = "unknown", optional)]
    pub seat: Option<serde_json::Value>,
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
    pub remote_job_id: Option<String>,
    pub remote_state: Option<String>,
    pub rev: u64,
    #[serde(default)]
    pub dispatched_at: Option<i64>,
    #[serde(default)]
    pub usage: Option<SpanUsageView>,
    #[serde(default)]
    pub step: Option<StepRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(
        type = "{ strength: 'Strong' | 'Standard' | 'Weak'; ticketSha256: string }",
        optional
    )]
    pub sandbox: Option<serde_json::Value>,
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
pub struct AliasPolicyView {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub placement_rules: Option<Vec<crate::policy::PlacementRule>>,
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
    pub policies: AliasPolicyView,
    pub limits: AliasLimits,
    pub roles: Vec<RoleView>,
    pub aliases: Vec<AliasView>,
    pub executables: Vec<ExecutableView>,
    pub runners: Vec<RunnerView>,
    pub nodes: Vec<NodeConfigView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub remote_fallback_auto: Option<bool>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub revoke_seat: Option<ExecutionSeat>,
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
    #[serde(default, skip_serializing_if = "RemoteProjectPatch::is_unchanged")]
    #[ts(as = "Option<String>", optional = nullable)]
    pub remote_project_id: RemoteProjectPatch,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum RemoteProjectPatch {
    #[default]
    Unchanged,
    Clear,
    Set(String),
}

impl RemoteProjectPatch {
    fn is_unchanged(&self) -> bool {
        matches!(self, Self::Unchanged)
    }
}

impl Serialize for RemoteProjectPatch {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Set(id) => serializer.serialize_str(id),
            Self::Unchanged | Self::Clear => serializer.serialize_none(),
        }
    }
}

impl<'de> Deserialize<'de> for RemoteProjectPatch {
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(as = "Option<ConfirmGateTs>", optional)]
    pub confirm: Option<ConfirmGate>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(as = "Option<ConfirmGateTs>", optional)]
    pub confirm: Option<ConfirmGate>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(as = "Option<ConfirmGateTs>", optional)]
    pub confirm: Option<ConfirmGate>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(as = "Option<ConfirmGateTs>", optional)]
    pub confirm: Option<ConfirmGate>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(as = "Option<ConfirmGateTs>", optional)]
    pub confirm: Option<ConfirmGate>,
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
    Verifying,
    Reviewing,
    Passed,
    Fused,
    Accepted,
    Failed,
    Cancelled,
    NotRun,
}

impl CardExecState {
    pub(crate) fn project(self, verify: Option<VerifyState>) -> Self {
        match (self.persisted(), verify) {
            (Self::Running, Some(VerifyState::Running)) => Self::Verifying,
            (state, _) => state,
        }
    }

    pub(crate) fn persisted(self) -> Self {
        if self == Self::Verifying {
            Self::Running
        } else {
            self
        }
    }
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
    VerifyFailed,
    VerifyUntrusted,
    HarvestFindings,
    SeatConfirm,
    BudgetExceeded,
    CapacityExhausted,
    RecoveryDiverged,
    SandboxUnavailable,
    MergeConflict,
    ContractDrift,
    RaceInconclusive,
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
    AuthorizeExtraHeal,
    AcceptUnverified,
    SkipVerify,
    TrustAndRun,
    AcceptFindings,
    SwitchSeat,
    ConfirmSeat,
    RaiseBudget,
    WaitAndResume,
    RunWeakIsolation,
    UnlimitedThisRun,
    Mediate,
    EjectCard,
    RequeueWithNotice,
    AcceptDrift,
    PickWinner,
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
    // A server-side snapshot, never a pin supplied by IPC or persisted in pins_json.
    #[doc(hidden)]
    #[serde(skip)]
    #[ts(skip)]
    pub slot_seat_plan: Option<std::sync::Arc<crate::storage::repo::slot_seats::SlotSeatPlan>>,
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
    #[serde(default)]
    pub slot: Option<WorkflowSlot>,
    #[serde(default)]
    pub seat: Option<ExecutionSeat>,
    #[serde(default)]
    pub adjustments: Vec<RouteAdjustment>,
    pub role: Role,
    pub alias: String,
    pub effort: Effort,
    pub node: String,
    // V1.1 canvas and mock fixtures use a narrower handwritten route type.
    pub runner: RunnerKind,
    pub source: RouteSource,
    pub adjustment: Option<String>,
}

impl RouteEntryView {
    // V1.1 clients read a single notice. Routing and auditing only use the typed entries.
    pub(crate) fn project_legacy_adjustment(&mut self) {
        let notes: Vec<String> = self
            .adjustments
            .iter()
            .filter_map(|adjustment| {
                Some(match adjustment {
                    RouteAdjustment::CrossVendorFallback { to, .. } => {
                        format!("已按用户确认回落到 {} / {}", to.executable_id, to.alias_id)
                    }
                    RouteAdjustment::SharedTool { .. } => {
                        "同工具复用（独立审查建议改选不同模型）".into()
                    }
                    RouteAdjustment::RestrictedSeed { .. } => {
                        "Non-Git project: restricted seed sandbox".into()
                    }
                    RouteAdjustment::QuotaExhausted { .. } => {
                        "Provider rate limit: retry preserves the verification round.".into()
                    }
                    RouteAdjustment::EffortChanged { to, .. } => format!(
                        "已调整为 {} 推理强度",
                        crate::aliases::model::effort_id(*to)
                    ),
                    _ => return None,
                })
            })
            .collect();
        if !notes.is_empty() {
            self.adjustment = Some(notes.join("; "));
        }
    }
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
    pub budget: Option<RunBudgetReq>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub isolation: Option<RunIsolationReq>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(as = "Option<ConfirmGateTs>", optional)]
    pub confirm: Option<ConfirmGate>,
}

#[derive(Clone, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunIsolationReq {
    #[serde(default)]
    #[ts(type = "\"worktree\" | \"direct\"")]
    pub mode: arr_kernel_api::isolation::IsolationMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(type = "\"none\" | \"reflink\"", optional)]
    pub hydrate: Option<arr_kernel_api::isolation::Hydrate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub allow_repo_hooks: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(as = "Option<ConfirmGateTs>", optional)]
    pub confirm: Option<ConfirmGate>,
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
    pub request_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(as = "Option<ConfirmGateTs>", optional)]
    pub confirm: Option<ConfirmGate>,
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

impl OrchDecideReq {
    pub(crate) fn supplied_gate(&self) -> Result<Option<&ConfirmGate>, AppError> {
        let nested = self
            .options
            .as_ref()
            .and_then(|options| options.confirm.as_ref());
        if self.confirm.is_some() && nested.is_some() && self.confirm.as_ref() != nested {
            return Err(AppError::new(
                crate::error::ErrorCode::ConfirmDigestMismatch,
                "Conflicting confirmation gates",
            ));
        }
        Ok(self.confirm.as_ref().or(nested))
    }
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct OrchDecideOptions {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "budget_amount"
    )]
    #[ts(optional, type = "number")]
    pub new_max_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub effort_max: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(as = "Option<ConfirmGateTs>", optional)]
    pub confirm: Option<ConfirmGate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub entry_id: Option<String>,
}

// Export mirrors only: request deserialization and validation use the L1 types.
#[derive(Debug, PartialEq, Serialize, Deserialize, TS)]
#[ts(rename = "ConfirmGate")]
pub struct ConfirmGateTs {
    pub reason: ConfirmReasonTs,
    pub digest: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(rename = "ConfirmReason")]
pub enum ConfirmReasonTs {
    RemoteRedispatch,
    AcceptBlockingReview,
    SandboxMerge,
    OutOfScopeMerge,
    DiscardWorktree,
    PlacementConfirm,
    PolicyChange,
    ConsentChange,
    VerifyTrust,
    AcceptUnverified,
    HarvestFindings,
    UnverifiedSeat,
    UnsandboxedWrite,
    LegacyRefCleanup,
    TaskDispatch,
    BudgetOverride,
    MergeRollback,
    RunWeakIsolation,
    NetworkAccess,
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

#[derive(Clone, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalAuditListReq {
    #[ts(optional)]
    pub channel: Option<String>,
    #[ts(optional)]
    pub device_id: Option<String>,
    #[ts(optional)]
    pub tier: Option<String>,
    #[ts(optional)]
    pub outcome: Option<String>,
    #[ts(optional)]
    pub before_seq: Option<i64>,
    #[ts(optional)]
    pub limit: Option<u32>,
    #[ts(optional)]
    pub action: Option<String>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub slot: Option<Slot>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reviewer_slot: Option<Slot>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub verify_state: Option<VerifyState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub verify_round: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub verify_mode: Option<VerifyMode>,
    pub exec_state: CardExecState,
    #[serde(default)]
    #[ts(as = "Option<Vec<String>>")]
    #[ts(optional)]
    pub risk_flags: Vec<String>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub resolved_by_channel: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub resolved_by_device_id: Option<String>,
    pub rev: u64,
}

pub use arr_types::template::{SmdpConfig, SmdpLayer, SmdpMode};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SmdpView {
    pub mode: SmdpMode,
    pub level: Option<SmdpLayer>,
    pub layers: Vec<SmdpLayer>,
    pub family_count: u32,
    pub same_family: bool,
    pub reason: String,
    pub warnings: Vec<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SmdpIndependenceEvent {
    pub run_id: String,
    pub smdp: SmdpView,
}

/// `queuedDecisionCount` counts additional decisions waiting for activation, not the active pending decision.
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(type = "unknown", optional)]
    pub isolation: Option<serde_json::Value>,
    #[serde(default)]
    pub smdp: Option<SmdpView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub smdp_event: Option<SmdpIndependenceEvent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub verify_profile_id: Option<String>,
    pub state: OrchestrationState,
    pub resume_state: Option<OrchestrationState>,
    pub mode: RouteMode,
    pub execution: ExecutionMode,
    #[serde(default)]
    pub write_isolation: WriteIsolationMode,
    pub triage: Option<TriageView>,
    pub route: Vec<RouteEntryView>,
    #[serde(default)]
    pub route_adjustments: Vec<RouteAdjustment>,
    pub review: ReviewConfig,
    pub aliases_revision: String,
    pub steps: Vec<StepView>,
    pub task_cards: Vec<TaskCardView>,
    pub reviews: Vec<ReviewRoundView>,
    pub decisions: Vec<DecisionView>,
    // Additional decisions queued for activation; excludes the active pending decision.
    #[serde(default)]
    pub queued_decision_count: u32,
    pub summary_span_id: Option<String>,
    pub replan_count: u32,
    pub created_at: i64,
    pub updated_at: i64,
    pub ended_at: Option<i64>,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub rev: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub budget_v2: Option<crate::orchestrator::budget::BudgetSummary>,
}

pub use arr_types::WorkflowSlot as Slot;

pub(crate) fn slot_for_step(kind: StepKind) -> Slot {
    match kind {
        StepKind::Proposal | StepKind::R3Review => Slot::Planner,
        StepKind::Synthesis | StepKind::CardRevision => Slot::Synthesizer,
        StepKind::Execution => Slot::Executor,
        StepKind::Summary | StepKind::TriageReview => Slot::Controller,
        StepKind::R1Review | StepKind::R2Review => Slot::Reviewer,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum VerifyState {
    Pending,
    Running,
    Passed,
    Failed,
    Skipped,
    AdvisoryFailed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum VerifyMode {
    Required,
    Advisory,
    Skip,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VerifyProfileGetReq {
    pub project_id: String,
    pub run_id: Option<String>,
}

#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct VerifyProfileView {
    pub id: String,
    pub source: String,
    pub config_sha256: String,
    pub config_toml: String,
    pub trusted_at: Option<i64>,
    pub trusted_audit_seq: Option<i64>,
    pub suggestions: Vec<Vec<String>>,
}

/// The endpoint fixes the choice. Neither the tier nor the finding set is client input.
#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HarnessDecisionReq {
    pub run_id: String,
    pub decision_id: String,
    pub rev: u64,
    pub request_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(as = "Option<ConfirmGateTs>", optional)]
    pub confirm: Option<ConfirmGate>,
}

impl HarnessDecisionReq {
    pub fn decision(self, choice: DecisionChoiceKind) -> OrchDecideReq {
        OrchDecideReq {
            request_id: self.request_id,
            confirm: self.confirm,
            run_id: self.run_id,
            decision_id: self.decision_id,
            rev: self.rev,
            choice,
            options: None,
            note: None,
        }
    }
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CardVerifyOverrideReq {
    pub request_id: String,
    pub run_id: String,
    pub task_card_id: String,
    pub rev: u64,
    pub mode: VerifyMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(as = "Option<ConfirmGateTs>", optional)]
    pub confirm: Option<ConfirmGate>,
}

#[derive(Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CardVerificationsListReq {
    pub task_card_id: String,
    pub attempt: Option<u32>,
    pub round: Option<u32>,
}

#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CardVerificationView {
    pub id: String,
    pub task_card_id: String,
    pub attempt: u32,
    pub round: u32,
    pub profile_id: String,
    pub harvest_sha: Option<String>,
    pub check_id: String,
    pub level: Option<String>,
    pub status: String,
    pub exit_code: Option<i32>,
    pub duration_ms: Option<u64>,
    pub excerpt: Option<String>,
    pub full_artifact_id: Option<String>,
    pub started_at: i64,
    pub ended_at: Option<i64>,
}

#[derive(Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HarvestFindingsListReq {
    pub card_worktree_id: String,
}

#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HarvestFindingView {
    pub id: String,
    pub check_id: String,
    pub class: String,
    pub fingerprint: String,
    pub path: Option<String>,
    pub line: Option<u64>,
    pub resolution: String,
}

#[derive(Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CardWorktreesListReq {
    pub run_id: String,
    pub task_card_id: Option<String>,
}

#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CardWorktreeView {
    pub id: String,
    pub task_card_id: String,
    pub attempt: u32,
    pub state: String,
    pub relative_path: Option<String>,
    pub base_sha: String,
    pub harvest_sha: Option<String>,
    pub updated_at: i64,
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
    pub expected_outputs_digest: String,
    pub expected_target_head: String,
    pub expected_target_state: String,
    pub idempotency_key: String,
    #[ts(as = "ConfirmGateTs")]
    pub confirm: ConfirmGate,
    #[serde(default)]
    pub approved_out_of_scope_paths: Vec<String>,
    #[serde(default)]
    pub allow_remerge: bool,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SandboxMergePreviewReq {
    pub run_id: String,
    pub task_card_id: String,
    #[ts(optional)]
    pub attempt: Option<u32>,
    #[ts(optional)]
    pub target_worktree_id: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SandboxMergePreviewRes {
    pub outputs_digest: String,
    pub target_head: String,
    pub target_state: String,
    pub files: Vec<SandboxOutputView>,
    pub out_of_scope_paths: Vec<String>,
    pub non_overridable_paths: Vec<String>,
    pub already_applied: Option<MergeReceiptView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub interrupted_merge_id: Option<String>,
    #[ts(as = "ConfirmGateTs")]
    pub confirm: ConfirmGate,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SandboxMergeRecoverReq {
    pub merge_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(as = "Option<ConfirmGateTs>", optional)]
    pub confirm: Option<ConfirmGate>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MergeReceiptView {
    pub merge_id: String,
    pub merged_files: Vec<String>,
    pub target_path: String,
    pub commit_sha: Option<String>,
    pub forced_out_of_scope: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub post_merge_state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub shadow_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub rolled_back_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SandboxMergeRes {
    pub merged_files: Vec<String>,
    pub target_path: String,
    pub commit_sha: Option<String>,
    pub merge_id: String,
    pub replayed: bool,
    pub forced_out_of_scope: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub post_merge_state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub shadow_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub rolled_back_at: Option<i64>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(as = "Option<ConfirmGateTs>", optional)]
    pub confirm: Option<ConfirmGate>,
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
    pub template: WorkflowSaveTemplate,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowSaveTemplate {
    #[serde(flatten)]
    pub graph: crate::orchestrator::workflow::WorkflowTemplateSpec,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub smdp: Option<SmdpConfig>,
}

impl From<WorkflowTemplateDocument> for WorkflowSaveTemplate {
    fn from(doc: WorkflowTemplateDocument) -> Self {
        Self {
            graph: doc.graph,
            smdp: Some(doc.smdp),
        }
    }
}

/// Persist the module policy alongside the graph without changing the graph
/// compiler's input or breaking legacy Rust template constructors.
#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowTemplateDocument {
    #[serde(flatten)]
    pub graph: crate::orchestrator::workflow::WorkflowTemplateSpec,
    #[serde(default)]
    pub smdp: SmdpConfig,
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

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub enum StaleState {
    Resolved,
    Superseded,
    Pending,
    Missing,
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub enum StalePath {
    Desktop,
    Lan,
    Tailnet,
    Relay,
    System,
}

#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DecisionStaleDetail {
    #[ts(type = "'resolved' | 'superseded' | 'pending' | 'missing'")]
    pub state: StaleState,
    pub current_rev: u64,
    #[ts(type = "'desktop' | 'companion_direct' | 'companion_relay' | 'system' | null")]
    pub actor_channel: Option<arr_kernel_api::Channel>,
    pub actor_device_id: Option<String>,
    pub actor_device_name: Option<String>,
    pub actor_device_revoked: bool,
    #[ts(type = "'desktop' | 'lan' | 'tailnet' | 'relay' | 'system' | null")]
    pub actor_path: Option<StalePath>,
    pub resolved_at: Option<i64>,
    pub choice: Option<String>,
}

fn budget_amount<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<u64>, D::Error> {
    safe_tokens(d).map(Some)
}

fn safe_tokens<'de, D: serde::Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
    let n = f64::deserialize(d)?;
    if !(0.0..=9_007_199_254_740_991.0).contains(&n) || n.fract() != 0.0 {
        return Err(serde::de::Error::custom(
            "Expected a nonnegative safe integer",
        ));
    }
    Ok(n as u64)
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunBudgetReq {
    #[serde(deserialize_with = "safe_tokens")]
    #[ts(type = "number")]
    pub max_tokens: u64,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MergeRollbackReq {
    pub merge_id: String,
    pub expected_post_merge_state: String,
    pub idempotency_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(as = "Option<ConfirmGateTs>", optional)]
    pub confirm: Option<ConfirmGate>,
}

pub use arr_ccp::wire::InboxListResult;

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InboxListReq {
    pub segment: arr_ccp::wire::InboxSegment,
}

#[derive(Clone, Copy, Serialize, Deserialize, TS, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CompanionAwakeReason {
    ActiveSession,
    RunningTask,
    Pinned,
}

#[derive(Clone, Serialize, Deserialize, TS, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CompanionPairingStatus {
    pub pairing_id: String,
    pub expires_at: i64,
    pub sas: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CompanionStatus {
    pub gateway_enabled: bool,
    pub tailnet_wss_enabled: bool,
    pub keep_awake_pinned: bool,
    pub listen_port: Option<u16>,
    pub relay_enabled: bool,
    pub relay_kind: Option<String>,
    pub relay_url: Option<String>,
    pub relay_consented_at: Option<i64>,
    pub vapid_public_key: Option<String>,
    pub lan_available: bool,
    pub tailnet_available: bool,
    pub relay_connected: bool,
    pub keep_awake_reason: Option<CompanionAwakeReason>,
    pub session_count: usize,
    pub pending_count: usize,
    pub pairing: Option<CompanionPairingStatus>,
    pub paired_device_count: usize,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompanionGatewaySetReq {
    pub enabled: bool,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompanionSettingsSetReq {
    pub tailnet_wss_enabled: bool,
    pub keep_awake_pinned: bool,
    pub listen_port: Option<u16>,
    pub relay_enabled: bool,
    pub relay_kind: Option<String>,
    pub relay_url: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub relay_consent: Option<bool>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CompanionPairBeginRes {
    pub pairing_id: String,
    pub qr_payload: String,
    pub expires_at: i64,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompanionPairConfirmReq {
    pub pairing_id: String,
    pub sas_matches: bool,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompanionDeviceUpdateReq {
    pub device_id: String,
    pub scopes: Vec<String>,
    pub tier_max: arr_ccp::wire::DeviceTier,
    pub grants: Vec<String>,
    pub allow_task_dispatch: bool,
    #[serde(deserialize_with = "safe_tokens")]
    #[ts(type = "number")]
    pub max_task_budget_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub require_webauthn_t2: Option<bool>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompanionRevokeReq {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub device_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub all: Option<bool>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CompanionSessionInfo {
    pub id: String,
    pub device_id: String,
    pub path: String,
    pub created_at: i64,
    pub last_request_at: i64,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OrchWaitAndResumeReq {
    pub request_id: String,
    pub run_id: String,
}

pub const RUN_EVENTS_PAGE_MAX: u32 = 200;

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunEventsPageReq {
    pub run_id: String,
    #[serde(default)]
    #[ts(type = "number")]
    pub after_seq: i64,
    pub limit: u32,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RunEventView {
    #[ts(type = "number")]
    pub seq: i64,
    pub kind: String,
    #[ts(type = "number")]
    pub schema_version: i64,
    pub created_at: i64,
    #[ts(type = "Record<string, unknown>")]
    pub summary: serde_json::Value,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RunEventsPageRes {
    pub items: Vec<RunEventView>,
    #[ts(type = "number")]
    pub next_seq: i64,
    pub has_more: bool,
}

/// File stem in the local eval-reports directory. Defaults to "latest".
#[derive(Clone, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvalReportReadReq {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub report_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvalMetrics {
    pub engine_known: bool,
    pub pass_rate: Option<f64>,
    pub completed_runs: u32,
    pub passed_runs: u32,
    pub review_rounds: u32,
    pub decisions: u32,
    pub usage_events: u32,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub total_tokens: u64,
    pub cost_micros: u64,
    pub elapsed_ms: Option<u64>,
    pub event_kinds: std::collections::BTreeMap<String, u32>,
    pub unknown_event_kinds: std::collections::BTreeMap<String, u32>,
    pub unknown_row_types: std::collections::BTreeMap<String, u32>,
    pub newer_schema_events: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct EvalReportView {
    pub report_id: String,
    pub comparison_set_version: Option<String>,
    pub a: EvalMetrics,
    pub b: Option<EvalMetrics>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MergeQueueGetReq {
    pub project_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_worktree_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cursor: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MergeQueueApplyReq {
    pub queue_id: String,
    pub batch_id: String,
    pub expected_batch_digest: String,
    pub expected_target_head: String,
    pub expected_target_state: String,
    pub idempotency_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub approved_out_of_scope_paths: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(as = "Option<ConfirmGateTs>", optional)]
    pub confirm: Option<ConfirmGate>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MergeQueueView {
    pub queue_id: Option<String>,
    pub entries: Vec<MergeQueueEntryView>,
    pub ready_batch: Option<MergeReadyBatch>,
    pub last_bisection: Option<MergeBisectionView>,
    pub interrupted_merge_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MergeQueueEntryView {
    pub entry_id: String,
    pub run_id: String,
    pub task_card_id: String,
    pub attempt: u32,
    pub seq: u64,
    pub integration_pos: Option<u32>,
    pub state: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MergeBisectionView {
    pub result: String,
    pub culprit_entry_id: Option<String>,
    pub partner_entry_id: Option<String>,
    pub fallback: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MergeReadyBatch {
    pub batch_id: String,
    pub batch_digest: String,
    pub target_head: String,
    pub target_state: String,
    pub files: Vec<MergeBatchFile>,
    pub next_cursor: Option<String>,
    pub out_of_scope_paths: Vec<String>,
    #[ts(as = "ConfirmGateTs")]
    pub confirm: ConfirmGate,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MergeBatchFile {
    pub path: String,
    pub change: String,
    pub sha256: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MergeBatchReceipt {
    pub batch_id: String,
    pub applied: Vec<MergeAppliedEntry>,
    pub shadow_ref: String,
    pub target_head_after: String,
    pub post_merge_state: String,
    pub message: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MergeAppliedEntry {
    pub entry_id: String,
    pub merge_id: String,
}

pub use crate::orchestrator::race::RaceSpec as RaceSpecDto;

#[derive(Clone, Copy, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BudgetLimitsV2 {
    pub v: u8,
    #[serde(deserialize_with = "safe_tokens")]
    #[ts(type = "number")]
    pub max_tokens: u64,
    #[serde(deserialize_with = "safe_tokens")]
    #[ts(type = "number")]
    pub max_cost_micros: u64,
    pub warn_ratio: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AdversarialSpec {
    pub enabled: bool,
    #[serde(default = "default_tests_dir")]
    pub tests_dir: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub check_id: Option<String>,
}

fn default_tests_dir() -> String {
    ".kordox/race/tests".into()
}

impl Default for AdversarialSpec {
    fn default() -> Self {
        Self {
            enabled: false,
            tests_dir: default_tests_dir(),
            check_id: None,
        }
    }
}

#[derive(Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct RaceStartReq {
    pub spec: RaceSpecDto,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RaceStarted {
    pub run_id: String,
    pub workflow_id: String,
    pub seats: Vec<arr_ccp::wire::StartedSeat>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RaceRefresh {
    pub provider: String,
    pub minute: u16,
}

#[derive(Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RaceScheduleListReq {
    pub project_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RaceScheduleUpsertReq {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub id: Option<String>,
    pub project_id: String,
    pub spec: RaceSpecDto,
    // Monday is bit zero; the day belongs to the start of the window.
    pub days_mask: u8,
    pub window_start_min: u16,
    pub window_end_min: u16,
    pub time_zone: String,
    pub refresh: Vec<RaceRefresh>,
    pub budget: BudgetLimitsV2,
}

#[derive(Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RaceScheduleConsentReq {
    pub id: String,
    pub expected_digest: String,
}

#[derive(Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RaceScheduleSetStateReq {
    pub id: String,
    #[ts(type = "\"active\" | \"paused\" | \"retired\"")]
    pub state: String,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RaceScheduleView {
    pub id: String,
    pub project_id: String,
    pub spec: RaceSpecDto,
    pub days_mask: u8,
    pub window_start_min: u16,
    pub window_end_min: u16,
    pub time_zone: String,
    pub refresh: Vec<RaceRefresh>,
    pub budget: BudgetLimitsV2,
    pub schedule_digest: String,
    pub consented_digest: Option<String>,
    pub consent_audit_seq: Option<i64>,
    #[ts(type = "\"draft\" | \"active\" | \"paused\" | \"retired\"")]
    pub state: String,
    pub next_fire_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
    #[ts(type = "\"available\" | \"unavailable\"")]
    pub keep_awake: String,
}

#[derive(Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RaceScheduleFiresReq {
    pub schedule_id: String,
    #[ts(optional)]
    pub cursor: Option<String>,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RaceScheduleFireView {
    pub schedule_id: String,
    pub window_key: String,
    pub schedule_digest: String,
    pub run_id: Option<String>,
    #[ts(
        type = "\"claimed\" | \"fired\" | \"missed\" | \"skipped_budget\" | \"skipped_consent\" | \"window_too_short\""
    )]
    pub state: String,
    pub created_at: i64,
    pub fired_at: Option<i64>,
}

#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RaceScheduleFiresRes {
    pub items: Vec<RaceScheduleFireView>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RoutingSuggestionAcceptReq {
    pub run_id: String,
    pub slot: WorkflowSlot,
    pub seat: arr_types::SeatRef,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RoutingSuggestionAccepted {
    pub run_id: String,
    pub slot: WorkflowSlot,
    pub seat: arr_types::SeatRef,
    pub applies_to_steps: Vec<String>,
}

pub use arr_ccp::wire::{MemoryCandidateKind, MemoryCandidateView, MemoryScope, MemorySyncState};

#[derive(Debug, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryCandidatesListReq {
    pub project_id: String,
    #[ts(optional)]
    pub cursor: Option<String>,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MemoryCaptureFailureView {
    pub capture_id: String,
    pub run_id: String,
    pub failure: String,
    pub updated_at: i64,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MemoryCandidatesPage {
    pub available: bool,
    pub items: Vec<MemoryCandidateView>,
    pub failed_captures: Vec<MemoryCaptureFailureView>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryCandidateResolveReq {
    pub candidate_id: String,
    pub scope: MemoryScope,
    pub request_id: String,
}

#[derive(Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MemoryResolveReceipt {
    pub candidate_id: String,
    pub resolution: MemoryScope,
    pub item_id: Option<String>,
    pub sync_state: Option<MemorySyncState>,
}

#[derive(Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum MemoryItemState {
    Active,
    Retired,
}

#[derive(Debug, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryItemsListReq {
    pub project_id: String,
    #[ts(optional)]
    pub state: Option<MemoryItemState>,
    #[ts(optional)]
    pub cursor: Option<String>,
}

#[derive(Debug, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryItemReq {
    pub item_id: String,
}

#[derive(Debug, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryRetireSuggestionsReq {
    pub project_id: String,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MemoryItemView {
    pub item_id: String,
    pub project_id: String,
    pub rule_id: String,
    pub candidate_id: Option<String>,
    pub title: Option<String>,
    pub kind: MemoryCandidateKind,
    pub scope_prefix: String,
    pub file_path: String,
    pub content_sha256: String,
    pub sync_state: MemorySyncState,
    pub synced_at: Option<i64>,
    pub state: MemoryItemState,
    pub hit_count: u64,
    pub last_hit_at: Option<i64>,
    pub retire_suggested_at: Option<i64>,
    pub retired_at: Option<i64>,
    pub created_at: i64,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum MemoryBlockState {
    Ok,
    ManuallyEdited,
    RulesUnavailable,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MemoryBlockView {
    pub file: String,
    pub state: MemoryBlockState,
    pub evicted: Vec<String>,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MemoryItemsPage {
    pub items: Vec<MemoryItemView>,
    pub blocks: Vec<MemoryBlockView>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MemoryRetireReceipt {
    pub item_id: String,
    pub file_kept: bool,
}
