use arr_kernel_api::{
    companion::PathTag, ActorContext, AuditOutcome, Authorization, Channel, ConfirmReason, Tier,
};
use rusqlite::{params, Connection, OptionalExtension, Row, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::{Arc, OnceLock};

use crate::{
    approval::{
        confirm,
        guard::{Action, Guard},
        service::{conflict, ActionRequest, SeatChallenge},
    },
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ipc::dto::{
        DecisionChoiceKind, DecisionKind, DecisionOption, DecisionStaleDetail, DecisionState,
        DecisionView, OrchDecideReq, OrchestrationRunView, StalePath, StaleState,
    },
    orchestrator::{
        budget::{self, Dimension},
        events::{digest, event_payload, Kind, Writer},
    },
    storage::{db::db_error, Storage},
};

use super::{
    encode_json, encode_tag,
    harvest_findings::{self, Approval as HarvestApproval},
    read_count, read_json, read_optional_json, read_optional_tag, read_tag,
};

pub(crate) const COLUMNS: &str =
    "id, run_id, kind, state, task_card_id, step_id, anchor_span_id, title, context_json,
     options_json, choice, note, created_at, resolved_at, rev, choice_json, actor,
     actor_device_id, actor_channel, request_id, actor_sig";

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DecisionActor {
    User,
    System,
}

pub struct NewDecision {
    pub id: String,
    pub kind: DecisionKind,
    pub task_card_id: Option<String>,
    pub step_id: Option<String>,
    pub anchor_span_id: Option<String>,
    pub title: String,
    pub context: String,
    pub options: Vec<DecisionOption>,
}

pub struct DecisionResolution {
    pub choice: DecisionChoiceKind,
    pub choice_json: Option<Value>,
    pub note: Option<String>,
    pub actor: DecisionActor,
}

/// The public record is a read projection, not authority to write attribution.
/// ```
/// use arr_kernel::storage::repo::decisions::RecordedAttribution;
/// let _ = RecordedAttribution { actor_device_id: None, actor_channel: "desktop".into(),
///     request_id: None, actor_sig: None };
/// ```
/// ```compile_fail
/// use arr_kernel::storage::repo::decisions::DecisionAttribution;
/// let _ = DecisionAttribution { actor_device_id: None, actor_channel: "desktop".into(),
///     request_id: None, actor_sig: None };
/// ```
///
/// ```
/// use arr_kernel::storage::Storage;
/// let _ = Storage::resolve_decision;
/// ```
/// ```compile_fail
/// use arr_kernel::storage::Storage;
/// let _ = Storage::resolve_decision_with_attribution;
/// ```
#[derive(Clone, Debug)]
pub struct DecisionAttribution {
    pub(crate) actor_device_id: Option<String>,
    pub(crate) actor_channel: String,
    pub(crate) request_id: Option<String>,
    pub(crate) actor_sig: Option<String>,
}

#[derive(Clone, Debug)]
pub struct RecordedAttribution {
    pub actor_device_id: Option<String>,
    pub actor_channel: String,
    pub request_id: Option<String>,
    pub actor_sig: Option<String>,
}

impl DecisionAttribution {
    pub(crate) fn from_actor(actor: &ActorContext) -> Result<Self, AppError> {
        Ok(Self {
            actor_device_id: actor.device_id().map(str::to_owned),
            actor_channel: encode_tag(actor.channel())?,
            request_id: actor.request_id().map(str::to_owned),
            actor_sig: actor.sig().map(str::to_owned),
        })
    }

    fn local(actor: DecisionActor) -> Self {
        Self {
            actor_device_id: None,
            actor_channel: match actor {
                DecisionActor::System => "system",
                DecisionActor::User => "desktop",
            }
            .into(),
            request_id: None,
            actor_sig: None,
        }
    }
}

pub enum DecisionWrite {
    Insert(NewDecision),
    Resolve {
        id: String,
        expected_rev: u64,
        resolution: DecisionResolution,
    },
    Supersede {
        id: String,
        expected_rev: u64,
    },
    SupersedeObsolete {
        step_ids: Vec<String>,
        card_ids: Vec<String>,
    },
}

#[derive(Clone)]
pub struct DecisionRecord {
    pub run_id: String,
    pub view: DecisionView,
    pub choice_json: Option<Value>,
    pub actor: Option<DecisionActor>,
    pub attribution: RecordedAttribution,
}

#[derive(Clone)]
pub(crate) struct DecisionSubmission {
    pub req: OrchDecideReq,
    pub actor: ActorContext,
    // The mailbox and the caller share the durable outcome, not the actor's later live view.
    pub result: Arc<OnceLock<Result<OrchestrationRunView, AppError>>>,
}

pub(crate) enum CheckedDecision {
    Ready(Authorization, Option<HarvestApproval>, String),
    Replay(Box<OrchestrationRunView>),
}

impl DecisionSubmission {
    pub(crate) fn new(actor: ActorContext, req: OrchDecideReq) -> Self {
        // Never substitute a generated key on the server: retries must carry the original ID.
        let actor = actor.fill_request_id(req.request_id.clone());
        Self {
            req,
            actor,
            result: Arc::default(),
        }
    }

    pub(crate) fn fingerprint(&self, reason: Option<ConfirmReason>) -> Result<Value, AppError> {
        let req = &self.req;
        let gate = req.supplied_gate()?;
        let mut fingerprint = json!({
            "runId":req.run_id, "decisionId":req.decision_id, "rev":req.rev.to_string(),
            "choice":req.choice, "note":req.note,
            "effortMax":req.options.as_ref().and_then(|o| o.effort_max).unwrap_or(false),
            "confirm":gate.filter(|_| reason.is_some()),
        });
        if let Some(n) = crate::orchestrator::budget::amount(req)? {
            fingerprint["newMaxTokens"] = json!(n);
        }
        if let Some(entry) = req.options.as_ref().and_then(|o| o.entry_id.as_ref()) {
            fingerprint["entryId"] = json!(entry);
        }
        if let Some(unused) = gate.filter(|_| reason.is_none()) {
            // Distinguish changed parameters without recording an unverified gate as consent.
            use sha2::{Digest, Sha256};
            fingerprint["unusedGateHash"] =
                json!(hex::encode(Sha256::digest(encode_json(unused)?.as_bytes())));
        }
        Ok(fingerprint)
    }

    fn fingerprint_in(
        &self,
        conn: &Connection,
        reason: Option<ConfirmReason>,
    ) -> Result<Value, AppError> {
        let mut fingerprint = self.fingerprint(reason)?;
        if self.req.choice == DecisionChoiceKind::UnlimitedThisRun {
            fingerprint["dims"] = json!(override_dims(conn, &self.req)?);
        }
        Ok(fingerprint)
    }

    pub(crate) fn finish(
        &self,
        tx: &Transaction<'_>,
        guard: &Guard,
        permit: Authorization,
        log: Option<super::audit_logs::AuditEntry>,
        harvest: Option<HarvestApproval>,
    ) -> Result<OrchestrationRunView, AppError> {
        let req = &self.req;
        let view = super::orchestration::run_view(tx, &req.run_id)?;
        let fingerprint = self.fingerprint_in(tx, guard.action.confirm)?;
        let meta = match guard.actor.session() {
            Some(session) => {
                let path = match session.path {
                    PathTag::Lan => "lan",
                    PathTag::Tailnet => "tailnet",
                    PathTag::Relay => "relay",
                };
                json!({"path": path, "sessionId": hex::encode(session.session_id)})
            }
            None => json!({"path": guard.actor.channel()}),
        };
        // M4 keeps the receipt in decision.resolved, not in the subsystem's choice payload.
        if !view.decisions.iter().any(|d| {
            d.id == req.decision_id && crate::orchestrator::m4_decision::record_only(d.kind)
        }) {
            tx.execute(
                "UPDATE decisions SET choice_json=json_set(COALESCE(choice_json,'{}'),
            '$.approvalRequest',json(?2),'$.approvalReceipt',json(?3),'$.approvalTier',json(?4),
            '$.approvalActorKind',?5,'$.approvalTarget',?6,'$.meta',json(?7)) WHERE id=?1",
                params![
                    req.decision_id,
                    encode_json(&fingerprint)?,
                    encode_json(&view)?,
                    encode_json(&guard.action.tier)?,
                    encode_tag(guard.actor.kind())?,
                    guard.action.target_id,
                    encode_json(&meta)?,
                ],
            )
            .map_err(db_error)?;
        }
        let mut detail = json!({"previous_value": {"state":"pending","rev":req.rev},
            "choice":req.choice,"runId":req.run_id});
        if req.choice == DecisionChoiceKind::RunWeakIsolation {
            let step = view
                .decisions
                .iter()
                .find(|d| d.id == req.decision_id)
                .and_then(|d| {
                    view.steps
                        .iter()
                        .find(|s| Some(&s.id) == d.step_id.as_ref())
                })
                .ok_or_else(|| stale("Missing sandbox step"))?;
            detail["stepId"] = json!(step.id);
            detail["attempt"] = json!(step.attempt);
            detail["weak_isolation"] = json!(true);
        }
        if matches!(
            req.choice,
            DecisionChoiceKind::RaiseBudget | DecisionChoiceKind::UnlimitedThisRun
        ) {
            // The successful audit was written by the budget CAS in this transaction.
            if let Some(log) = log {
                let seq = budget::load(tx, &req.run_id)?
                    .and_then(|b| {
                        if req.choice == DecisionChoiceKind::RaiseBudget {
                            b.last_raise_audit_seq()
                        } else {
                            b.unlimited_audit_seq()
                        }
                    })
                    .ok_or_else(|| stale("Missing budget audit"))?;
                super::approval_audit::append_log(tx, seq, log)?;
            }
        } else if req.choice == DecisionChoiceKind::ConfirmSeat {
            let challenge = SeatChallenge::from_view(&view, &req.decision_id)?;
            let seq = guard.append(tx, AuditOutcome::Succeeded, json!({
                "runId": req.run_id, "decisionId": req.decision_id, "seat": challenge.seat,
                "ruleId": challenge.rule.as_ref().map(|rule| &rule.id), "cardKey": challenge.card_key,
            }))?;
            challenge.remember(tx, seq)?;
            if let Some(log) = log {
                super::approval_audit::append_log(tx, seq, log)?;
            }
        } else if req.choice == DecisionChoiceKind::TrustAndRun {
            let profile = frozen_profile(tx, &view)?;
            let seq = guard.append(
                tx,
                AuditOutcome::Succeeded,
                json!({
                    "config_sha256": profile.config_sha256, "runId": view.id,
                    "decisionId": req.decision_id, "confirm": req.supplied_gate()?,
                }),
            )?;
            super::verify_profiles::mark_trusted(
                tx,
                &view.project_id,
                &profile.id,
                &guard.actor,
                seq,
            )?;
            if let Some(log) = log {
                super::approval_audit::append_log(tx, seq, log)?;
            }
        } else if matches!(
            req.choice,
            DecisionChoiceKind::SkipVerify | DecisionChoiceKind::AcceptUnverified
        ) {
            if req.choice == DecisionChoiceKind::SkipVerify
                && view
                    .decisions
                    .iter()
                    .any(|d| d.id == req.decision_id && d.kind == DecisionKind::VerifyUntrusted)
                && frozen_profile(tx, &view)?.source
                    == super::verify_profiles::VerifyProfileSource::Detected
            {
                tx.execute("INSERT OR IGNORE INTO verify_detected_preferences(project_id,skip) VALUES (?1,1)", [&view.project_id])
                    .map_err(db_error)?;
            }
            let seq = guard.append(tx, AuditOutcome::Succeeded, detail)?;
            if let Some(log) = log {
                super::approval_audit::append_log(tx, seq, log)?;
            }
        } else if let Some(harvest) = harvest {
            accept_findings(tx, guard, harvest, log)?;
        } else if let Some(log) = log {
            guard.with_log(tx, permit, detail, log)?;
        } else {
            guard.succeeded(
                tx,
                permit,
                detail,
                "decision_resolved",
                "decision",
                json!({"choice":req.choice}),
            )?;
        }
        if let Some(writer) = Writer::new(tx, &req.run_id, now_utc_ms())? {
            let decision = view
                .decisions
                .iter()
                .find(|d| d.id == req.decision_id)
                .ok_or_else(|| stale("Missing resolved decision"))?;
            writer.append(
                Kind::DecisionResolved,
                json!({
                    "decision": decision.id, "kind": decision.kind, "rev": decision.rev,
                    "choice": req.choice, "fp": fingerprint,
                    "receipt": view,
                }),
                Some(&req.request_id),
            )?;
            if matches!(
                req.choice,
                DecisionChoiceKind::RaiseBudget | DecisionChoiceKind::UnlimitedThisRun
            ) {
                let state = budget::load(tx, &req.run_id)?.ok_or_else(budget::invalid)?;
                let (kind, dims) = if req.choice == DecisionChoiceKind::RaiseBudget {
                    (Kind::BudgetRaised, vec![Dimension::Tokens])
                } else {
                    (Kind::BudgetUnlimited, override_dims(tx, req)?)
                };
                writer.append(kind, budget::event_payload(&state, &dims), None)?;
            }
        }
        Ok(view)
    }
}

