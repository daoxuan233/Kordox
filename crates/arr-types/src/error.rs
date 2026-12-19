use std::fmt;

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;
use ts_rs::TS;

use crate::redact::Redactor;

pub const REMOTE_SESSION_RECOVERY: &str =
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
    RemoteUnavailable,
    RemoteAuthFailed,
    RemoteResultUnknown,
    RemoteNodeOffline,
    OrchInvalidTransition,
    DecisionStale,
    PlanOutputInvalid,
    SandboxViolation,
    ExecutionModeForbidden,
    InterruptGuardTriggered,
    ProjectWriteLocked,
    MergeConflict,
    PlacementRuleDenied,
    ConfirmationRequired,
    ConfirmDigestMismatch,
    GuardForbidden,
    IdempotencyConflict,
    SandboxMergeStale,
    SandboxMergeDuplicate,
    VerifyFailed,
    VerifyUntrusted,
    HarvestIntegrityViolation,
    WorktreeProvisionFailed,
    ContextBundleIncomplete,
    CnpVersionUnsupported,
    CapabilityUnverified,
    ProtocolVersion,
    DeviceNotProvisioned,
    DeviceRevoked,
    SessionExpired,
    SignatureInvalid,
    RequestExpired,
    RequestReplayed,
    RunStateStale,
    RollbackTargetDrifted,
    ShadowMissing,
    #[serde(rename = "WEBAUTHN_ALG_UNSUPPORTED")]
    WebAuthnAlgUnsupported,
    RateLimited,
    MergeQueued,
    #[serde(other)]
    Legacy,
}

// Migration 0009 leaves v1 checkpoints and signed audit entries untouched.
const V1_REMOTE_PREFIX: &str = "BRIDGE_";

impl ErrorCode {
    pub fn from_wire(code: &str) -> Self {
        if let Some(status) = code.strip_prefix(V1_REMOTE_PREFIX) {
            return match status {
                "UNAVAILABLE" => Self::RemoteUnavailable,
                "AUTH_FAILED" => Self::RemoteAuthFailed,
                "RESULT_UNKNOWN" => Self::RemoteResultUnknown,
                "CONFIRM_REQUIRED" => Self::ConfirmationRequired,
                _ => Self::Legacy,
            };
        }
        let value = serde::de::value::StrDeserializer::<serde::de::value::Error>::new(code);
        Self::deserialize(value).unwrap_or(Self::Legacy)
    }

    /// Decode historical TEXT readbacks through the same enum as wire payloads.
    pub fn normalize_wire(code: String) -> String {
        match serde_json::to_value(Self::from_wire(&code)) {
            Ok(Value::String(name)) => name,
            _ => "LEGACY".into(),
        }
    }
}

#[derive(Clone, Serialize, TS)]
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

    pub fn from_wire(code: &str, message: impl Into<String>) -> Self {
        let mut error = Self::new(ErrorCode::from_wire(code), message);
        error.preserve_wire_reason(code);
        error
    }

    fn preserve_wire_reason(&mut self, code: &str) {
        if self.code != ErrorCode::ConfirmationRequired || !code.starts_with(V1_REMOTE_PREFIX) {
            return;
        }
        let detail = self.detail.get_or_insert_with(|| serde_json::json!({}));
        if !detail.is_object() {
            *detail = serde_json::json!({});
        }
        if let Some(fields) = detail.as_object_mut() {
            if fields.get("reason").is_none_or(Value::is_null) {
                // The old code itself signaled approval outside the desktop.
                fields.insert("reason".into(), "remote_redispatch".into());
                fields.remove("digest");
            }
        }
    }
}

impl<'de> Deserialize<'de> for AppError {
    fn deserialize<D: Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        struct WireError {
            code: String,
            #[serde(with = "message_serde")]
            message: String,
            #[serde(default, with = "detail_serde")]
            detail: Option<Value>,
            retryable: bool,
        }

        let wire = WireError::deserialize(input)?;
        let mut error = Self {
            code: ErrorCode::from_wire(&wire.code),
            message: wire.message,
            detail: wire.detail,
            retryable: wire.retryable,
        };
        error.preserve_wire_reason(&wire.code);
        Ok(error)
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_confirmation_preserves_the_reason_before_normalizing() -> Result<(), serde_json::Error>
    {
        let mut wire = serde_json::json!({
            "code": format!("{V1_REMOTE_PREFIX}CONFIRM_REQUIRED"), "message": "Approve remotely", "retryable": false,
        });
        let error: AppError = serde_json::from_value(wire.clone())?;
        let normalized = serde_json::to_value(error)?;
        assert_eq!(normalized["code"], "CONFIRMATION_REQUIRED");
        assert_eq!(normalized["detail"]["reason"], "remote_redispatch");
        assert!(normalized["detail"]["digest"].is_null());

        wire["detail"] = serde_json::json!({"reason": "placement", "digest": "desktop-challenge"});
        let error: AppError = serde_json::from_value(wire.clone())?;
        assert_eq!(error.detail, Some(wire["detail"].clone()));
        wire["code"] = "CONFIRMATION_REQUIRED".into();
        wire["detail"] = Value::Null;
        let error: AppError = serde_json::from_value(wire)?;
        assert_eq!(error.detail, None);
        Ok(())
    }

    #[test]
    fn normalize_wire_emits_canonical_codes() {
        for (status, canonical) in [
            ("UNAVAILABLE", "REMOTE_UNAVAILABLE"),
            ("AUTH_FAILED", "REMOTE_AUTH_FAILED"),
            ("RESULT_UNKNOWN", "REMOTE_RESULT_UNKNOWN"),
            ("CONFIRM_REQUIRED", "CONFIRMATION_REQUIRED"),
            ("UNKNOWN", "LEGACY"),
        ] {
            let code = format!("{V1_REMOTE_PREFIX}{status}");
            assert_eq!(ErrorCode::normalize_wire(code), canonical);
        }
        for (code, canonical) in [
            ("VERIFY_FAILED", "VERIFY_FAILED"),
            ("PROCESS_EXIT_NONZERO", "PROCESS_EXIT_NONZERO"),
            ("RETIRED_VENDOR_CODE", "LEGACY"),
        ] {
            assert_eq!(ErrorCode::normalize_wire(code.into()), canonical);
        }
    }
}
