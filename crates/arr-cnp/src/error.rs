use std::fmt;

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;
use ts_rs::TS;

use crate::redact::Redactor;

pub const BRIDGE_SESSION_RECOVERY: &str =
    "The remote session has expired. Sign in to the remote provider again.";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    NotImplemented,
    InvalidArgument,
    NotFound,
    DbError,
    ConfigNotFound,
    ConfigInvalid,
    RoleUnknown,
    AliasNotFound,
    AliasDisabled,
    AliasNotAllowedForRole,
    EffortUnsupported,
    ModelUnverified,
    CrossProviderForbidden,
    NodeUnavailable,
    ExecutableNotFound,
    UnsafeArgument,
    PromptTooLarge,
    ProcessSpawnFailed,
    ProcessTimeout,
    #[serde(rename = "PROCESS_EXIT_NONZERO")]
    ProcessExitNonZero,
    AgyProxyPrecondition,
    RunNotActive,
    CancelledByUser,
    AppRestarted,
    ProjectPathInvalid,
    ProjectAlreadyRegistered,
    PathOutsideProject,
    FileTooLarge,
    ExecutableDisabled,
    LocalAnthropicForbidden,
    BridgeUnavailable,
    BridgeAuthFailed,
    BridgeProjectUnmapped,
    BridgeConfirmRequired,
    BridgeResultUnknown,
    BridgeTaskFailed,
    RemoteNodeOffline,
    OrchInvalidTransition,
    DecisionStale,
    PlanOutputInvalid,
    SandboxViolation,
    ExecutionModeForbidden,
    InterruptGuardTriggered,
    ProjectWriteLocked,
    MergeConflict,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "AppErrorPayload")]
pub struct AppError {
    pub code: ErrorCode,
    #[serde(with = "message_serde")]
    #[ts(type = "string")]
    pub message: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "detail_serde"
    )]
    #[ts(as = "Option<UnknownDetail>", optional, inline)]
    pub detail: Option<Value>,
    pub retryable: bool,
}

#[derive(TS)]
#[ts(type = "unknown")]
struct UnknownDetail;

impl AppError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: Redactor::diagnostics().text(&message.into()),
            detail: None,
            retryable: false,
        }
    }

    pub fn not_implemented(operation: &str) -> Self {
        Self::new(
            ErrorCode::NotImplemented,
            format!("{operation} is not implemented"),
        )
    }
}

impl fmt::Display for AppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{:?}: {}",
            self.code,
            Redactor::diagnostics().text(&self.message)
        )
    }
}

impl fmt::Debug for AppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AppError")
            .field("code", &self.code)
            .field("message", &Redactor::diagnostics().text(&self.message))
            .field("detail", &redacted_detail(self.detail.clone()))
            .field("retryable", &self.retryable)
            .finish()
    }
}

impl std::error::Error for AppError {}

mod message_serde {
    use super::*;

    pub(super) fn serialize<S: Serializer>(message: &str, output: S) -> Result<S::Ok, S::Error> {
        output.serialize_str(&Redactor::diagnostics().text(message))
    }

    pub(super) fn deserialize<'de, D: Deserializer<'de>>(input: D) -> Result<String, D::Error> {
        String::deserialize(input).map(|message| Redactor::diagnostics().text(&message))
    }
}

fn redacted_detail(mut detail: Option<Value>) -> Option<Value> {
    if let Some(value) = &mut detail {
        Redactor::diagnostics().value(value);
    }
    detail
}

mod detail_serde {
    use super::*;

    pub(super) fn serialize<S: Serializer>(
        detail: &Option<Value>,
        output: S,
    ) -> Result<S::Ok, S::Error> {
        redacted_detail(detail.clone()).serialize(output)
    }

    pub(super) fn deserialize<'de, D: Deserializer<'de>>(
        input: D,
    ) -> Result<Option<Value>, D::Error> {
        Option::deserialize(input).map(redacted_detail)
    }
}
