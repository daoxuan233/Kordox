use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

use crate::wire::check;

// One list binds each business code to exactly its own detail shape.
macro_rules! business_errors {
    ($( $code:ident $(($detail:ty))? ),+ $(,)?) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
        #[serde(rename_all = "SCREAMING_SNAKE_CASE")]
        pub enum CcpErrorCode { $( $code ),+ }
        #[derive(Clone, Debug, Serialize, Deserialize, TS)]
        #[serde(tag = "code", content = "detail", rename_all = "SCREAMING_SNAKE_CASE")]
        pub enum CcpErrorData { $( $code $(($detail))? ),+ }
    };
}

business_errors!(
    ProtocolVersion(ProtocolVersionDetail),
    DeviceNotProvisioned,
    DeviceRevoked(DeviceRevokedDetail),
    SessionExpired(SessionExpiredDetail),
    SignatureInvalid,
    RequestExpired,
    RequestReplayed,
    ConfirmationRequired(ConfirmationRequiredDetail),
    GuardForbidden(GuardForbiddenDetail),
    DecisionStale(DecisionStaleDetail),
    RunStateStale(RunStateStaleDetail),
    IdempotencyConflict,
    RollbackTargetDrifted(RollbackTargetDriftedDetail),
    ShadowMissing(ShadowMissingDetail),
    WebauthnAlgUnsupported,
    RateLimited(RateLimitedDetail),
);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
pub enum GuardForbiddenReason {
    ExternalApprovalOnlyForbidden,
    DeviceRevoked,
    OutsideProjectScope,
    TierExceeded,
    MissingCapability,
    WebAuthnRequired,
    ProjectRequired,
    DesktopOnly,
    TaskDispatchDisabled,
    BudgetCapExceeded,
    WebAuthnChallengeMismatch,
    WebAuthnCounterRegressed,
    ConfirmCodeMismatch,
    RollbackWindowClosed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum SessionExpiredReason {
    Idle,
    MaxAge,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum DecisionState {
    Resolved,
    Superseded,
    Pending,
    Missing,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ActorChannel {
    Desktop,
    CompanionDirect,
    CompanionRelay,
    System,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ActorPath {
    Desktop,
    Lan,
    Tailnet,
    Relay,
    System,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProtocolVersionDetail {
    #[serde(with = "check::supported")]
    #[ts(type = "[1]")]
    pub supported: [u8; 1],
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DeviceRevokedDetail {
    #[serde(with = "check::signed")]
    #[ts(type = "number")]
    pub revoked_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionExpiredDetail {
    pub reason: SessionExpiredReason,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GuardForbiddenDetail {
    pub reason: GuardForbiddenReason,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DecisionStaleDetail {
    pub state: DecisionState,
    #[serde(with = "check::unsigned")]
    #[ts(type = "number")]
    pub current_rev: u64,
    #[serde(deserialize_with = "check::nullable")]
    pub actor_channel: Option<ActorChannel>,
    #[serde(deserialize_with = "check::nullable")]
    pub actor_device_id: Option<String>,
    #[serde(deserialize_with = "check::nullable")]
    pub actor_device_name: Option<String>,
    pub actor_device_revoked: bool,
    #[serde(deserialize_with = "check::nullable")]
    pub actor_path: Option<ActorPath>,
    #[serde(with = "check::nullable_signed")]
    #[ts(type = "number | null")]
    pub resolved_at: Option<i64>,
    #[serde(deserialize_with = "check::nullable")]
    pub choice: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RunStateStaleDetail {
    pub state: String,
    #[serde(with = "check::signed")]
    #[ts(type = "number")]
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RollbackTargetDriftedDetail {
    pub drifted_paths: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ShadowMissingDetail {
    pub shadow_ref: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RateLimitedDetail {
    #[serde(with = "check::unsigned")]
    #[ts(type = "number")]
    pub retry_after_ms: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmSummary {
    pub reason: String,
    pub digest: String,
    #[ts(type = "unknown")]
    pub summary: Value,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct NormalizedParams {
    pub digest: String,
    #[ts(type = "unknown")]
    pub normalized: Value,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WebAuthnChallenge {
    pub nonce: String,
    pub rp_id: String,
    #[serde(with = "check::signed")]
    #[ts(type = "number")]
    pub expires_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmCodeChallenge {
    #[serde(with = "check::code_length")]
    #[ts(type = "4")]
    pub length: u8,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmationRequiredDetail {
    pub confirm: ConfirmSummary,
    pub params: NormalizedParams,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub webauthn: Option<WebAuthnChallenge>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional)]
    pub confirm_code: Option<ConfirmCodeChallenge>,
}