// Keep the M2 checker for new submissions and pre-shadow receipts. Shadow
// replays record a `replayed` approval_audit row under the M2 guard contract,
// without business, event, or outbox writes or broadcasts.
pub(crate) async fn run_guarded<T: Send + 'static>(
    db: &Storage,
    submission: DecisionSubmission,
    execute: impl FnOnce(&mut Guard, &Transaction<'_>, CheckedDecision) -> Result<T, AppError>
        + Send
        + 'static,
) -> Result<T, AppError> {
    let (actor, name, target) = submission.identity();
    db.guarded(Guard::pending(actor, name, target), move |guard, tx| {
        let req = &submission.req;
        // A weak confirmation never takes either idempotent success path.
        let replay = match req.choice {
            DecisionChoiceKind::RunWeakIsolation => None,
            DecisionChoiceKind::UnlimitedThisRun => submission.replay_unlimited(guard, tx)?,
            _ => submission.replay_event(guard, tx)?,
        };
        let checked = match replay {
            Some(receipt) => CheckedDecision::Replay(receipt),
            None => match submission.inspect(guard, tx) {
                Err(error) if error.code == ErrorCode::DecisionStale => {
                    let project: Option<String> = tx
                        .query_row(
                            "SELECT project_id FROM orchestration_runs WHERE id=?1",
                            [&req.run_id],
                            |r| r.get(0),
                        )
                        .optional()
                        .map_err(db_error)?;
                    // Stale attribution is only visible after authorization, as in M2.
                    return Err(match project {
                        Some(project) if guard.authorize(tx, Some(&project)).is_ok() => {
                            stale_with(tx, &req.run_id, &req.decision_id, error.message)
                        }
                        _ => error,
                    });
                }
                other => other?,
            },
        };
        // Mediation authorizes a later SandboxWrite, even on a terminal run.
        // Never let the generic T1 receipt authorize that dispatch.
        let checked = match checked {
            CheckedDecision::Ready(_, harvest, project)
                if req.choice == DecisionChoiceKind::Mediate =>
            {
                guard.action.tier = Tier::T2;
                let permit = guard.authorize(tx, Some(&project))?;
                CheckedDecision::Ready(permit, harvest, project)
            }
            other => other,
        };
        let authorized = matches!(checked, CheckedDecision::Ready(..));
        let result = execute(guard, tx, checked);
        match result {
            Err(error) if error.code == ErrorCode::DecisionStale && authorized => {
                Err(stale_with(tx, &req.run_id, &req.decision_id, error.message))
            }
            other => other,
        }
    })
    .await
}

