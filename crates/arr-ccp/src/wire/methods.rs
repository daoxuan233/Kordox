use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

use super::{check, MethodParams};

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebAuthnAssertion {
    pub cred_id: String,
    pub nonce: String,
    pub authenticator_data: String,
    #[serde(rename = "clientDataJSON")]
    pub client_data_json: String,
    pub signature: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthEnvelope {
    #[serde(with = "check::request_id")]
    #[ts(as = "String")]
    pub request_id: String,
    #[serde(with = "check::signed")]
    #[ts(type = "number")]
    pub ts: i64,
    pub sig: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub webauthn: Option<WebAuthnAssertion>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub confirm_code: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConfirmGate {
    pub reason: String,
    pub digest: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum DeviceTier {
    T0,
    T1,
    T2,
    T3Guarded,
    T3Full,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CompanionDevice {
    pub display_name: String,
    pub tier_max: DeviceTier,
    pub scopes: Vec<String>,
    pub allow_task_dispatch: bool,
    #[serde(with = "check::unsigned")]
    #[ts(type = "number")]
    pub max_task_budget_tokens: u64,
    pub grants: Vec<String>,
    pub webauthn_registered: bool,
    #[serde(with = "check::enabled")]
    #[ts(type = "true")]
    pub require_webauthn_t2: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CompanionFeatures {
    pub relay: bool,
    #[serde(with = "check::disabled")]
    #[ts(type = "false")]
    pub k1: bool,
    #[serde(with = "check::disabled")]
    #[ts(type = "false")]
    pub k2: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PathCandidate {
    pub proto: String,
    pub url: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum InboxSegment {
    All,
    Decide,
    Merge,
    PcOnly,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct InboxCard {
    pub run_id: String,
    pub segment: InboxSegment,
    pub queued_behind: u32,
    pub external_approval_only: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct InboxEvent {
    #[serde(with = "check::unsigned")]
    #[ts(type = "number")]
    pub seq: u64,
    pub kind: String,
    pub project_id: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub run_id: Option<String>,
    #[ts(type = "unknown")]
    pub summary: Value,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PathsChanged {
    #[serde(with = "check::unsigned")]
    #[ts(type = "number")]
    pub epoch: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionClosing {
    pub reason: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PreviewFile {
    pub path: String,
    pub in_scope: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSummary {
    pub project_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub session_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AckPriorRemoteJob {
    pub remote_job_id: String,
    pub prior_summary_digest: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RaceSeat {
    pub seat_id: String,
    pub model: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct StartedSeat {
    pub seat_id: String,
    pub worktree_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PushKeys {
    pub p256dh: String,
    pub auth: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PushSubscription {
    #[serde(with = "check::endpoint")]
    #[ts(as = "String")]
    pub endpoint: String,
    pub keys: PushKeys,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OrchStartTask {
    pub project_id: String,
    #[serde(deserialize_with = "check::nullable")]
    pub session_id: Option<String>,
    #[serde(deserialize_with = "check::nullable")]
    pub template_id: Option<String>,
    pub prompt: String,
    pub refs: Vec<String>,
    #[serde(with = "check::unsigned")]
    #[ts(type = "number")]
    pub max_budget_tokens: u64,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub confirm: Option<ConfirmGate>,
    pub auth: AuthEnvelope,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OrchStartRace {
    pub project_id: String,
    #[serde(deserialize_with = "check::nullable")]
    pub session_id: Option<String>,
    #[serde(deserialize_with = "check::nullable")]
    pub template_id: Option<String>,
    pub prompt: String,
    pub refs: Vec<String>,
    #[serde(with = "check::unsigned")]
    #[ts(type = "number")]
    pub max_budget_tokens: u64,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub confirm: Option<ConfirmGate>,
    pub auth: AuthEnvelope,
    #[serde(with = "check::seats")]
    #[ts(as = "Vec<RaceSeat>")]
    pub seats: Vec<RaceSeat>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(tag = "mode", rename_all = "snake_case", deny_unknown_fields)]
pub enum OrchStartParams {
    PlanOnly(OrchStartTask),
    SandboxWrite(OrchStartTask),
    Race(OrchStartRace),
    Direct(OrchStartTask),
}

impl OrchStartParams {
    pub const fn tier(&self) -> MethodTier {
        match self {
            Self::PlanOnly(_) => MethodTier::T1,
            Self::SandboxWrite(_) | Self::Race(_) => MethodTier::T2,
            Self::Direct(_) => MethodTier::T3,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum Independence {
    Low,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompanionHelloParams {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "check::optional_unsigned"
    )]
    #[ts(optional, type = "number")]
    pub after_seq: Option<u64>,
    pub client_version: String,
    pub features: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CompanionHelloResult {
    pub session_id: String,
    #[serde(with = "check::signed")]
    #[ts(type = "number")]
    pub server_time: i64,
    #[serde(with = "check::unsigned")]
    #[ts(type = "number")]
    pub max_seq: u64,
    pub gap: bool,
    pub device: CompanionDevice,
    pub features: CompanionFeatures,
    pub limits: std::collections::BTreeMap<String, u32>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(type = "Record<string, never>")]
pub struct CompanionPathsParams {}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CompanionPathsResult {
    pub candidates: Vec<PathCandidate>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InboxListParams {
    pub segment: InboxSegment,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub project_ids: Option<Vec<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "check::optional_unsigned"
    )]
    #[ts(optional, type = "number")]
    pub after_seq: Option<u64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub cursor: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct InboxListResult {
    pub cards: Vec<InboxCard>,
    #[serde(deserialize_with = "check::nullable")]
    pub next_cursor: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InboxSubscribeParams {
    #[serde(with = "check::unsigned")]
    #[ts(type = "number")]
    pub after_seq: u64,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub project_ids: Option<Vec<String>>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct InboxSubscribeResult {
    pub gap: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvidenceGetParams {
    pub run_id: String,
    pub task_card_id: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub attempt: Option<u32>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub batch_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceGetResult {
    #[serde(deserialize_with = "check::nullable")]
    pub evidence_report: Option<EvidenceReportView>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceReportView {
    pub schema: String,
    pub bundle_sha256: String,
    pub integration_commit: String,
    pub summary: EvidenceSummary,
    pub report_state: ReportState,
    #[serde(deserialize_with = "check::nullable")]
    pub markdown: Option<String>,
    pub markdown_truncated: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceSummary {
    pub verifier: VerifierSummary,
    #[serde(deserialize_with = "check::nullable")]
    pub adversarial: Option<AdversarialSummary>,
    pub ledger: u32,
    pub open_findings: u32,
    #[serde(deserialize_with = "check::nullable")]
    pub contract_changes: Option<u32>,
    pub mutation: MutationState,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
pub struct VerifierSummary {
    pub passed: u32,
    pub total: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
pub struct AdversarialSummary {
    pub valid: u32,
    pub passed: u32,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum ReportState {
    Enabled,
    Disabled,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum MutationState {
    Disabled,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MergePreviewParams {
    pub run_id: String,
    pub task_card_id: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub attempt: Option<u32>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub target_worktree_id: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub cursor: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub batch_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MergePreviewResult {
    pub outputs_digest: String,
    pub target_head: String,
    pub target_state: String,
    pub files: Vec<PreviewFile>,
    #[serde(deserialize_with = "check::nullable")]
    pub next_cursor: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(type = "Record<string, never>")]
pub struct ProjectListParams {}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProjectListResult {
    pub projects: Vec<ProjectSummary>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectFilesSearchParams {
    pub project_id: String,
    #[serde(with = "check::query")]
    #[ts(as = "String")]
    pub query: String,
    #[serde(with = "check::limit")]
    #[ts(as = "u32")]
    pub limit: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFilesSearchResult {
    pub paths: Vec<String>,
    pub truncated: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionListParams {
    pub project_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionListResult {
    pub sessions: Vec<SessionSummary>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunStartParams {
    pub project_id: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub session_id: Option<String>,
    #[serde(with = "check::prompt")]
    #[ts(as = "String")]
    pub prompt: String,
    #[serde(with = "check::refs")]
    #[ts(as = "Vec<String>")]
    pub refs: Vec<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub target: Option<String>,
    pub auth: AuthEnvelope,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RunStartResult {
    pub run_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct OrchStartResult {
    pub run_id: String,
    pub seats: Vec<StartedSeat>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub independence: Option<Independence>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunStopParams {
    pub run_id: String,
    pub expected_state: String,
    pub auth: AuthEnvelope,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(type = "Record<string, never>")]
pub struct RunStopResult {}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionResolveParams {
    pub run_id: String,
    pub decision_id: String,
    #[serde(with = "check::unsigned")]
    #[ts(type = "number")]
    pub expected_rev: u64,
    pub choice: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub note: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub ack_prior_remote_job: Option<AckPriorRemoteJob>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub confirm: Option<ConfirmGate>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "check::optional_unsigned"
    )]
    #[ts(optional, type = "number")]
    pub new_max_tokens: Option<u64>,
    pub auth: AuthEnvelope,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(type = "Record<string, never>")]
pub struct DecisionResolveResult {}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MergeApplyParams {
    pub run_id: String,
    pub task_card_id: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub attempt: Option<u32>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub target_worktree_id: Option<String>,
    pub expected_outputs_digest: String,
    pub expected_target_head: String,
    pub expected_target_state: String,
    pub approved_out_of_scope_paths: Vec<String>,
    pub allow_remerge: bool,
    pub idempotency_key: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub confirm: Option<ConfirmGate>,
    pub auth: AuthEnvelope,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MergeApplyResult {
    pub merge_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MergeRollbackParams {
    pub merge_id: String,
    pub expected_post_merge_state: String,
    pub idempotency_key: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub confirm: Option<ConfirmGate>,
    pub auth: AuthEnvelope,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(type = "Record<string, never>")]
pub struct MergeRollbackResult {}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorktreeDiscardParams {
    pub worktree_id: String,
    pub snapshot: bool,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub confirm: Option<ConfirmGate>,
    pub auth: AuthEnvelope,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(type = "Record<string, never>")]
pub struct WorktreeDiscardResult {}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PushRegisterParams {
    #[serde(deserialize_with = "check::nullable")]
    pub subscription: Option<PushSubscription>,
    pub auth: AuthEnvelope,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(type = "Record<string, never>")]
pub struct PushRegisterResult {}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeviceSelfRevokeParams {
    pub auth: AuthEnvelope,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(type = "Record<string, never>")]
pub struct DeviceSelfRevokeResult {}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(type = "Record<string, never>")]
pub struct CompanionPingParams {}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(type = "Record<string, never>")]
pub struct CompanionPingResult {}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeviceWebauthnRegisterParams {
    pub cred_id: String,
    pub public_key_spki: String,
    pub alg: i32,
    pub transports: Vec<String>,
    pub auth: AuthEnvelope,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(type = "Record<string, never>")]
pub struct DeviceWebauthnRegisterResult {}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MergeQueueGetParams {
    pub project_id: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub target_worktree_id: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub cursor: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MergeQueueGetResult {
    #[serde(deserialize_with = "check::nullable")]
    pub queue_id: Option<String>,
    pub entries: Vec<MergeQueueEntryView>,
    #[serde(deserialize_with = "check::nullable")]
    pub ready_batch: Option<MergeReadyBatch>,
    #[serde(deserialize_with = "check::nullable")]
    pub last_bisection: Option<MergeBisectionView>,
    #[serde(deserialize_with = "check::nullable")]
    pub interrupted_merge_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MergeQueueEntryView {
    pub entry_id: String,
    pub run_id: String,
    pub task_card_id: String,
    pub attempt: u32,
    #[serde(with = "check::unsigned")]
    #[ts(type = "number")]
    pub seq: u64,
    #[serde(deserialize_with = "check::nullable")]
    pub integration_pos: Option<u32>,
    pub state: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MergeBisectionView {
    pub result: String,
    #[serde(deserialize_with = "check::nullable")]
    pub culprit_entry_id: Option<String>,
    #[serde(deserialize_with = "check::nullable")]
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
    #[serde(deserialize_with = "check::nullable")]
    pub next_cursor: Option<String>,
    pub out_of_scope_paths: Vec<String>,
    pub confirm: ConfirmGate,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MergeBatchFile {
    pub path: String,
    pub change: String,
    #[serde(deserialize_with = "check::nullable")]
    pub sha256: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MergeQueueApplyParams {
    pub queue_id: String,
    pub batch_id: String,
    pub expected_batch_digest: String,
    pub expected_target_head: String,
    pub expected_target_state: String,
    pub idempotency_key: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub approved_out_of_scope_paths: Option<Vec<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub confirm: Option<ConfirmGate>,
    pub auth: AuthEnvelope,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MergeQueueApplyResult {
    pub batch_id: String,
    pub applied: Vec<MergeAppliedEntry>,
    pub shadow_ref: String,
    pub target_head_after: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MergeAppliedEntry {
    pub entry_id: String,
    pub merge_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RaceReportGetParams {
    pub run_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RaceReportGetResult {
    #[serde(deserialize_with = "check::nullable")]
    pub report: Option<RaceReportView>,
    pub report_state: ReportState,
    #[serde(deserialize_with = "check::nullable")]
    pub share_text: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RaceReportView {
    pub schema: String,
    pub date: String,
    #[serde(deserialize_with = "check::nullable")]
    pub window: Option<RaceReportWindow>,
    pub outcome: RaceOutcome,
    pub window_ended: bool,
    pub seats: Vec<RaceReportSeat>,
    pub tests: RaceReportTests,
    pub adversarial_insufficient: bool,
    #[serde(deserialize_with = "check::nullable")]
    pub winner: Option<RaceReportWinner>,
    #[serde(deserialize_with = "check::nullable")]
    pub evidence: Option<RaceReportEvidence>,
    #[serde(default)]
    pub truncated: bool,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum RaceOutcome {
    Winner,
    Inconclusive,
    Stopped,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RaceReportWindow {
    pub schedule_id: String,
    pub window_key: String,
    #[serde(with = "check::signed")]
    #[ts(type = "number")]
    pub window_end_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RaceReportSeat {
    pub seat_id: String,
    pub family: String,
    pub provider: String,
    #[serde(deserialize_with = "check::nullable")]
    pub effort: Option<String>,
    pub gate: String,
    #[serde(deserialize_with = "check::nullable")]
    pub score_permille: Option<u32>,
    #[serde(deserialize_with = "check::nullable")]
    pub valid_opponent_tests: Option<u32>,
    #[serde(deserialize_with = "check::nullable")]
    pub diff_lines: Option<u32>,
    #[serde(with = "check::nullable_unsigned")]
    #[ts(type = "number | null")]
    pub cost_tokens: Option<u64>,
    #[serde(with = "check::nullable_unsigned")]
    #[ts(type = "number | null")]
    pub duration_ms: Option<u64>,
    #[serde(deserialize_with = "check::nullable")]
    pub rank: Option<u32>,
    pub won: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
pub struct RaceReportTests {
    pub valid: u32,
    pub flaky: u32,
    pub invalid: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RaceReportWinner {
    pub entry_id: String,
    #[serde(deserialize_with = "check::nullable")]
    pub queue_entry_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RaceReportEvidence {
    pub bundle_sha256: String,
    pub batch_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryCandidatesListParams {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub project_id: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub cursor: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MemoryCandidatesListResult {
    pub available: bool,
    pub items: Vec<MemoryCandidateView>,
    #[serde(deserialize_with = "check::nullable")]
    pub next_cursor: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MemoryCandidateView {
    pub candidate_id: String,
    pub project_id: String,
    pub capture_id: String,
    pub kind: MemoryCandidateKind,
    pub title: String,
    pub rationale: String,
    pub path_prefix: String,
    pub payload: std::collections::BTreeMap<String, String>,
    pub payload_sha256: String,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum MemoryCandidateKind {
    RegressionTest,
    AstGrepRule,
    SoftRule,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryCandidateResolveParams {
    pub candidate_id: String,
    pub scope: MemoryScope,
    pub idempotency_key: String,
    pub auth: AuthEnvelope,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum MemoryScope {
    Dir,
    Repo,
    None,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MemoryCandidateResolveResult {
    pub candidate_id: String,
    pub resolution: MemoryScope,
    #[serde(deserialize_with = "check::nullable")]
    pub item_id: Option<String>,
    #[serde(deserialize_with = "check::nullable")]
    pub sync_state: Option<MemorySyncState>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum MemorySyncState {
    PendingSync,
    Synced,
    Conflict,
}

/// Conditional entries describe a policy, not a pre-authorized fixed tier.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MethodTier {
    T0,
    T1,
    T2,
    T3,
    OrchMode,
    DecisionChoice,
    MergeScope,
}

#[derive(Clone, Copy, Debug)]
pub struct Method {
    pub name: &'static str,
    pub tier: MethodTier,
}

macro_rules! method_table {
    ($(($name:literal, $tier:ident, $params:ty, $result:ty)),+ $(,)?) => {
        pub const METHODS: &[Method] = &[$(Method { name: $name, tier: MethodTier::$tier }),+];
        $(impl MethodParams for $params {
            const NAME: &'static str = $name;
            type Result = $result;
        })+
    };
}

method_table!(
    (
        "companion.hello",
        T0,
        CompanionHelloParams,
        CompanionHelloResult
    ),
    (
        "companion.paths",
        T0,
        CompanionPathsParams,
        CompanionPathsResult
    ),
    ("inbox.list", T0, InboxListParams, InboxListResult),
    (
        "inbox.subscribe",
        T0,
        InboxSubscribeParams,
        InboxSubscribeResult
    ),
    ("evidence.get", T0, EvidenceGetParams, EvidenceGetResult),
    ("merge.preview", T0, MergePreviewParams, MergePreviewResult),
    ("project.list", T0, ProjectListParams, ProjectListResult),
    (
        "project.files.search",
        T0,
        ProjectFilesSearchParams,
        ProjectFilesSearchResult
    ),
    ("session.list", T0, SessionListParams, SessionListResult),
    ("run.start", T1, RunStartParams, RunStartResult),
    ("orch.start", OrchMode, OrchStartParams, OrchStartResult),
    ("run.stop", T1, RunStopParams, RunStopResult),
    (
        "decision.resolve",
        DecisionChoice,
        DecisionResolveParams,
        DecisionResolveResult
    ),
    (
        "merge.apply",
        MergeScope,
        MergeApplyParams,
        MergeApplyResult
    ),
    (
        "merge.rollback",
        T2,
        MergeRollbackParams,
        MergeRollbackResult
    ),
    (
        "worktree.discard",
        T3,
        WorktreeDiscardParams,
        WorktreeDiscardResult
    ),
    ("push.register", T1, PushRegisterParams, PushRegisterResult),
    (
        "device.self_revoke",
        T1,
        DeviceSelfRevokeParams,
        DeviceSelfRevokeResult
    ),
    (
        "companion.ping",
        T0,
        CompanionPingParams,
        CompanionPingResult
    ),
    (
        "device.webauthn_register",
        T1,
        DeviceWebauthnRegisterParams,
        DeviceWebauthnRegisterResult
    ),
    (
        "merge.queue.get",
        T0,
        MergeQueueGetParams,
        MergeQueueGetResult
    ),
    (
        "merge.queue.apply",
        MergeScope,
        MergeQueueApplyParams,
        MergeQueueApplyResult
    ),
    (
        "race.report.get",
        T0,
        RaceReportGetParams,
        RaceReportGetResult
    ),
    (
        "memory.candidates.list",
        T0,
        MemoryCandidatesListParams,
        MemoryCandidatesListResult
    ),
    (
        "memory.candidate.resolve",
        T1,
        MemoryCandidateResolveParams,
        MemoryCandidateResolveResult
    ),
);
