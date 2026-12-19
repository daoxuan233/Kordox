use arr_kernel_api::{ConfirmGate, ConfirmReason, Tier};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::{
    error::{AppError, ErrorCode},
    ipc::dto::{DecisionChoiceKind, OrchDecideReq},
};

/// Issue a challenge for the server's current action payload, not for client-provided state.
pub fn issue(reason: ConfirmReason, tier: Tier, payload: &Value) -> Result<ConfirmGate, AppError> {
    let canonical = canonical_json(&json!({"reason": reason, "tier": tier, "payload": payload}))?;
    let digest = Sha256::new()
        .chain_update(b"kordox.confirm_gate.v1\x1f")
        .chain_update(canonical)
        .finalize();
    Ok(ConfirmGate {
        reason,
        digest: hex::encode(digest),
    })
}

pub fn require(
    reason: ConfirmReason,
    tier: Tier,
    summary: &str,
    payload: &Value,
    supplied: Option<&ConfirmGate>,
) -> Result<(), AppError> {
    let expected = issue(reason, tier, payload)?;
    match supplied {
        Some(gate) if gate == &expected => Ok(()),
        Some(_) => Err(AppError::new(
            ErrorCode::ConfirmDigestMismatch,
            "Confirmation no longer matches this action",
        )),
        None => {
            let mut error = AppError::new(ErrorCode::ConfirmationRequired, summary);
            error.detail = Some(
                json!({"reason": reason, "tier": tier, "summary": summary, "digest": expected.digest}),
            );
            Err(error)
        }
    }
}

pub(crate) fn external_approval_only(error: &AppError) -> bool {
    error.code == ErrorCode::ConfirmationRequired
        && error.detail.as_ref().is_some_and(|detail| {
            detail["reason"] == "remote_redispatch" && detail["digest"].is_null()
        })
}

pub(crate) fn discard_intent(
    branch: &str,
    head: &str,
    previous: &Value,
    root: &str,
    snapshot: bool,
) -> (String, Value) {
    let mut summary = format!("Discard {branch} at {head} and its uncommitted files?");
    let mut payload = json!({"worktree":previous, "projectRoot":root});
    if snapshot {
        summary.push_str(" Create a snapshot before discarding.");
        payload["snapshot"] = json!(true);
    }
    (summary, payload)
}

pub(crate) const MERGE_RECOVERY_SUMMARY: &str =
    "Clear the interrupted merge lock by marking it failed? No files on disk will be changed or rolled back. Review the target before retrying with a new key.";

pub(crate) fn decision(
    reason: ConfirmReason,
    target: &str,
    rev: u64,
    choice: DecisionChoiceKind,
    effort_max: bool,
    note: Option<&str>,
    supplied: Option<&ConfirmGate>,
) -> Result<(), AppError> {
    let (summary, payload) = decision_prompt(Some(reason), target, rev, choice, effort_max, note);
    require(reason, Tier::T2, summary, &payload, supplied)
}

pub(crate) fn decision_request(
    req: &OrchDecideReq,
    reason: Option<ConfirmReason>,
) -> (&'static str, Value) {
    decision_prompt(
        reason,
        &req.decision_id,
        req.rev,
        req.choice,
        req.options
            .as_ref()
            .and_then(|o| o.effort_max)
            .unwrap_or(false),
        req.note.as_deref(),
    )
}

fn decision_prompt(
    reason: Option<ConfirmReason>,
    target: &str,
    rev: u64,
    choice: DecisionChoiceKind,
    effort_max: bool,
    note: Option<&str>,
) -> (&'static str, Value) {
    let summary = match reason {
        Some(ConfirmReason::AcceptBlockingReview) => {
            "Confirm acceptance of a result with a blocking review"
        }
        Some(ConfirmReason::AcceptUnverified) => "确认接受未通过验证的卡片；结果将标记为未验证。",
        _ => "Confirm dispatch of a new remote task",
    };
    (
        summary,
        json!({
            "decisionId": target, "rev": rev.to_string(), "choice": choice,
            "effortMax": effort_max, "note": note,
        }),
    )
}

pub(crate) fn verify_trust_payload(
    decision_id: &str,
    rev: u64,
    profile_id: &str,
    config_sha256: &str,
    context: &str,
) -> Value {
    json!({
        "decisionId": decision_id, "rev": rev.to_string(), "profileId": profile_id,
        "configSha256": config_sha256, "commandDetails": context, "channel": "desktop",
    })
}

pub(crate) fn canonical_json(value: &Value) -> Result<String, AppError> {
    arr_types::jcs::canonical_json(value).map_err(|_| invalid_payload())
}

fn invalid_payload() -> AppError {
    AppError::new(
        ErrorCode::InvalidArgument,
        "Could not encode the confirmation payload",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_is_part_of_discard_confirmation() -> Result<(), super::AppError> {
        let intent = |snapshot| discard_intent("branch", "head", &json!({}), "root", snapshot);
        let (plain, a) = intent(false);
        let (snapshot, b) = intent(true);
        assert_eq!(plain, "Discard branch at head and its uncommitted files?");
        assert_ne!(plain, snapshot);
        assert!(a.get("snapshot").is_none());
        assert_eq!(b["snapshot"], true);
        let gate = |p| issue(ConfirmReason::DiscardWorktree, Tier::T3, p);
        assert_ne!(gate(&a)?, gate(&b)?);
        Ok(())
    }

    #[test]
    fn digest_uses_jcs_number_rules_and_utf16_key_order() -> Result<(), AppError> {
        let payload = json!({"\u{e000}": null, "\u{10000}": [1e30, 1e-7, 1e-6, -0.0]});
        let gate = issue(ConfirmReason::RemoteRedispatch, Tier::T2, &payload)?;
        let encoded = concat!(
            "kordox.confirm_gate.v1\x1f",
            "{\"payload\":{\"\u{10000}\":[1e+30,1e-7,0.000001,0],\"\u{e000}\":null},",
            "\"reason\":\"remote_redispatch\",\"tier\":\"t2\"}"
        );
        assert_eq!(gate.digest, hex::encode(Sha256::digest(encoded)));
        let vectors: Vec<Value> =
            serde_json::from_str(include_str!("../../../arr-ccp/vectors/jcs.json"))
                .map_err(|_| invalid_payload())?;
        let golden = vectors
            .iter()
            .find(|case| case["name"] == "confirm-gate-golden")
            .ok_or_else(invalid_payload)?;
        assert_eq!(golden["sha256_hex"], gate.digest);
        Ok(())
    }
}