impl DecisionSubmission {
    fn replay_unlimited(
        &self,
        guard: &mut Guard,
        tx: &Transaction<'_>,
    ) -> Result<Option<Box<OrchestrationRunView>>, AppError> {
        let req = &self.req;
        if guard.actor.request_id() != Some(req.request_id.as_str()) {
            return Err(conflict());
        }
        let Some(row) = tx
            .query_row(
                &format!("SELECT {COLUMNS} FROM decisions WHERE request_id=?1"),
                [&req.request_id],
                decode,
            )
            .optional()
            .map_err(db_error)?
        else {
            return Ok(None);
        };
        let saved = row.choice_json.unwrap_or_default();
        if row.run_id != req.run_id
            || row.view.id != req.decision_id
            || row.view.choice != Some(req.choice)
            || row.attribution.actor_channel != encode_tag(guard.actor.channel())?
            || row.attribution.actor_device_id.as_deref() != guard.actor.device_id()
            || guard.actor.kind() != arr_kernel_api::ActorKind::User
            || !matches!(row.actor, Some(DecisionActor::User))
            || saved["approvalRequest"]
                != self
                    .fingerprint_in(tx, Some(ConfirmReason::BudgetOverride))
                    .map_err(|_| conflict())?
        {
            return Err(conflict());
        }
        let project: String = tx
            .query_row(
                "SELECT project_id FROM orchestration_runs WHERE id=?1",
                [&req.run_id],
                |r| r.get(0),
            )
            .map_err(db_error)?;
        guard.action = Action::OrchestrationDecision(Some(ConfirmReason::BudgetOverride))
            .descriptor(req.decision_id.clone());
        guard.authorize_replay_scope(tx, Some(&project))?;
        guard.action = Action::BudgetOverride.descriptor(req.decision_id.clone());
        guard.authorize_replay_scope(tx, Some(&project))?;
        serde_json::from_value(saved["approvalReceipt"].clone())
            .map(Some)
            .map_err(|_| stale("Missing decision receipt"))
    }

    fn replay_event(
        &self,
        guard: &mut Guard,
        tx: &Transaction<'_>,
    ) -> Result<Option<Box<OrchestrationRunView>>, AppError> {
        use crate::approval::guard::Action;
        use arr_kernel_api::ActorKind;
        let req = &self.req;
        if self.actor.request_id() != Some(req.request_id.as_str())
            || Writer::new(tx, &req.run_id, 0)?.is_none()
        {
            return Ok(None);
        }
        let Some(event) = super::run_events::by_idempotency(tx, &req.run_id, &req.request_id)?
        else {
            return Ok(None);
        };
        let project: String = tx
            .query_row(
                "SELECT project_id FROM orchestration_runs WHERE id=?1",
                [&req.run_id],
                |r| r.get(0),
            )
            .map_err(db_error)?;
        guard.precheck_scope(tx, Some(&project))?;
        let payload = event_payload(tx, &event)?;
        if event.kind != Kind::DecisionResolved.as_str() || payload["decision"] != req.decision_id {
            return Err(conflict());
        }
        let row = tx
            .query_row(
                &format!("SELECT {COLUMNS} FROM decisions WHERE id=?1 AND run_id=?2"),
                params![req.decision_id, req.run_id],
                decode,
            )
            .optional()
            .map_err(db_error)?
            .ok_or_else(conflict)?;
        if crate::orchestrator::m4_decision::record_only(row.view.kind) {
            if row.attribution.request_id.as_deref() != Some(&req.request_id)
                || row.attribution.actor_channel != encode_tag(guard.actor.channel())?
                || row.attribution.actor_device_id.as_deref() != guard.actor.device_id()
                || guard.actor.kind() != ActorKind::User
                || !matches!(row.actor, Some(DecisionActor::User))
                || payload["fp"] != self.fingerprint(None).map_err(|_| conflict())?
            {
                return Err(conflict());
            }
            guard.action = Action::OrchestrationDecision(None).descriptor(req.decision_id.clone());
            if req.choice == DecisionChoiceKind::Mediate {
                guard.action.tier = Tier::T2;
            }
            guard.authorize_replay_scope(tx, Some(&project))?;
            return serde_json::from_value(payload["receipt"].clone())
                .map(Some)
                .map_err(|_| stale("Missing M4 decision receipt"));
        }
        let saved = row.choice_json.unwrap_or_default();
        if row.attribution.actor_channel != encode_tag(guard.actor.channel())?
            || row.attribution.actor_device_id.as_deref() != guard.actor.device_id()
            || guard.actor.kind() != ActorKind::User
            || saved["approvalActorKind"] != json!(guard.actor.kind())
            || !matches!(row.actor, Some(DecisionActor::User))
        {
            return Err(conflict());
        }
        let tier: Tier = serde_json::from_value(saved["approvalTier"].clone())
            .map_err(|_| stale("Invalid decision receipt"))?;
        let reason = serde_json::from_value(payload["fp"]["confirm"]["reason"].clone())
            .map_err(|_| stale("Invalid decision receipt"))?;
        if payload["fp"] != self.fingerprint(reason).map_err(|_| conflict())? {
            return Err(conflict());
        }
        let action = match reason {
            Some(ConfirmReason::VerifyTrust) => Action::VerifyTrust,
            Some(ConfirmReason::HarvestFindings) => Action::AcceptHarvestFindings {
                out_of_scope: tier == Tier::T3,
            },
            Some(ConfirmReason::PlacementConfirm) => Action::PlacementConfirm,
            Some(ConfirmReason::UnsandboxedWrite) => Action::UnsandboxedWrite,
            Some(ConfirmReason::UnverifiedSeat) => Action::UnverifiedSeatAccept,
            _ if matches!(
                req.choice,
                DecisionChoiceKind::AcceptUnverified | DecisionChoiceKind::SkipVerify
            ) =>
            {
                Action::VerifySkip(req.choice == DecisionChoiceKind::AcceptUnverified)
            }
            _ => Action::OrchestrationDecision(reason),
        };
        guard.action = action.descriptor(
            saved["approvalTarget"]
                .as_str()
                .unwrap_or(&req.decision_id)
                .into(),
        );
        if guard.action.tier != tier {
            return Err(stale("Inconsistent decision authorization receipt"));
        }
        let permit = guard.authorize_replay_scope(tx, Some(&project))?;
        if matches!(
            reason,
            Some(ConfirmReason::UnsandboxedWrite | ConfirmReason::UnverifiedSeat)
        ) {
            let scope = &guard.action.target_id;
            let key = if reason == Some(ConfirmReason::UnverifiedSeat) {
                format!("unverified:{scope}")
            } else {
                scope.clone()
            };
            if crate::storage::seat_grant_seq(tx, &key, scope, guard.action.name)?.is_none() {
                return Err(AppError::new(
                    ErrorCode::GuardForbidden,
                    "Seat authorization was revoked",
                ));
            }
        }
        guard.replayed(tx, permit)?;
        serde_json::from_value(payload["receipt"].clone())
            .map(Some)
            .map_err(|_| stale("Missing decision receipt"))
    }
}

fn accept_findings(
    tx: &Transaction<'_>,
    guard: &Guard,
    harvest: HarvestApproval,
    log: Option<super::audit_logs::AuditEntry>,
) -> Result<(), AppError> {
    if harvest.tier() != guard.action.tier
        || guard.action.confirm != Some(ConfirmReason::HarvestFindings)
        || harvest.findings.iter().any(|f| f.class != "risk")
    {
        return Err(harvest_forbidden());
    }
    let seq = guard.append(tx, AuditOutcome::Succeeded, harvest.audit_detail())?;
    harvest.accept(tx, seq)?;
    if let Some(log) = log {
        super::approval_audit::append_log(tx, seq, log)?;
    }
    Ok(())
}

pub(crate) fn frozen_profile(
    tx: &Transaction<'_>,
    view: &OrchestrationRunView,
) -> Result<super::verify_profiles::VerifyProfileSnapshot, AppError> {
    let id = view
        .verify_profile_id
        .as_deref()
        .ok_or_else(|| stale("Run has no verification snapshot"))?;
    super::verify_profiles::by_id(tx, id)?
        .filter(|profile| profile.project_id == view.project_id)
        .ok_or_else(|| stale("Verification snapshot does not belong to the run"))
}

impl Storage {
    pub(crate) async fn inspect_decision(
        &self,
        submission: DecisionSubmission,
    ) -> Result<Option<OrchestrationRunView>, AppError> {
        let attempt = submission.clone();
        run_guarded(self, submission, move |guard, tx, checked| match checked {
            CheckedDecision::Ready(_, _, project) => {
                if attempt.req.choice == DecisionChoiceKind::UnlimitedThisRun {
                    check_unlimited(guard, tx, &attempt.req, &project)?;
                } else if let Some(n) = budget::amount(&attempt.req)? {
                    check_raise(guard, tx, &attempt.req, &project, n)?;
                }
                Ok(None)
            }
            CheckedDecision::Replay(view) => Ok(Some(*view)),
        })
        .await
    }

