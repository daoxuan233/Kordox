use arr_ccp::{
    error::{
        CcpErrorData as Data, GuardForbiddenDetail, GuardForbiddenReason, SessionExpiredReason,
    },
    wire::{JsonRpcError, INVALID_PARAMS, INVALID_REQUEST, METHOD_NOT_FOUND, PARSE_ERROR},
};
use serde_json::{json, Value};

use crate::error::{AppError, ErrorCode};

pub(crate) const GUARD_REASON_WIRE: &[(&str, GuardForbiddenReason)] = &[
    (
        "ExternalApprovalOnlyForbidden",
        GuardForbiddenReason::ExternalApprovalOnlyForbidden,
    ),
    ("DeviceRevoked", GuardForbiddenReason::DeviceRevoked),
    (
        "OutsideProjectScope",
        GuardForbiddenReason::OutsideProjectScope,
    ),
    ("TierExceeded", GuardForbiddenReason::TierExceeded),
    ("MissingCapability", GuardForbiddenReason::MissingCapability),
    ("WebAuthnRequired", GuardForbiddenReason::WebAuthnRequired),
    ("ProjectRequired", GuardForbiddenReason::ProjectRequired),
    ("DesktopOnly", GuardForbiddenReason::DesktopOnly),
    (
        "TaskDispatchDisabled",
        GuardForbiddenReason::TaskDispatchDisabled,
    ),
    ("BudgetCapExceeded", GuardForbiddenReason::BudgetCapExceeded),
    (
        "WebAuthnChallengeMismatch",
        GuardForbiddenReason::WebAuthnChallengeMismatch,
    ),
    (
        "WebAuthnCounterRegressed",
        GuardForbiddenReason::WebAuthnCounterRegressed,
    ),
    (
        "ConfirmCodeMismatch",
        GuardForbiddenReason::ConfirmCodeMismatch,
    ),
    (
        "RollbackWindowClosed",
        GuardForbiddenReason::RollbackWindowClosed,
    ),
    ("UnknownDevice", GuardForbiddenReason::DeviceRevoked),
    ("InvalidScopes", GuardForbiddenReason::OutsideProjectScope),
    ("InvalidTier", GuardForbiddenReason::TierExceeded),
    ("UserRequired", GuardForbiddenReason::MissingCapability),
    ("InvalidChannel", GuardForbiddenReason::MissingCapability),
    ("DeviceRequired", GuardForbiddenReason::MissingCapability),
    ("InvalidGrants", GuardForbiddenReason::MissingCapability),
    (
        "InvalidNetworkGrant",
        GuardForbiddenReason::MissingCapability,
    ),
];

pub(crate) fn reason(name: &str) -> GuardForbiddenReason {
    GUARD_REASON_WIRE
        .iter()
        .find_map(|(internal, wire)| (*internal == name).then_some(*wire))
        .unwrap_or(GuardForbiddenReason::MissingCapability)
}

pub(crate) fn detail(code: ErrorCode, data: Value) -> AppError {
    let mut err = AppError::new(code, "Companion request rejected");
    err.detail = Some(data);
    err
}

pub(crate) fn outside() -> AppError {
    detail(
        ErrorCode::GuardForbidden,
        json!({"reason":"OutsideProjectScope"}),
    )
}

pub(crate) fn expired(reason: SessionExpiredReason) -> AppError {
    detail(ErrorCode::SessionExpired, json!({"reason":reason}))
}

pub(crate) fn revoked(at: i64) -> AppError {
    detail(ErrorCode::DeviceRevoked, json!({"revokedAt":at}))
}

pub(crate) fn unprovisioned() -> AppError {
    AppError::new(ErrorCode::DeviceNotProvisioned, "Device not provisioned")
}

pub(super) fn rpc(code: i32) -> JsonRpcError {
    let message = match code {
        INVALID_REQUEST => "Invalid request",
        INVALID_PARAMS => "Invalid params",
        METHOD_NOT_FOUND => "Method not found",
        PARSE_ERROR => "Parse error",
        _ => "Internal error",
    };
    JsonRpcError {
        code,
        message: message.to_owned(),
        data: None,
    }
}

// Never return database diagnostics, service paths or internal guard reasons to a peer.
pub(super) fn wire(error: AppError) -> JsonRpcError {
    if error.code == ErrorCode::NotFound {
        // CCP v1 has no NotFound data variant. Keep the business code in
        // the message rather than fabricating an undecodable data object.
        return JsonRpcError {
            code: arr_ccp::wire::BUSINESS_ERROR,
            message: "NOT_FOUND".into(),
            data: None,
        };
    }
    if error.code == ErrorCode::InvalidArgument {
        if let Some(detail) = error.detail {
            if let (Some(name), Some(reason)) =
                (detail["field"].as_str(), detail["reason"].as_str())
            {
                return super::t1::field(name, reason);
            }
        }
        return rpc(INVALID_PARAMS);
    }
    let mut data = json!({"code":error.code});
    if let Some(detail) = error.detail {
        data["detail"] = detail;
    }
    let business = if error.code == ErrorCode::GuardForbidden {
        Data::GuardForbidden(GuardForbiddenDetail {
            reason: reason(data["detail"]["reason"].as_str().unwrap_or_default()),
        })
    } else if let Ok(known) = serde_json::from_value::<Data>(data) {
        known
    } else {
        return rpc(-32603);
    };
    JsonRpcError::business("Companion request rejected".into(), business)
}