    /// Reserve cleanup without resolving the decision or publishing the next round.
    /// A crash after this CAS must not turn missing process handles into proof of exit.
    pub(crate) async fn begin_replan_cleanup(
        &self,
        submission: &DecisionSubmission,
        rev: u64,
        pending: AppError,
    ) -> Result<(), AppError> {
        let attempt = submission.clone();
        run_guarded(self, attempt.clone(), move |_, tx, checked| {
            if attempt.req.choice != DecisionChoiceKind::Replan
                || !matches!(checked, CheckedDecision::Ready(..))
            {
                return Err(stale_with(
                    tx,
                    &attempt.req.run_id,
                    &attempt.req.decision_id,
                    "Replan is no longer pending",
                ));
            }
            let writer = Writer::new(tx, &attempt.req.run_id, now_utc_ms())?;
            let progress = writer.as_ref().map(Writer::read_progress).transpose()?.flatten();
            let changed = tx.execute(
                "UPDATE orchestration_runs SET pins_json=json_set(pins_json,'$.workflowProgress.cleanup_blocked',json(?1)),
                 error_code=?2,error_message=?3,rev=rev+1,updated_at=?4 WHERE id=?5 AND rev=?6
                 AND json_type(pins_json,'$.workflowProgress')='object'
                 AND COALESCE(json_type(pins_json,'$.workflowProgress.cleanup_blocked'),'null')='null'",
                params![encode_json(&pending)?, encode_tag(pending.code)?, pending.message,
                    now_utc_ms(), attempt.req.run_id, i64::try_from(rev).ok()],
            ).map_err(db_error)?;
            if changed != 1 {
                return Err(stale_with(
                    tx,
                    &attempt.req.run_id,
                    &attempt.req.decision_id,
                    "Run changed before Replan cleanup",
                ));
            }
            if let Some(writer) = writer {
                writer.record_progress(progress)?;
                writer.checkpoint(false)?;
            }
            Ok(())
        }).await
    }

    pub(crate) async fn submit_decision(
        &self,
        submission: &DecisionSubmission,
        batch: DecisionBatch,
    ) -> Result<(OrchestrationRunView, bool), AppError> {
        use ConfirmReason as R;
        use DecisionChoiceKind as C;

        let attempt = submission.clone();
        let result = run_guarded(self, attempt.clone(), move |guard, tx, checked| {
            let (mut permit, harvest, project) = match checked {
                CheckedDecision::Ready(permit, harvest, project) => (permit, harvest, project),
                CheckedDecision::Replay(view) => return Ok((*view, false)),
            };
            let reason = batch.accepted_reason(&attempt.req)?;
            if attempt.req.choice == C::UnlimitedThisRun {
                permit = check_unlimited(guard, tx, &attempt.req, &project)?;
            } else if let Some(n) = budget::amount(&attempt.req)? {
                permit = check_raise(guard, tx, &attempt.req, &project, n)?;
            } else if let Some(reason) = reason {
                // Older checkpoints can require more than the persisted decision projection.
                let upgrade = matches!(
                    (attempt.req.choice, reason),
                    (C::Resume | C::RetryStep, R::RemoteRedispatch)
                        | (C::AcceptCurrent, R::AcceptBlockingReview)
                );
                if upgrade && guard.action.confirm.is_none() && guard.action.tier == Tier::T1 {
                    guard.action.confirm = Some(reason);
                    guard.action.tier = Tier::T2;
                    let (summary, payload) = confirm::decision_request(&attempt.req, Some(reason));
                    permit = guard.check(
                        tx,
                        Some(&project),
                        summary,
                        &payload,
                        attempt.req.supplied_gate()?,
                    )?;
                } else if guard.action.confirm != Some(reason) {
                    return Err(stale_with(
                        tx,
                        &attempt.req.run_id,
                        &attempt.req.decision_id,
                        "Decision approval changed",
                    ));
                }
            }
            let writer = Writer::new(tx, &attempt.req.run_id, now_utc_ms())?;
            let state = writer.as_ref().map(Writer::state).transpose()?;
            let progress = writer
                .as_ref()
                .map(Writer::read_progress)
                .transpose()?
                .flatten();
            let log = batch.write(tx, &attempt.req, guard)?;
            let receipt = attempt.finish(tx, guard, permit, log, harvest)?;
            if let Some((writer, state)) = writer.zip(state) {
                writer.record_progress(progress)?;
                let finished = writer.state_change(state)?;
                writer.checkpoint(finished)?;
            }
            Ok((receipt, true))
        })
        .await;
        let _ = submission.result.set(result.clone().map(|(view, _)| view));
        result
    }

    pub(crate) async fn decision_error(
        &self,
        attempt: DecisionSubmission,
        error: AppError,
    ) -> Result<OrchestrationRunView, AppError> {
        if let Some(outcome) = attempt.result.get() {
            return outcome.clone();
        }
        run_guarded(self, attempt, move |_, _, checked| match checked {
            CheckedDecision::Replay(view) => Ok(*view),
            CheckedDecision::Ready(..) => Err(error),
        })
        .await
    }
}

/// The projection prepared by a mailbox before it launches any follow-up work.
pub(crate) struct DecisionBatch {
    pub run_rev: u64,
    pub patch: super::orchestration::RunPatch,
    pub steps: Vec<super::orchestration::StepWrite>,
    pub cards: Vec<super::task_cards::CardWrite>,
    pub decisions: Vec<DecisionWrite>,
    pub reviews: Vec<super::reviews::ReviewWrite>,
}

fn check_raise(
    guard: &mut Guard,
    tx: &Transaction<'_>,
    req: &OrchDecideReq,
    project: &str,
    n: u64,
) -> Result<Authorization, AppError> {
    let pending = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM decisions
             WHERE id=?1 AND run_id=?2 AND kind='budget_exceeded' AND state='pending' AND rev=?3)",
            params![req.decision_id, req.run_id, i64::try_from(req.rev).ok()],
            |r| r.get::<_, bool>(0),
        )
        .map_err(db_error)?;
    let current = budget::load(tx, &req.run_id)?
        .filter(|_| pending)
        .ok_or_else(|| stale("Budget decision is no longer pending"))?;
    let max = current.limits.max_tokens;
    if max == 0
        || current.unlimited(Dimension::Tokens)
        || (n != 0
            && n <= max
                .max(current.used.tokens)
                .max(budget::consumed(tx, &req.run_id)?))
    {
        return Err(budget::invalid());
    }
    guard.action = Action::OrchestrationDecision(Some(ConfirmReason::BudgetOverride))
        .descriptor(req.decision_id.clone());
    let permit = guard.check(
        tx,
        Some(project),
        "Raise run budget",
        &budget::payload(req, n),
        req.supplied_gate()?,
    )?;
    if let Some(device) = guard.actor.device_id() {
        let cap: i64 = tx
            .query_row(
                "SELECT max_task_budget_tokens FROM companion_devices WHERE id=?1",
                [device],
                |r| r.get(0),
            )
            .map_err(db_error)?;
        let cap = u64::try_from(cap).map_err(|_| stale("Invalid device budget"))?;
        if n == 0 || (cap != 0 && n > cap) {
            let mut extra = guard.clone();
            extra.action = Action::BudgetOverride.descriptor(req.run_id.clone());
            extra.authorize(tx, Some(project))?;
        }
    }
    Ok(permit)
}

pub(crate) fn override_dims(
    conn: &Connection,
    req: &OrchDecideReq,
) -> Result<Vec<Dimension>, AppError> {
    let raw: String = conn.query_row(
        "SELECT context_json FROM decisions WHERE id=?1 AND run_id=?2 AND kind='budget_exceeded'",
        [&req.decision_id, &req.run_id], |row| row.get(0),
    ).optional().map_err(db_error)?.ok_or_else(|| stale("Missing budget decision"))?;
    budget::frozen_dims(&raw)
}

fn check_unlimited(
    guard: &mut Guard,
    tx: &Transaction<'_>,
    req: &OrchDecideReq,
    project: &str,
) -> Result<Authorization, AppError> {
    budget::amount(req)?;
    if req
        .options
        .as_ref()
        .and_then(|o| o.effort_max)
        .unwrap_or(false)
    {
        return Err(budget::invalid());
    }
    let dims = override_dims(tx, req)?;
    budget::load(tx, &req.run_id)?
        .ok_or_else(budget::invalid)?
        .check_unlimited(&dims)?;
    guard.action = Action::OrchestrationDecision(Some(ConfirmReason::BudgetOverride))
        .descriptor(req.decision_id.clone());
    guard.check(
        tx,
        Some(project),
        "Remove the selected budget limits for this run",
        &budget::unlimited_payload(req, &dims),
        req.supplied_gate()?,
    )?;
    guard.action = Action::BudgetOverride.descriptor(req.decision_id.clone());
    guard.authorize(tx, Some(project))
}

impl DecisionBatch {
    fn accepted_reason(&self, req: &OrchDecideReq) -> Result<Option<ConfirmReason>, AppError> {
        let mut resolutions = self.decisions.iter().filter_map(|d| match d {
            DecisionWrite::Resolve {
                id,
                expected_rev,
                resolution,
            } => Some((id, *expected_rev, resolution)),
            _ => None,
        });
        let Some((id, rev, resolution)) = resolutions.next() else {
            return Err(stale("Missing decision resolution"));
        };
        if resolutions.next().is_some()
            || id != &req.decision_id
            || rev != req.rev
            || resolution.choice != req.choice
            || !matches!(resolution.actor, DecisionActor::User)
        {
            return Err(stale("Decision transition does not match this request"));
        }
        let amount = crate::orchestrator::budget::amount(req)?;
        let receipt = resolution.choice_json.as_ref();
        if req.choice == DecisionChoiceKind::RunWeakIsolation {
            let gate = req
                .supplied_gate()?
                .ok_or_else(|| stale("Missing weak isolation confirmation"))?;
            if gate.reason != ConfirmReason::RunWeakIsolation
                || receipt.and_then(|r| r.get("confirm")) != Some(&json!(gate))
            {
                return Err(stale("Weak isolation confirmation changed"));
            }
            return Ok(Some(ConfirmReason::RunWeakIsolation));
        }
        if self.patch.budget != amount
            || receipt
                .and_then(|v| v.get("newMaxTokens"))
                .and_then(Value::as_u64)
                != amount
        {
            return Err(stale("Budget amounts disagree"));
        }
        if amount.is_some() || req.choice == DecisionChoiceKind::UnlimitedThisRun {
            if amount.is_some() {
                budget::confirm_raise(req)?;
            }
            if receipt.and_then(|v| v.get("confirm")) != Some(&json!(req.supplied_gate()?)) {
                return Err(stale("Budget approval changed"));
            }
            return Ok(Some(ConfirmReason::BudgetOverride));
        }
        let reason = resolution
            .choice_json
            .as_ref()
            .and_then(|v| v.pointer("/confirm/reason"))
            .cloned();
        reason
            .map(serde_json::from_value)
            .transpose()
            .map_err(|_| stale("Invalid confirmation receipt"))
    }

    fn write(
        self,
        tx: &Transaction<'_>,
        req: &OrchDecideReq,
        guard: &Guard,
    ) -> Result<Option<super::audit_logs::AuditEntry>, AppError> {
        use super::orchestration::ReviewRiskActor;
        let run = &req.run_id;
        let now = now_utc_ms();
        tx.pragma_update(None, "defer_foreign_keys", true)
            .map_err(db_error)?;
        let patch = self.patch;
        if (patch.route.is_some() && req.choice != DecisionChoiceKind::SwitchSeat)
            || patch.triage.is_some()
        {
            return Err(AppError::new(
                ErrorCode::OrchInvalidTransition,
                "A decision cannot replace the run configuration",
            ));
        }
        let state = patch
            .state
            .ok_or_else(|| stale("Missing decision transition"))?;
        if let Some(route) = patch.route {
            tx.execute(
                "UPDATE orchestration_runs SET route_json=?1 WHERE id=?2",
                params![encode_json(&route)?, run],
            )
            .map_err(db_error)?;
        }
        if let Some(n) = patch.budget {
            let seq = guard.append(
                tx,
                AuditOutcome::Succeeded,
                crate::orchestrator::budget::payload(req, n),
            )?;
            budget::raised(tx, run, n, &guard.actor, seq)?;
        } else if req.choice == DecisionChoiceKind::UnlimitedThisRun {
            let dims = override_dims(tx, req)?;
            let mut state = budget::load(tx, run)?.ok_or_else(budget::invalid)?;
            let seq = guard.append(
                tx,
                AuditOutcome::Succeeded,
                budget::unlimited_payload(req, &dims),
            )?;
            state.unlimited_this_run(
                &dims,
                guard.actor.device_id().unwrap_or("desktop"),
                now,
                seq,
            )?;
            budget::store(tx, run, &state)?;
        }
        let changed = tx.execute("UPDATE orchestration_runs SET state=?1,resume_state=?2,
            updated_at=?3,ended_at=CASE WHEN ?1 IN ('completed','cancelled','failed') THEN COALESCE(ended_at,?3) ELSE NULL END,
            summary_span_id=COALESCE(?4,summary_span_id),replan_count=COALESCE(?5,replan_count),
            error_code=CASE WHEN ?6 THEN ?7 ELSE error_code END,error_message=CASE WHEN ?8 THEN ?9 ELSE error_message END,
            external_approval_only=(external_approval_only OR ?12),
            rev=rev+1 WHERE id=?10 AND rev=?11", params![
                encode_tag(state)?, patch.resume_state.flatten().map(encode_tag).transpose()?, now,
                patch.summary_span_id.flatten(), patch.replan_count, patch.error_code.is_some(),
                patch.error_code.flatten().map(encode_tag).transpose()?, patch.error_message.is_some(),
                patch.error_message.flatten(), run, i64::try_from(self.run_rev).ok(), patch.external_approval_only,
            ]).map_err(db_error)?;
        if changed != 1 {
            return Err(stale_with(
                tx,
                run,
                &req.decision_id,
                "Run changed before the decision committed",
            ));
        }
        let mut log = None;
        if let Some(workflow) = patch.workflow {
            tx.execute("UPDATE orchestration_runs SET pins_json=json_set(pins_json,'$.workflowProgress',json(?2)) WHERE id=?1",
                params![run, encode_json(&workflow.progress)?]).map_err(db_error)?;
            log = workflow.audit;
        }
        for (target, detail, actor) in patch.review_risk_acceptances {
            if matches!(actor, ReviewRiskActor::Template) {
                return Err(stale("A user decision cannot sign for a template"));
            }
            let mut risk = guard.clone();
            risk.action.name = "workflow.review_risk_accepted";
            risk.action.target_id = target;
            risk.append(tx, arr_kernel_api::AuditOutcome::Succeeded, detail)?;
        }
        super::orchestration::write_cards(tx, run, self.cards, now)?;
        super::orchestration::write_steps(tx, run, self.steps, now)?;
        let attribution = DecisionAttribution::from_actor(&guard.actor)?;
        write_attributed(tx, run, self.decisions, now, Some(&attribution))?;
        super::reviews::write(tx, run, self.reviews)?;
        Ok(log)
    }
}

impl Storage {
    pub async fn resolve_decision(
        &self,
        id: &str,
        expected_rev: u64,
        choice: DecisionChoiceKind,
        choice_json: Option<Value>,
        note: Option<String>,
        actor: DecisionActor,
    ) -> Result<DecisionRecord, AppError> {
        let resolution = DecisionResolution {
            choice,
            choice_json,
            note,
            actor,
        };
        self.resolve_decision_with_attribution(
            id,
            expected_rev,
            resolution,
            DecisionAttribution::local(actor),
        )
        .await
    }

    #[doc(hidden)]
    pub async fn resolve_decision_with_attribution_for_test(
        &self,
        _: arr_kernel_api::TestOnly,
        id: &str,
        expected_rev: u64,
        resolution: DecisionResolution,
        actor: &ActorContext,
    ) -> Result<DecisionRecord, AppError> {
        self.resolve_decision_with_attribution(
            id,
            expected_rev,
            resolution,
            DecisionAttribution::from_actor(actor)?,
        )
        .await
    }

    pub(crate) async fn resolve_decision_with_attribution(
        &self,
        id: &str,
        expected_rev: u64,
        resolution: DecisionResolution,
        attribution: DecisionAttribution,
    ) -> Result<DecisionRecord, AppError> {
        let id = id.to_owned();
        self.write(move |conn| {
            let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(db_error)?;
            let now = now_utc_ms();
            let run: Option<String> = tx.query_row(
                "SELECT run_id FROM decisions WHERE id=?1", [&id], |row| row.get(0),
            ).optional().map_err(db_error)?;
            let writer = run.as_deref().map(|run| Writer::new(&tx, run, now))
                .transpose()?.flatten();
            let before = writer.as_ref().map(Writer::state).transpose()?;
            let fp = digest(&json!({
                "id":id,"rev":expected_rev,"choice":resolution.choice,"choiceJson":resolution.choice_json,
                "note":resolution.note,"actor":resolution.actor,
                "device":attribution.actor_device_id,"channel":attribution.actor_channel,
            }));
            if let Some((run, key)) = run.as_deref().zip(attribution.request_id.as_deref()).filter(|_| writer.is_some()) {
                if let Some(event) = super::run_events::by_idempotency(&tx, run, key)? {
                    if event.kind != Kind::DecisionResolved.as_str() || event_payload(&tx, &event)?["fp"] != fp {
                        return Err(conflict());
                    }
                    return tx.query_row(&format!("SELECT {COLUMNS} FROM decisions WHERE id=?1"), [&id], decode)
                        .map_err(db_error);
                }
            }
            let record = resolve(
                &tx,
                None,
                &id,
                expected_rev,
                &resolution,
                &attribution,
                now,
            )?;
            if let Some(writer) = &writer {
                let d = &record.view;
                writer.append(Kind::DecisionResolved, json!({
                    "decision":d.id,"kind":d.kind,"rev":d.rev,"choice":d.choice,"fp":fp,
                }), attribution.request_id.as_deref())?;
            }
            activate_next(&tx, &record.run_id, now)?;
            if let Some((writer, before)) = writer.zip(before) {
                writer.state_change(before)?;
                writer.checkpoint(false)?;
            }
            tx.commit().map_err(db_error)?;
            Ok(record)
        })
        .await
    }

    pub async fn decision_by_request_id(
        &self,
        request_id: &str,
    ) -> Result<Option<DecisionRecord>, AppError> {
        let request_id = request_id.to_owned();
        self.read(move |conn| {
            conn.query_row(
                &format!("SELECT {COLUMNS} FROM decisions WHERE request_id = ?1"),
                [request_id],
                decode,
            )
            .optional()
            .map_err(db_error)
        })
        .await
    }
}

pub(crate) fn write(
    conn: &Transaction<'_>,
    run_id: &str,
    decisions: Vec<DecisionWrite>,
    now: i64,
) -> Result<(), AppError> {
    write_attributed(conn, run_id, decisions, now, None)
}

fn write_attributed(
    conn: &Transaction<'_>,
    run_id: &str,
    decisions: Vec<DecisionWrite>,
    now: i64,
    attribution: Option<&DecisionAttribution>,
) -> Result<(), AppError> {
    let writer = Writer::new(conn, run_id, now)?;
    let record_only = !decisions.is_empty() && decisions.iter().all(|d| {
        matches!(d, DecisionWrite::Insert(d) if crate::orchestrator::m4_decision::record_only(d.kind))
    });
    for decision in decisions {
        match decision {
            DecisionWrite::Insert(decision) => {
                for option in &decision.options {
                    check_m4_choice(decision.kind, option.choice)?;
                }
                if decision
                    .options
                    .iter()
                    .any(|option| option.choice == DecisionChoiceKind::AcceptFindings)
                {
                    checked_harvest(
                        conn,
                        run_id,
                        decision.kind,
                        decision.step_id.as_deref(),
                        decision.task_card_id.as_deref(),
                    )?;
                }
                if matches!(
                    decision.kind,
                    DecisionKind::VerifyFailed
                        | DecisionKind::HarvestFindings
                        | DecisionKind::MergeConflict
                        | DecisionKind::ContractDrift
                ) && decision.task_card_id.is_none()
                {
                    return Err(AppError::new(
                        ErrorCode::InvalidArgument,
                        "This decision requires a task card",
                    ));
                }
                if decision.kind == DecisionKind::RaceInconclusive
                    && decision.task_card_id.is_some()
                {
                    return Err(AppError::new(
                        ErrorCode::InvalidArgument,
                        "A race decision must be run-scoped",
                    ));
                }
                let inserted = conn.execute(
                    "INSERT INTO decisions
                         (id, run_id, kind, state, task_card_id, step_id, anchor_span_id,
                          title, context_json, options_json, created_at, queued)
                     SELECT ?1, ?2, ?3, CASE WHEN busy THEN 'superseded' ELSE 'pending' END,
                         ?4, ?5, ?6, ?7, ?8, ?9, ?10, busy
                     FROM (SELECT EXISTS(SELECT 1 FROM decisions WHERE run_id=?2 AND state='pending') AS busy)",
                    params![
                        decision.id,
                        run_id,
                        encode_tag(decision.kind)?,
                        decision.task_card_id,
                        decision.step_id,
                        decision.anchor_span_id,
                        decision.title,
                        if matches!(decision.kind, DecisionKind::MergeConflict | DecisionKind::RaceInconclusive)
                            && serde_json::from_str::<Value>(&decision.context).is_ok_and(|v| v.is_object())
                        {
                            decision.context
                        } else {
                            encode_json(&decision.context)?
                        },
                        encode_json(&decision.options)?,
                        now
                    ],
                );
                if let Err(err) = inserted {
                    if err
                        .sqlite_error()
                        .is_some_and(|e| e.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE)
                    {
                        return Err(stale_with(
                            conn,
                            run_id,
                            &decision.id,
                            "A decision is already pending for this run",
                        ));
                    }
                    return Err(db_error(err));
                }
                if let Some(writer) = &writer {
                    record_opened(conn, writer, &decision.id)?;
                }
            }
            DecisionWrite::Resolve {
                id,
                expected_rev,
                resolution,
            } => {
                if attribution.is_none() && guarded_choice(resolution.choice) {
                    return Err(harvest_forbidden());
                }
                let record = resolve_inner(
                    conn,
                    Some(run_id),
                    &id,
                    expected_rev,
                    &resolution,
                    attribution.unwrap_or(&DecisionAttribution::local(resolution.actor)),
                    now,
                )?;
                if let Some(writer) = writer.as_ref().filter(|_| attribution.is_none()) {
                    write_resolution(writer, &record)?;
                }
            }
            DecisionWrite::Supersede { id, expected_rev } => {
                let changed = conn
                    .execute(
                        "UPDATE decisions SET state = 'superseded', rev = rev + 1
                     WHERE id = ?1 AND rev = ?2 AND run_id = ?3 AND state = 'pending'",
                        params![id, i64::try_from(expected_rev).ok(), run_id],
                    )
                    .map_err(db_error)?;
                if changed == 0 {
                    return Err(stale_with(
                        conn,
                        run_id,
                        &id,
                        "The pending decision has changed",
                    ));
                }
                if let Some(writer) = &writer {
                    writer.append(Kind::DecisionSuperseded, json!({"decision": id}), None)?;
                }
            }
            DecisionWrite::SupersedeObsolete { step_ids, card_ids } => {
                let count = conn
                    .execute(
                        "UPDATE decisions SET state='superseded', queued=0, rev=rev+1
                     WHERE run_id=?1 AND (queued=1 OR state='pending')
                       AND (step_id IN (SELECT value FROM json_each(?2))
                            OR task_card_id IN (SELECT value FROM json_each(?3)))",
                        params![run_id, encode_json(&step_ids)?, encode_json(&card_ids)?],
                    )
                    .map_err(db_error)?;
                if let Some(writer) = writer.as_ref().filter(|_| count != 0) {
                    writer.append(Kind::DecisionSuperseded, json!({"count": count}), None)?;
                }
            }
        }
    }
    if record_only {
        // Opening a subsystem decision must not perform DAG terminal cleanup.
        return Ok(());
    }
    activate_next(conn, run_id, now)
}

pub(crate) fn record_opened(
    conn: &Connection,
    writer: &Writer<'_, '_>,
    id: &str,
) -> Result<(), AppError> {
    let (kind, queued, rev): (String, bool, i64) = conn
        .query_row(
            "SELECT kind,queued,rev FROM decisions WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .map_err(db_error)?;
    writer.append(
        if queued {
            Kind::DecisionQueued
        } else {
            Kind::DecisionOpened
        },
        json!({"kind": kind, "decision": id, "rev": rev}),
        None,
    )?;
    if !queued && kind == "capacity_exhausted" {
        crate::orchestrator::events::capacity::preconsent(conn, writer, id, rev)?;
    }
    Ok(())
}

pub(crate) fn resolve_preconsent(
    tx: &Connection,
    writer: &Writer<'_, '_>,
    run: &str,
    id: &str,
    rev: i64,
    choice: Value,
) -> Result<(), AppError> {
    let resolution = DecisionResolution {
        choice: DecisionChoiceKind::WaitAndResume,
        note: None,
        actor: DecisionActor::System,
        choice_json: Some(choice),
    };
    let record = resolve_inner(
        tx,
        Some(run),
        id,
        rev as u64,
        &resolution,
        &DecisionAttribution::local(DecisionActor::System),
        now_utc_ms(),
    )?;
    write_resolution(writer, &record)
}

fn write_resolution(writer: &Writer<'_, '_>, record: &DecisionRecord) -> Result<(), AppError> {
    let d = &record.view;
    writer.append(
        Kind::DecisionResolved,
        json!({
            "decision": d.id, "kind": d.kind, "rev": d.rev, "choice": d.choice,
        }),
        None,
    )?;
    Ok(())
}

fn activate_next(conn: &Transaction<'_>, run: &str, now: i64) -> Result<(), AppError> {
    let terminal: bool = conn.query_row(
        "SELECT state IN ('completed','failed','cancelled') FROM orchestration_runs WHERE id=?1",
        [run], |row| row.get(0),
    ).map_err(db_error)?;
    if terminal {
        conn.execute(
            "UPDATE orchestration_runs SET pins_json=json_remove(pins_json,
                '$.awaiting_budget','$.budget_terminal')
             WHERE id=?1 AND (json_type(pins_json,'$.awaiting_budget') IS NOT NULL
                OR json_type(pins_json,'$.budget_terminal') IS NOT NULL)",
            [run],
        )
        .map_err(db_error)?;
        let count = conn
            .execute(
                "UPDATE decisions SET state='superseded', queued=0, rev=rev+1
             WHERE run_id=?1 AND (queued=1 OR state='pending')
               AND kind NOT IN ('merge_conflict','contract_drift','race_inconclusive')",
                [run],
            )
            .map_err(db_error)?;
        if let Some(writer) = Writer::new(conn, run, now)?.filter(|_| count != 0) {
            writer.append(Kind::DecisionSuperseded, json!({"count":count}), None)?;
        }
    }
    promote(conn, run, now, !terminal)
}

pub(crate) fn promote(
    conn: &Transaction<'_>,
    run: &str,
    now: i64,
    change_run: bool,
) -> Result<(), AppError> {
    if conn.execute(
        "UPDATE decisions SET state='pending', queued=0
         WHERE rowid=(SELECT rowid FROM decisions WHERE run_id=?1 AND queued=1 ORDER BY rowid LIMIT 1)
           AND NOT EXISTS(SELECT 1 FROM decisions WHERE run_id=?1 AND state='pending')",
        [run],
    ).map_err(db_error)? != 0 {
        if change_run && conn.query_row(
            "SELECT kind NOT IN ('merge_conflict','contract_drift','race_inconclusive')
             FROM decisions WHERE run_id=?1 AND state='pending'", [run], |r| r.get::<_,bool>(0)
        ).map_err(db_error)? {
        conn.execute(
            "UPDATE orchestration_runs SET resume_state=COALESCE(resume_state,state), state='awaiting_decision'
             WHERE id=?1 AND state<>'awaiting_decision'",
            [run],
        ).map_err(db_error)?;
        }
        if let Some(writer) = Writer::new(conn, run, now)? {
            let id: String = conn.query_row(
                "SELECT id FROM decisions WHERE run_id=?1 AND state='pending'", [run], |r| r.get(0),
            ).map_err(db_error)?;
            record_opened(conn, &writer, &id)?;
        }
    }
    Ok(())
}

pub(crate) fn resolve(
    conn: &Connection,
    run_id: Option<&str>,
    id: &str,
    expected_rev: u64,
    resolution: &DecisionResolution,
    attribution: &DecisionAttribution,
    now: i64,
) -> Result<DecisionRecord, AppError> {
    if guarded_choice(resolution.choice) {
        return Err(harvest_forbidden());
    }
    resolve_inner(conn, run_id, id, expected_rev, resolution, attribution, now)
}

// Preserve legacy option sets and replay semantics while keeping M4 choices
// exclusive to their owning kind. Stop remains common to all three.
fn check_m4_choice(kind: DecisionKind, choice: DecisionChoiceKind) -> Result<(), AppError> {
    use DecisionChoiceKind as C;
    use DecisionKind as D;

    let compatible = match kind {
        D::MergeConflict => matches!(choice, C::Mediate | C::EjectCard | C::Stop),
        D::ContractDrift => matches!(choice, C::RequeueWithNotice | C::AcceptDrift | C::Stop),
        D::RaceInconclusive => matches!(choice, C::PickWinner | C::Stop),
        _ => !matches!(
            choice,
            C::Mediate | C::EjectCard | C::RequeueWithNotice | C::AcceptDrift | C::PickWinner
        ),
    };
    if !compatible {
        return Err(AppError::new(
            ErrorCode::InvalidArgument,
            "Choice does not match the decision kind",
        ));
    }
    Ok(())
}

fn resolve_inner(
    conn: &Connection,
    run_id: Option<&str>,
    id: &str,
    expected_rev: u64,
    resolution: &DecisionResolution,
    attribution: &DecisionAttribution,
    now: i64,
) -> Result<DecisionRecord, AppError> {
    let pending_kind = conn
        .query_row(
            "SELECT kind FROM decisions WHERE id = ?1 AND rev = ?2
             AND (?3 IS NULL OR run_id = ?3) AND state = 'pending'",
            params![id, i64::try_from(expected_rev).ok(), run_id],
            |row| read_tag(row, 0),
        )
        .optional()
        .map_err(db_error)?;
    if let Some(kind) = pending_kind {
        check_m4_choice(kind, resolution.choice)?;
        if let Some(value) = resolution
            .choice_json
            .as_ref()
            .filter(|v| v.get("preconsent").is_some())
        {
            let pre = &value["preconsent"];
            let valid=kind==DecisionKind::CapacityExhausted
                && resolution.choice==DecisionChoiceKind::WaitAndResume
                && matches!(resolution.actor,DecisionActor::System) && attribution.actor_channel=="system"
                && pre["scheduleId"].as_str().is_some_and(|s|(1..=64).contains(&s.len()))
                && pre["consentAuditSeq"].as_i64().is_some_and(|n|n>0)
                && *value==json!({"resume":{"policy":"on_trigger"},"preconsent":{
                    "scheduleId":pre["scheduleId"],"consentAuditSeq":pre["consentAuditSeq"]}})
                && conn.query_row("SELECT EXISTS(SELECT 1 FROM decisions d JOIN orchestration_runs r ON r.id=d.run_id
                    WHERE d.id=?1 AND json_extract(r.pins_json,'$.raceSchedule.scheduleId')=?2
                    AND json_extract(r.pins_json,'$.raceSchedule.consentAuditSeq')=?3)",
                    params![id,pre["scheduleId"].as_str(),pre["consentAuditSeq"].as_i64()],|r|r.get::<_,bool>(0)).map_err(db_error)?;
            if !valid {
                return Err(AppError::new(
                    ErrorCode::InvalidArgument,
                    "Invalid choice_json.preconsent",
                ));
            }
        }
        if kind == DecisionKind::MergeConflict {
            let options: Vec<DecisionOption> = conn
                .query_row(
                    "SELECT options_json FROM decisions WHERE id=?1",
                    [id],
                    |r| read_json(r, 0),
                )
                .map_err(db_error)?;
            if !options
                .iter()
                .any(|o| o.choice == resolution.choice && o.disabled_reason.is_none())
            {
                return Err(AppError::new(
                    ErrorCode::InvalidArgument,
                    "Unavailable merge conflict option",
                ));
            }
        }
    }
    // Reservation owns the run revision. Only the successful scheduler CAS
    // clears the marker in the same transaction as this pending -> resolved write.
    let record = conn.query_row(
        &format!(
            "UPDATE decisions SET state = 'resolved', choice = ?4, choice_json = ?5,
                    note = ?6, actor = ?7, resolved_at = ?8, rev = rev + 1,
                    actor_device_id = ?9, actor_channel = ?10, request_id = ?11, actor_sig = ?12
             WHERE id = ?1 AND rev = ?2 AND (?3 IS NULL OR run_id = ?3) AND state = 'pending'
               AND NOT EXISTS (SELECT 1 FROM orchestration_runs r WHERE r.id=decisions.run_id
                   AND COALESCE(json_type(r.pins_json,'$.workflowProgress.cleanup_blocked'),'null')<>'null')
             RETURNING {COLUMNS}"
        ),
        params![
            id,
            i64::try_from(expected_rev).ok(),
            run_id,
            encode_tag(resolution.choice)?,
            resolution
                .choice_json
                .as_ref()
                .map(encode_json)
                .transpose()?,
            resolution.note,
            encode_tag(resolution.actor)?,
            now,
            attribution.actor_device_id,
            attribution.actor_channel,
            attribution.request_id,
            attribution.actor_sig
        ],
        decode,
    )
    .optional()
    .map_err(db_error)?;
    if let Some(record) = record {
        return Ok(record);
    }
    let local_run: Option<String>;
    let run = match run_id {
        Some(run) => run,
        None => {
            local_run = conn
                .query_row("SELECT run_id FROM decisions WHERE id=?1", [id], |r| {
                    r.get(0)
                })
                .optional()
                .map_err(db_error)?;
            local_run.as_deref().unwrap_or_default()
        }
    };
    Err(stale_with(
        conn,
        run,
        id,
        "The pending decision has changed",
    ))
}

fn harvest_forbidden() -> AppError {
    AppError::new(
        ErrorCode::GuardForbidden,
        "This decision requires guarded approval",
    )
}

fn guarded_choice(choice: DecisionChoiceKind) -> bool {
    matches!(
        choice,
        DecisionChoiceKind::ConfirmSeat
            | DecisionChoiceKind::RunWeakIsolation
            | DecisionChoiceKind::SwitchSeat
            | DecisionChoiceKind::AcceptFindings
            | DecisionChoiceKind::TrustAndRun
            | DecisionChoiceKind::SkipVerify
            | DecisionChoiceKind::AcceptUnverified
            | DecisionChoiceKind::UnlimitedThisRun
    )
}

pub(crate) fn checked_harvest(
    conn: &Connection,
    run: &str,
    kind: DecisionKind,
    step: Option<&str>,
    card: Option<&str>,
) -> Result<HarvestApproval, AppError> {
    match (kind, step, card) {
        (DecisionKind::HarvestFindings, Some(step), Some(card)) => {
            harvest_findings::for_step(conn, run, step, card)?.ok_or_else(harvest_forbidden)
        }
        _ => Err(harvest_forbidden()),
    }
}

fn missing() -> DecisionStaleDetail {
    DecisionStaleDetail {
        state: StaleState::Missing,
        current_rev: 0,
        actor_channel: None,
        actor_device_id: None,
        actor_device_name: None,
        actor_device_revoked: false,
        actor_path: None,
        resolved_at: None,
        choice: None,
    }
}

pub(crate) fn stale(message: &'static str) -> AppError {
    let mut error = AppError::new(ErrorCode::DecisionStale, message);
    error.detail = Some(json!(missing()));
    error
}

pub(crate) fn stale_with(
    conn: &Connection,
    run_id: &str,
    id: &str,
    message: impl Into<String>,
) -> AppError {
    let detail = conn
        .query_row(
            "SELECT d.state,d.rev,d.choice,d.actor_channel,d.actor_device_id,d.resolved_at,
                    json_extract(d.choice_json,'$.meta.path'),c.display_name,c.revoked_at IS NOT NULL
             FROM decisions d LEFT JOIN companion_devices c ON c.id=d.actor_device_id
             WHERE d.id=?1 AND d.run_id=?2",
            params![id, run_id],
            |row| {
                let state = match read_tag::<DecisionState>(row, 0)? {
                    DecisionState::Pending => StaleState::Pending,
                    DecisionState::Resolved => StaleState::Resolved,
                    DecisionState::Superseded => StaleState::Superseded,
                };
                let resolved_at: Option<i64> = row.get(5)?;
                let (channel, device_id, device_name, revoked) = if resolved_at.is_some() {
                    (
                        read_optional_tag::<Channel>(row, 3)?,
                        row.get(4)?,
                        row.get(7)?,
                        row.get(8)?,
                    )
                } else {
                    (None, None, None, false)
                };
                let path = match (channel, row.get::<_, Option<String>>(6)?.as_deref()) {
                    (Some(Channel::Desktop), _) => Some(StalePath::Desktop),
                    (Some(Channel::System), _) => Some(StalePath::System),
                    (Some(Channel::CompanionRelay), _) => Some(StalePath::Relay),
                    (Some(Channel::CompanionDirect), Some("tailnet")) => Some(StalePath::Tailnet),
                    (Some(Channel::CompanionDirect), Some("lan")) => Some(StalePath::Lan),
                    _ => None,
                };
                Ok(DecisionStaleDetail {
                    state,
                    current_rev: read_count(row, 1)?,
                    actor_channel: channel,
                    actor_device_id: device_id,
                    actor_device_name: device_name,
                    actor_device_revoked: revoked,
                    actor_path: path,
                    resolved_at,
                    choice: row.get(2)?,
                })
            },
        )
        .optional();
    match detail {
        Ok(detail) => {
            let mut error = AppError::new(ErrorCode::DecisionStale, message);
            error.detail = Some(json!(detail.unwrap_or_else(missing)));
            error
        }
        Err(error) => db_error(error),
    }
}

pub(super) fn for_run(conn: &Connection, run_id: &str) -> rusqlite::Result<Vec<DecisionView>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {COLUMNS} FROM decisions WHERE run_id = ?1 AND queued=0 ORDER BY created_at, id",
    ))?;
    let rows = stmt.query_map([run_id], decode_view)?;
    rows.collect()
}

fn decode_view(row: &Row<'_>) -> rusqlite::Result<DecisionView> {
    Ok(DecisionView {
        id: row.get(0)?,
        kind: read_tag(row, 2)?,
        state: read_tag(row, 3)?,
        task_card_id: row.get(4)?,
        step_id: row.get(5)?,
        anchor_span_id: row.get(6)?,
        title: row.get(7)?,
        context: match read_json::<Value>(row, 8)? {
            Value::Object(context)
                if matches!(
                    read_tag::<DecisionKind>(row, 2)?,
                    DecisionKind::BudgetExceeded
                        | DecisionKind::MergeConflict
                        | DecisionKind::RaceInconclusive
                ) =>
            {
                Value::Object(context).to_string()
            }
            _ => read_json(row, 8)?,
        },
        options: read_json(row, 9)?,
        choice: read_optional_tag(row, 10)?,
        note: row.get(11)?,
        created_at: row.get(12)?,
        resolved_at: row.get(13)?,
        resolved_by_channel: row.get::<_, Option<String>>(16)?.and(row.get(18)?),
        resolved_by_device_id: row.get(17)?,
        rev: read_count(row, 14)?,
    })
}

pub(crate) fn decode(row: &Row<'_>) -> rusqlite::Result<DecisionRecord> {
    Ok(DecisionRecord {
        run_id: row.get(1)?,
        view: decode_view(row)?,
        choice_json: read_optional_json(row, 15)?,
        actor: read_optional_tag(row, 16)?,
        attribution: RecordedAttribution {
            actor_device_id: row.get(17)?,
            actor_channel: row.get(18)?,
            request_id: row.get(19)?,
            actor_sig: row.get(20)?,
        },
    })
}
