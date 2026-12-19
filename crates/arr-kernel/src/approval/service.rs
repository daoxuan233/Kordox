//! The only entry for new privileged commands and mailbox decisions.
//! ActionRequest implementations are server code, never deserialized action descriptors.
use arr_kernel_api::{ActorContext, ActorKind, AuditOutcome, Authorization, ConfirmReason, Tier};
use arr_types::{ExecutionSeat, WorkflowSlot};
use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{
    confirm, grants,
    guard::{Action, AdmissionTarget, Guard},
};
use crate::{
    error::{AppError, ErrorCode},
    ipc::dto::{
        CardVerifyOverrideReq, DecisionChoiceKind, DecisionKind, DecisionState,
        OrchestrationRunView, ReviewSeverity, ReviewVerdict, SeatNetworkSetReq, SeatNetworkView,
        SlotSeatsSetReq, VerifyMode, VerifyState,
    },
    policy::{PlacementRule, PlacementTarget, PolicyEngine},
    storage::{
        repo::{
            approval_audit::{db_error, encode_tag},
            custom_drivers,
            decisions::{
                checked_harvest, decode, frozen_profile, stale, stale_with, CheckedDecision,
                DecisionSubmission, COLUMNS,
            },
            orchestration,
            slot_seats::{self, SlotSeatPlan},
            verify_profiles,
        },
        Storage,
    },
};

mod sealed {
    pub trait Request {}
    impl Request for super::DecisionSubmission {}
    impl Request for super::ProbeRequest {}
    impl Request for super::PlacementRequest {}
    impl Request for super::SlotSeatsChange {}
    impl Request for super::NetworkChange {}
    impl Request for super::RevokeSeat {}
    impl Request for super::IsolationRequest {}
    impl Request for super::WriteSeatRequest {}
    impl Request for super::ModeOverride {}
}

pub(crate) trait ActionRequest: sealed::Request + Send + 'static {
    type Checked;
    fn identity(&self) -> (ActorContext, &'static str, String);
    fn decision(&self) -> Option<&crate::ipc::dto::OrchDecideReq> {
        None
    }
    fn inspect(&self, guard: &mut Guard, tx: &Transaction<'_>) -> Result<Self::Checked, AppError>;
}

pub(crate) async fn run_guarded<R: ActionRequest, T: Send + 'static>(
    db: &Storage,
    request: R,
    execute: impl FnOnce(&mut Guard, &Transaction<'_>, R::Checked) -> Result<T, AppError>
        + Send
        + 'static,
) -> Result<T, AppError> {
    let (actor, name, target) = request.identity();
    db.guarded(Guard::pending(actor, name, target), move |guard, tx| {
        // The mailbox can also report a stale transition after inspection. Enrich it
        // here, on the same writer connection, and only after actual authorization.
        let result = request
            .inspect(guard, tx)
            .and_then(|checked| execute(guard, tx, checked));
        match (result, request.decision()) {
            (Err(error), Some(req))
                if error.code == ErrorCode::DecisionStale && guard.authorized() =>
            {
                Err(stale_with(tx, &req.run_id, &req.decision_id, error.message))
            }
            (result, _) => result,
        }
    })
    .await
}

pub(crate) fn conflict() -> AppError {
    AppError::new(
        ErrorCode::IdempotencyConflict,
        "Request ID belongs to a different operation",
    )
}

pub(crate) struct SlotSeatsChange(pub ActorContext, pub SlotSeatsSetReq);

impl ActionRequest for SlotSeatsChange {
    type Checked = (Authorization, SlotSeatPlan, SlotSeatPlan);

    fn identity(&self) -> (ActorContext, &'static str, String) {
        let actor = self.0.clone().fill_request_id(self.1.request_id.clone());
        let action = Action::PolicyChange.descriptor(slot_seats::KEY.into());
        (actor, action.name, action.target_id)
    }

    fn inspect(&self, guard: &mut Guard, tx: &Transaction<'_>) -> Result<Self::Checked, AppError> {
        guard.action = Action::PolicyChange.descriptor(slot_seats::KEY.into());
        let req = &self.1;
        if guard.actor.request_id() != Some(req.request_id.as_str()) {
            return Err(conflict());
        }
        let prev = SlotSeatPlan::load(tx)?;
        let next = prev.replacement(req)?;
        let used: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM approval_audit WHERE request_id=?1 AND outcome='succeeded')",
            [&req.request_id], |row| row.get(0),
        ).map_err(db_error)?;
        if used {
            return Err(conflict());
        }
        let permit = guard.check(
            tx,
            None,
            "Change default workflow seats? This does not grant write or network access.",
            &json!({"key": slot_seats::KEY, "requestId": req.request_id,
                    "previous_value": prev, "new_value": next}),
            req.confirm.as_ref(),
        )?;
        Ok((permit, prev, next))
    }
}

struct NetworkChange(ActorContext, SeatNetworkSetReq);

impl ActionRequest for NetworkChange {
    type Checked = (Authorization, grants::NetworkPolicy, Value);

    fn identity(&self) -> (ActorContext, &'static str, String) {
        let actor = self.0.clone().fill_request_id(self.1.request_id.clone());
        let action =
            Action::NetworkAccess(self.1.level).descriptor(grants::network_scope(&self.1.seat));
        (actor, action.name, action.target_id)
    }

    fn inspect(&self, guard: &mut Guard, tx: &Transaction<'_>) -> Result<Self::Checked, AppError> {
        let req = &self.1;
        guard.action =
            Action::NetworkAccess(req.level).descriptor(grants::network_scope(&req.seat));
        let permit = guard.authorize(tx, None)?;
        grants::validate_network_seat(&req.seat)?;
        let policy = grants::NetworkPolicy::new(req.level, &req.hosts)?;
        let used: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM approval_audit WHERE request_id=?1 AND outcome='succeeded')",
            [&req.request_id], |r| r.get(0),
        ).map_err(db_error)?;
        if guard.actor.request_id() != Some(req.request_id.as_str()) || used {
            return Err(conflict());
        }
        // Bind outstanding challenges to the last change, including revocation.
        let previous: Option<i64> = tx
            .query_row(
                "SELECT MAX(seq) FROM approval_audit WHERE target_id=?1 AND outcome='succeeded'
                 AND action IN ('seat.network_access','seat.revoke')",
                [&guard.action.target_id],
                |r| r.get(0),
            )
            .map_err(db_error)?;
        let payload = json!({
            "seat": req.seat, "scope": guard.action.target_id, "requestId": req.request_id,
            "previousAuditSeq": previous, "new_value": policy, "reason": guard.action.confirm,
        });
        if let Some(reason) = guard.action.confirm {
            confirm::require(
                reason,
                guard.action.tier,
                &policy.summary(&guard.action.target_id),
                &payload,
                req.confirm.as_ref(),
            )?;
        } else if req.confirm.is_some() {
            return Err(AppError::new(
                ErrorCode::ConfirmDigestMismatch,
                "Unexpected network confirmation",
            ));
        }
        Ok((permit, policy, payload))
    }
}

impl Storage {
    pub async fn seat_network_set(
        &self,
        actor: ActorContext,
        req: SeatNetworkSetReq,
    ) -> Result<SeatNetworkView, AppError> {
        run_guarded(
            self,
            NetworkChange(actor, req),
            |guard, tx, (_permit, policy, payload)| {
                let seq = guard.append(tx, AuditOutcome::Succeeded, payload)?;
                policy.remember(tx, &guard.action.target_id, seq)
            },
        )
        .await
    }
}

pub(crate) struct PlacementRequest(pub String, pub ActorContext);

impl ActionRequest for PlacementRequest {
    type Checked = ();

    fn identity(&self) -> (ActorContext, &'static str, String) {
        (self.1.clone(), "placement.confirm", self.0.clone())
    }

    fn inspect(&self, guard: &mut Guard, _: &Transaction<'_>) -> Result<(), AppError> {
        guard.action = Action::PlacementConfirm.descriptor(self.0.clone());
        Ok(())
    }
}

pub(crate) struct IsolationRequest {
    pub actor: ActorContext,
    pub session_id: String,
    pub payload: Value,
    pub confirm: Option<arr_kernel_api::ConfirmGate>,
}

impl ActionRequest for IsolationRequest {
    type Checked = (Authorization, String, Value);

    fn identity(&self) -> (ActorContext, &'static str, String) {
        (self.actor.clone(), "run.isolation", self.session_id.clone())
    }

    fn inspect(&self, guard: &mut Guard, tx: &Transaction<'_>) -> Result<Self::Checked, AppError> {
        let isolation = &self.payload["isolation"];
        let direct = isolation["mode"] == "direct";
        let hooks = isolation["allowRepoHooks"] == true;
        if hooks && guard.actor.channel().is_companion() {
            guard.action = Action::TrustRepoHooks.descriptor(self.session_id.clone());
            guard.authorize(tx, None)?;
        }
        let (action, summary) = match (direct, hooks) {
            (true, true) => (Action::UnsandboxedWrite, "Allow direct writes to the project without isolation and enable repository Git hooks? The shadow snapshot covers tracked and unignored files only."),
            (true, false) => (Action::UnsandboxedWrite, "Allow direct writes to the project without isolation? The shadow snapshot covers tracked and unignored files only."),
            (false, true) => (Action::TrustRepoHooks, "Allow repository Git hooks to run during execution?"),
            _ => return Err(stale("Missing isolation override")),
        };
        guard.action = action.descriptor(self.session_id.clone());
        let (project, root): (String, String) = tx.query_row(
            "SELECT p.id,p.root_path FROM sessions s JOIN projects p ON s.project_id=p.id WHERE s.id=?1",
            [&self.session_id], |row| Ok((row.get(0)?, row.get(1)?))).map_err(db_error)?;
        if self.payload["projectId"] != project || self.payload["projectRoot"] != root {
            return Err(stale("Isolation target changed"));
        }
        let permit = guard.check(
            tx,
            Some(&project),
            summary,
            &self.payload,
            self.confirm.as_ref(),
        )?;
        Ok((permit, project, isolation.clone()))
    }
}

// Built-in workflows have no DAG decision queue. Bind their first-use gate to the same seat grant.
pub(crate) struct WriteSeatRequest {
    pub actor: ActorContext,
    pub project_id: String,
    pub seat: ExecutionSeat,
    pub confirm: Option<arr_kernel_api::ConfirmGate>,
}

impl ActionRequest for WriteSeatRequest {
    type Checked = Option<ExecutionSeat>;

    fn identity(&self) -> (ActorContext, &'static str, String) {
        (
            self.actor.clone(),
            "run.unsandboxed_write",
            self.seat.scope_key(),
        )
    }

    fn inspect(&self, guard: &mut Guard, tx: &Transaction<'_>) -> Result<Self::Checked, AppError> {
        use crate::storage::repo::exe_caps;
        let seat = &self.seat;
        guard.action = Action::UnsandboxedWrite.descriptor(seat.scope_key());
        if seat.device_id != "local" {
            exe_caps::check_remote(tx, &seat.executable_id, &seat.device_id, true)?;
        }
        let caps = exe_caps::get(tx, &seat.executable_id, &seat.device_id)?
            .filter(|c| c.can_edit(&seat.device_id))
            .ok_or_else(|| {
                AppError::new(
                    ErrorCode::ExecutionModeForbidden,
                    "Run exe_caps_probe to verify headless editing on this device first",
                )
            })?;
        let scope = &guard.action.target_id;
        if caps.sandboxed(&seat.device_id)
            || crate::storage::seat_grant_seq(tx, scope, scope, guard.action.name)?.is_some()
        {
            return Ok(None);
        }
        guard.check(
            tx,
            self.actor
                .channel()
                .is_companion()
                .then_some(self.project_id.as_str()),
            "Allow writes without a verified sandbox for this seat on this device?",
            &json!({"seat":seat, "scope":seat.scope_key()}),
            self.confirm.as_ref(),
        )?;
        Ok(Some(seat.clone()))
    }
}

pub(crate) async fn approve_write(db: &Storage, request: WriteSeatRequest) -> Result<(), AppError> {
    run_guarded(db, request, commit_write).await
}

fn commit_write(
    guard: &mut Guard,
    tx: &Transaction<'_>,
    checked: Option<ExecutionSeat>,
) -> Result<(), AppError> {
    if let Some(seat) = checked {
        let seq = guard.append(tx, AuditOutcome::Succeeded, json!({"seat":seat}))?;
        grants::remember_seat(tx, &seat, ConfirmReason::UnsandboxedWrite, seq)?;
    }
    Ok(())
}

pub(crate) fn commit_isolation(
    guard: &Guard,
    tx: &Transaction<'_>,
    (permit, project, isolation): (Authorization, String, Value),
    run: &str,
) -> Result<(), AppError> {
    guard.succeeded(
        tx,
        permit,
        json!({"projectId": project, "runId": run, "isolation": isolation}),
        guard.action.name,
        "session",
        json!({"projectId": project, "runId": run}),
    )
}

pub(crate) struct DispatchApproval {
    pub guard: Guard,
    pub project: String,
    pub payload: Value,
    pub confirm: Option<arr_kernel_api::ConfirmGate>,
}

impl DispatchApproval {
    pub(crate) async fn preflight(self, db: &Storage) -> Result<Self, AppError> {
        db.guarded(self.guard.clone(), move |guard, tx| {
            guard.check(
                tx,
                Some(&self.project),
                "Confirm task dispatch",
                &self.payload,
                self.confirm.as_ref(),
            )?;
            Ok(self)
        })
        .await
    }

    pub(crate) async fn admit(
        self,
        db: &Storage,
        seat: Option<WriteSeatRequest>,
        isolation: Option<IsolationRequest>,
        run: String,
    ) -> Result<(), AppError> {
        // Roll back the seat grant and all successes together. Leave the failing
        // action on the guard for the independent rejection audit.
        db.guarded(self.guard, move |guard, tx| {
            let dispatch = guard.action.clone();
            let project = AdmissionTarget::Session.project(tx, &dispatch.target_id)?;
            if project.as_deref() != Some(self.project.as_str()) {
                guard.precheck_scope(tx, project.as_deref())?;
                return Err(stale("Dispatch project changed"));
            }
            if let Some(seat) = seat {
                let checked = seat.inspect(guard, tx)?;
                commit_write(guard, tx, checked)?;
            }
            if let Some(isolation) = isolation {
                let checked = isolation.inspect(guard, tx)?;
                commit_isolation(guard, tx, checked, &run)?;
            }
            guard.action = dispatch;
            guard.admit(tx, project.as_deref(), &self.payload, self.confirm.as_ref())
        })
        .await
    }
}

impl ActionRequest for DecisionSubmission {
    type Checked = CheckedDecision;

    fn decision(&self) -> Option<&crate::ipc::dto::OrchDecideReq> {
        Some(&self.req)
    }

    fn identity(&self) -> (ActorContext, &'static str, String) {
        (
            self.actor.clone(),
            "decision.resolve",
            self.req.decision_id.clone(),
        )
    }

    fn inspect(
        &self,
        guard: &mut Guard,
        tx: &Transaction<'_>,
    ) -> Result<CheckedDecision, AppError> {
        let req = &self.req;
        if req.run_id.trim().is_empty()
            || req.decision_id.trim().is_empty()
            || self.actor.request_id() != Some(req.request_id.as_str())
        {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "Invalid decision target or request ID",
            ));
        }
        if req.choice == DecisionChoiceKind::RunWeakIsolation {
            guard.action = Action::OrchestrationDecision(Some(ConfirmReason::RunWeakIsolation))
                .descriptor(req.decision_id.clone());
            if guard.actor.channel() != arr_kernel_api::Channel::Desktop
                || guard.actor.kind() != ActorKind::User
            {
                return Err(grants::forbidden("DesktopOnly"));
            }
        }
        if req.choice == DecisionChoiceKind::AcceptFindings {
            guard.action = Action::AcceptHarvestFindings {
                out_of_scope: false,
            }
            .descriptor(req.decision_id.clone());
        }
        if guard.actor.channel().is_companion() {
            let project: Option<String> = tx
                .query_row(
                    "SELECT project_id FROM orchestration_runs WHERE id=?1",
                    [&req.run_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(db_error)?;
            guard.precheck_scope(tx, project.as_deref())?;
        }
        let existing = tx
            .query_row(
                &format!("SELECT {COLUMNS} FROM decisions WHERE request_id=?1"),
                [&req.request_id],
                decode,
            )
            .optional()
            .map_err(db_error)?;
        if let Some(row) = existing {
            if req.choice == DecisionChoiceKind::RunWeakIsolation {
                return Err(stale("Weak isolation confirmation already consumed"));
            }
            let saved = row.choice_json.unwrap_or_default();
            let actor_kind = saved
                .get("approvalActorKind")
                .cloned()
                .unwrap_or(json!("user"));
            if row.run_id != req.run_id
                || row.view.id != req.decision_id
                || row.attribution.actor_channel != encode_tag(guard.actor.channel())?
                || row.attribution.actor_device_id.as_deref() != guard.actor.device_id()
                || actor_kind != json!(guard.actor.kind())
                || guard.actor.kind() != ActorKind::User
                || !matches!(
                    row.actor,
                    Some(crate::storage::repo::decisions::DecisionActor::User)
                )
            {
                return Err(conflict());
            }
            let tier: Tier = serde_json::from_value(saved["approvalTier"].clone())
                .map_err(|_| stale("Invalid decision receipt"))?;
            let reason =
                serde_json::from_value(saved["approvalRequest"]["confirm"]["reason"].clone())
                    .map_err(|_| stale("Invalid decision receipt"))?;
            if saved.get("approvalRequest")
                != Some(&self.fingerprint(reason).map_err(|_| conflict())?)
            {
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
            let project: String = tx
                .query_row(
                    "SELECT project_id FROM orchestration_runs WHERE id=?1",
                    [&req.run_id],
                    |r| r.get(0),
                )
                .map_err(db_error)?;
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
            let receipt = serde_json::from_value(saved["approvalReceipt"].clone())
                .map_err(|_| stale("Missing decision receipt"))?;
            guard.replayed(tx, permit)?;
            return Ok(CheckedDecision::Replay(receipt));
        }
        if tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM approval_audit WHERE request_id=?1
            AND outcome='succeeded')",
                [&req.request_id],
                |row| row.get::<_, bool>(0),
            )
            .map_err(db_error)?
        {
            return Err(conflict());
        }
        let view = orchestration::run_view(tx, &req.run_id)?;
        let decision = view.decisions.iter().find(|d| d.id == req.decision_id);
        let choice = decision.and_then(|d| d.options.iter().find(|o| o.choice == req.choice));
        let blocking = decision.is_some_and(|d| {
            view.reviews.iter().any(|r| {
                d.step_id.as_ref() == Some(&r.reviewer_step_id)
                    && (r.verdict == Some(ReviewVerdict::Blocking)
                        || r.points
                            .iter()
                            .any(|p| p.severity == ReviewSeverity::Blocking))
            })
        });
        let Some(decision) =
            decision.filter(|d| d.rev == req.rev && d.state == DecisionState::Pending)
        else {
            if !matches!(
                req.choice,
                DecisionChoiceKind::AcceptFindings | DecisionChoiceKind::RunWeakIsolation
            ) {
                guard.action =
                    Action::OrchestrationDecision(None).descriptor(req.decision_id.clone());
            }
            guard.authorize(tx, Some(&view.project_id))?;
            return Err(stale("Decision ID or revision is stale"));
        };
        let seat = if req.choice == DecisionChoiceKind::ConfirmSeat {
            let pending = SeatChallenge::from_view(&view, &req.decision_id)?;
            pending.revalidate(tx, &view)?;
            Some(pending)
        } else {
            None
        };
        let reason = if let Some(challenge) = &seat {
            Some(challenge.reason)
        } else if req.choice == DecisionChoiceKind::RunWeakIsolation {
            Some(ConfirmReason::RunWeakIsolation)
        } else if req.choice == DecisionChoiceKind::TrustAndRun {
            Some(ConfirmReason::VerifyTrust)
        } else if req.choice == DecisionChoiceKind::AcceptUnverified {
            Some(ConfirmReason::AcceptUnverified)
        } else if req.choice == DecisionChoiceKind::AcceptFindings {
            Some(ConfirmReason::HarvestFindings)
        } else {
            match req.choice {
                DecisionChoiceKind::AcceptCurrent
                    if blocking || choice.is_some_and(|o| o.requires_confirm) =>
                {
                    Some(ConfirmReason::AcceptBlockingReview)
                }
                DecisionChoiceKind::Resume | DecisionChoiceKind::RetryStep
                    if choice.is_some_and(|o| o.requires_confirm)
                        || (req.choice == DecisionChoiceKind::Resume
                            && decision.kind == DecisionKind::AppRestarted
                            && crate::orchestrator::builtin_remote_resume(tx, &view)?) =>
                {
                    Some(ConfirmReason::RemoteRedispatch)
                }
                _ => None,
            }
        };
        let harvest = if req.choice == DecisionChoiceKind::AcceptFindings {
            Some(checked_harvest(
                tx,
                &view.id,
                decision.kind,
                decision.step_id.as_deref(),
                decision.task_card_id.as_deref(),
            )?)
        } else {
            None
        };
        let action = if let Some(approval) = &harvest {
            Action::AcceptHarvestFindings {
                out_of_scope: approval.tier() == Tier::T3,
            }
        } else if let Some(challenge) = &seat {
            challenge.action()?
        } else {
            match req.choice {
                DecisionChoiceKind::TrustAndRun => Action::VerifyTrust,
                DecisionChoiceKind::SkipVerify | DecisionChoiceKind::AcceptUnverified => {
                    Action::VerifySkip(req.choice == DecisionChoiceKind::AcceptUnverified)
                }
                _ => Action::OrchestrationDecision(reason),
            }
        };
        let target = match &seat {
            Some(challenge) => challenge.seat.scope_key(),
            None if req.choice == DecisionChoiceKind::TrustAndRun => view
                .verify_profile_id
                .clone()
                .unwrap_or_else(|| decision.id.clone()),
            None => decision.id.clone(),
        };
        guard.action = action.descriptor(target);
        if matches!(
            req.choice,
            DecisionChoiceKind::Resume | DecisionChoiceKind::RetryStep
        ) {
            let span = decision.anchor_span_id.as_deref();
            guard.action.external_approval_only = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM orchestration_runs WHERE id=?1
                               AND external_approval_only)
                     OR EXISTS(SELECT 1 FROM execution_spans WHERE id=?2
                               AND external_approval_only)",
                    params![req.run_id, span],
                    |r| r.get::<_, bool>(0),
                )
                .map_err(db_error)?;
            // Redispatch is forbidden even when the local card omits Resume.
            if guard.action.external_approval_only {
                guard.authorize(tx, Some(&view.project_id))?;
            }
        }
        if req.note.as_ref().is_some_and(|s| s.chars().count() > 2000) {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "Decision note exceeds 2000 characters",
            ));
        }
        if choice.is_none_or(|option| option.disabled_reason.is_some()) {
            return Err(AppError::new(
                ErrorCode::OrchInvalidTransition,
                "Decision choice is unavailable",
            ));
        }
        let mut preview = None;
        let (summary, payload) = if req.choice == DecisionChoiceKind::RunWeakIsolation {
            let step = view
                .steps
                .iter()
                .find(|s| {
                    Some(&s.id) == decision.step_id.as_ref()
                        && s.state == crate::ipc::dto::StepState::Pending
                        && s.span_id.is_some()
                        && s.span_id == decision.anchor_span_id
                })
                .ok_or_else(|| stale("Sandbox attempt changed"))?;
            if decision.kind!=DecisionKind::SandboxUnavailable || req.options.is_some() ||
                !tx.query_row("SELECT EXISTS(SELECT 1 FROM orchestration_runs r JOIN json_each(r.pins_json,'$.awaiting_sandbox') m
                    JOIN execution_spans e ON e.id=m.value WHERE r.id=?1 AND m.key=?2 AND m.value=?3
                    AND e.dispatched_at IS NULL AND e.state='interrupted' AND e.runner='local')",
                    params![view.id,step.id,step.span_id],|r|r.get::<_,bool>(0)).map_err(db_error)?{
                return Err(stale("Not a parked local sandbox attempt"));
            }
            (
                "Run this attempt without OS filesystem or network isolation?",
                json!({
                    "runId":view.id,"decisionId":decision.id,"rev":req.rev.to_string(),"stepId":step.id,
                    "attempt":step.attempt,"choice":req.choice
                }),
            )
        } else if let Some(approval) = &harvest {
            let findings = approval.summary();
            let payload =
                json!({"decisionId":decision.id,"rev":req.rev.to_string(),"harvest":findings});
            preview = Some(("harvest", findings));
            (
                "Confirm each listed harvest finding before integrating this commit",
                payload,
            )
        } else if let Some(challenge) = seat {
            let payload = json!({
                "decisionId":decision.id, "rev":req.rev.to_string(),
                "runId":view.id, "cardKey":challenge.card_key, "nodeId":challenge.node_id,
                "rule":challenge.rule, "provider":challenge.provider, "model":challenge.model,
                "executable":challenge.seat.executable_id, "deviceId":challenge.seat.device_id,
                "local":challenge.seat.device_id == "local", "seat":challenge.seat,
                "slot":challenge.slot, "unverified":challenge.unverified,
            });
            preview = Some(("placement", payload.clone()));
            let summary = match challenge.reason {
                ConfirmReason::UnsandboxedWrite => {
                    "此席位的沙箱未经验证。允许它在此设备上写入任务卡范围内的文件？"
                }
                ConfirmReason::UnverifiedSeat => "此席位的模型未经实测。允许在此设备上使用？",
                _ => "确认本次任务卡的席位和设备选择？",
            };
            (summary, payload)
        } else if req.choice == DecisionChoiceKind::TrustAndRun {
            guard.authorize(tx, Some(&view.project_id))?;
            let profile = frozen_profile(tx, &view)?;
            if profile.source == verify_profiles::VerifyProfileSource::UserSettings
                || decision.kind != DecisionKind::VerifyUntrusted
            {
                return Err(AppError::new(
                    ErrorCode::GuardForbidden,
                    "Invalid verification trust target",
                ));
            }
            let payload = confirm::verify_trust_payload(
                &decision.id,
                req.rev,
                &profile.id,
                &profile.config_sha256,
                &decision.context,
            );
            preview = Some(("verification", payload.clone()));
            (
                "信任并执行所列验证命令？命令会在本机运行仓库代码，当前没有操作系统级隔离或断网。",
                payload,
            )
        } else {
            confirm::decision_request(req, reason)
        };
        let permit = guard
            .check(
                tx,
                Some(&view.project_id),
                summary,
                &payload,
                req.supplied_gate()?,
            )
            .map_err(|mut error| {
                if error.code == ErrorCode::ConfirmationRequired {
                    if let (Some(detail), Some((key, value))) = (&mut error.detail, preview) {
                        detail[key] = value;
                    }
                }
                error
            })?;
        Ok(CheckedDecision::Ready(permit, harvest, view.project_id))
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SeatChallenge {
    pub run_id: String,
    pub card_key: String,
    pub node_id: String,
    pub slot: WorkflowSlot,
    pub seat: ExecutionSeat,
    pub provider: String,
    pub model: Option<String>,
    pub rule: Option<PlacementRule>,
    pub reason: ConfirmReason,
    pub unverified: Vec<String>,
}

impl SeatChallenge {
    pub(crate) fn target(&self) -> PlacementTarget<'_> {
        PlacementTarget::new(
            Some(&self.provider),
            &self.seat.executable_id,
            self.model.as_deref(),
            &self.seat.device_id,
            self.seat.device_id == "local",
        )
    }

    pub(crate) fn from_view(view: &OrchestrationRunView, id: &str) -> Result<Self, AppError> {
        let decision = view
            .decisions
            .iter()
            .find(|d| d.id == id && d.kind == DecisionKind::SeatConfirm)
            .ok_or_else(|| stale("Missing seat decision"))?;
        let challenge: Self =
            serde_json::from_str(&decision.context).map_err(|_| stale("Invalid seat decision"))?;
        let step = view
            .steps
            .iter()
            .find(|s| Some(&s.id) == decision.step_id.as_ref())
            .ok_or_else(|| stale("Missing seat step"))?;
        let key = view
            .task_cards
            .iter()
            .find(|c| Some(&c.id) == step.task_card_id.as_ref())
            .map_or(challenge.node_id.as_str(), |card| card.card_key.as_str());
        if challenge.run_id != view.id
            || key != challenge.card_key
            || step.workflow_node_id.as_ref() != Some(&challenge.node_id)
            || step.task_card_id != decision.task_card_id
            || !view.route.iter().any(|r| {
                r.workflow_node_id == step.workflow_node_id
                    && r.seat.as_ref() == Some(&challenge.seat)
            })
        {
            return Err(stale("Seat, run or card changed"));
        }
        Ok(challenge)
    }

    fn revalidate(
        &self,
        tx: &Transaction<'_>,
        view: &OrchestrationRunView,
    ) -> Result<(), AppError> {
        let policy = current_policy(tx)?;
        if policy.confirm_rule(self.target())? != self.rule.as_ref() {
            return Err(stale("Placement rule changed"));
        }
        let node = view
            .workflow_template
            .as_ref()
            .and_then(|spec| spec.nodes.iter().find(|node| node.id == self.node_id))
            .ok_or_else(|| stale("Seat node changed"))?;
        if self.seat.device_id != "local" {
            crate::storage::repo::exe_caps::check_remote(
                tx,
                &self.seat.executable_id,
                &self.seat.device_id,
                node.write_permission == crate::orchestrator::workflow::WriteScope::SandboxWrite,
            )?;
        }
        if node.write_permission == crate::orchestrator::workflow::WriteScope::SandboxWrite {
            let caps = crate::storage::repo::exe_caps::get(
                tx,
                &self.seat.executable_id,
                &self.seat.device_id,
            )?
            .ok_or_else(|| stale("Missing seat evidence"))?;
            if !caps.can_edit(&self.seat.device_id)
                || (self.reason == ConfirmReason::UnsandboxedWrite
                    && caps.sandboxed(&self.seat.device_id))
            {
                return Err(stale("Seat evidence changed"));
            }
        } else if self.reason == ConfirmReason::UnsandboxedWrite {
            return Err(stale("Read-only seat"));
        }
        if (self.reason == ConfirmReason::PlacementConfirm && self.rule.is_none())
            || (self.reason == ConfirmReason::UnverifiedSeat
                && !node
                    .binding
                    .as_ref()
                    .is_some_and(|b| b.allow_unverified_models))
        {
            return Err(stale("Seat authorization changed"));
        }
        Ok(())
    }

    fn action(&self) -> Result<Action, AppError> {
        match self.reason {
            ConfirmReason::PlacementConfirm => Ok(Action::PlacementConfirm),
            ConfirmReason::UnverifiedSeat => Ok(Action::UnverifiedSeatAccept),
            ConfirmReason::UnsandboxedWrite => Ok(Action::UnsandboxedWrite),
            _ => Err(stale("Unexpected seat decision reason")),
        }
    }

    pub(crate) fn remember(&self, tx: &Transaction<'_>, seq: i64) -> Result<(), AppError> {
        if self.reason != ConfirmReason::PlacementConfirm {
            grants::remember_seat(tx, &self.seat, self.reason, seq)?;
        }
        Ok(())
    }
}

pub(crate) fn current_policy(tx: &Transaction<'_>) -> Result<PolicyEngine, AppError> {
    let (id, rules, updated_at): (String, String, i64) = tx
        .query_row(
            "SELECT id,rules_json,updated_at FROM policy_profiles WHERE active=1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .map_err(db_error)?;
    let invalid = |_| stale("Invalid active policy");
    Ok(PolicyEngine::new(crate::policy::PolicyProfile {
        id: serde_json::from_value(json!(id)).map_err(invalid)?,
        active: true,
        rules: crate::policy::legacy::decode_rules(&rules).map_err(invalid)?,
        passthrough_allowlist: Default::default(),
        updated_at,
    }))
}

struct ModeOverride(ActorContext, CardVerifyOverrideReq);

impl ActionRequest for ModeOverride {
    type Checked = Option<(Authorization, Value)>;

    fn identity(&self) -> (ActorContext, &'static str, String) {
        let actor = self.0.clone().fill_request_id(self.1.request_id.clone());
        (actor, "verify.mode_override", self.1.task_card_id.clone())
    }

    fn inspect(&self, guard: &mut Guard, tx: &Transaction<'_>) -> Result<Self::Checked, AppError> {
        let req = &self.1;
        let action = match req.mode {
            VerifyMode::Skip => Action::VerifySkip(true),
            VerifyMode::Required | VerifyMode::Advisory => Action::VerifyModeOverride,
        };
        guard.action = action.descriptor(req.task_card_id.clone());
        if guard.actor.request_id() != Some(req.request_id.as_str()) {
            return Err(conflict());
        }
        let view = orchestration::run_view(tx, &req.run_id)?;
        let project = Some(view.project_id.as_str());
        let receipt = tx
            .query_row(
                "SELECT action,target_id,tier,actor_kind,channel,actor_device_id,detail_json
             FROM approval_audit WHERE request_id=?1 AND outcome='succeeded'",
                [&req.request_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, String>(4)?,
                        row.get::<_, Option<String>>(5)?,
                        row.get::<_, String>(6)?,
                    ))
                },
            )
            .optional()
            .map_err(db_error)?;
        if let Some((name, target, tier, kind, channel, device, detail)) = receipt {
            let detail: Value = serde_json::from_str(&detail).map_err(|_| conflict())?;
            if name != guard.action.name
                || target != req.task_card_id
                || tier != encode_tag(guard.action.tier)?
                || kind != encode_tag(guard.actor.kind())?
                || channel != encode_tag(guard.actor.channel())?
                || device.as_deref() != guard.actor.device_id()
                || detail["request"] != json!(req)
            {
                return Err(conflict());
            }
            guard.replayed(tx, guard.authorize_replay_scope(tx, project)?)?;
            return Ok(None);
        }
        let card = view
            .task_cards
            .iter()
            .find(|card| card.id == req.task_card_id)
            .ok_or_else(|| stale("Unknown verification target"))?;
        // Do not silently change a running check, a completed result, or an
        // outstanding failure decision. Those require the decision mailbox.
        if card.rev != req.rev
            || card.verify_state != Some(VerifyState::Pending)
            || view.ended_at.is_some()
            || !view.steps.iter().any(|s| {
                s.task_card_id.as_ref() == Some(&card.id)
                    && s.attempt == card.attempts
                    && matches!(
                        s.state,
                        crate::ipc::dto::StepState::Pending | crate::ipc::dto::StepState::Running
                    )
            })
        {
            return Err(stale("Verification is no longer pending for this card"));
        }
        let profile = frozen_profile(tx, &view)?;
        if req.mode != VerifyMode::Skip && profile.trusted_at.is_none() {
            return Err(AppError::new(
                ErrorCode::GuardForbidden,
                "Verification requires a trusted profile",
            ));
        }
        if req.mode != VerifyMode::Skip && req.confirm.is_some() {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "Unexpected confirmation gate",
            ));
        }
        let payload = json!({"runId":view.id,"taskCardId":card.id,"rev":req.rev.to_string(),
            "attempt":card.attempts,"mode":req.mode,"configSha256":profile.config_sha256});
        let permit = guard.check(
            tx,
            project,
            "跳过此卡的验证并接受未验证的结果？",
            &payload,
            req.confirm.as_ref(),
        )?;
        Ok(Some((
            permit,
            json!({"previous_value":card.verify_mode,"request":req,"runId":view.id}),
        )))
    }
}

impl Storage {
    pub async fn card_verify_override(
        &self,
        actor: ActorContext,
        req: CardVerifyOverrideReq,
    ) -> Result<(), AppError> {
        run_guarded(
            self,
            ModeOverride(actor, req.clone()),
            move |guard, tx, checked| {
                let Some((permit, detail)) = checked else {
                    return Ok(());
                };
                let count = tx
                    .execute(
                        "UPDATE task_cards SET verify_mode=?1,rev=rev+1,updated_at=?2
                WHERE id=?3 AND run_id=?4 AND rev=?5 AND verify_state='pending'",
                        params![
                            encode_tag(req.mode)?,
                            crate::clock::now_utc_ms(),
                            req.task_card_id,
                            req.run_id,
                            i64::try_from(req.rev).map_err(|_| stale("Invalid card revision"))?
                        ],
                    )
                    .map_err(db_error)?;
                if count != 1 {
                    return Err(stale("Verification target changed"));
                }
                guard.succeeded(
                    tx,
                    permit,
                    detail,
                    guard.action.name,
                    "task_card",
                    json!({"mode":req.mode}),
                )
            },
        )
        .await
    }
}

struct RevokeSeat(ExecutionSeat);

impl ActionRequest for RevokeSeat {
    type Checked = Authorization;

    fn identity(&self) -> (ActorContext, &'static str, String) {
        (
            super::guard::desktop_owner(),
            "seat.revoke",
            self.0.scope_key(),
        )
    }

    fn inspect(&self, guard: &mut Guard, tx: &Transaction<'_>) -> Result<Authorization, AppError> {
        guard.action = Action::SeatGrantRevoke.descriptor(self.0.scope_key());
        guard.check(tx, None, "", &Value::Null, None)
    }
}

impl Storage {
    pub async fn revoke_seat(&self, seat: ExecutionSeat) -> Result<(), AppError> {
        run_guarded(self, RevokeSeat(seat), |guard, tx, _| {
            grants::revoke_seat(tx, &guard.action.target_id)?;
            guard.append(tx, AuditOutcome::Succeeded, json!({}))?;
            Ok(())
        })
        .await
    }
}

#[derive(Clone)]
pub(crate) struct ProbeRequest {
    pub actor: ActorContext,
    pub req: crate::ipc::dto::ExeCapsProbeReq,
    pub config: std::sync::Arc<crate::aliases::model::AliasConfig>,
}

impl ActionRequest for ProbeRequest {
    type Checked =
        Result<crate::runner::contract::ResolvedInvocation, crate::ipc::dto::ExeCapsEntry>;

    fn identity(&self) -> (ActorContext, &'static str, String) {
        let actor = self
            .actor
            .clone()
            .fill_request_id(self.req.request_id.clone());
        (
            actor,
            "drivers.probe",
            format!("{}@{}", self.req.executable_id, self.req.device_id),
        )
    }

    fn inspect(&self, guard: &mut Guard, tx: &Transaction<'_>) -> Result<Self::Checked, AppError> {
        use crate::storage::repo::exe_caps;
        let req = &self.req;
        if guard.actor.request_id() != Some(req.request_id.as_str()) {
            return Err(conflict());
        }
        let previous = tx.query_row(
            "SELECT action,target_id,channel,actor_device_id,actor_kind,detail_json,tier FROM approval_audit
             WHERE request_id=?1 AND outcome='succeeded' ORDER BY seq DESC LIMIT 1", [&req.request_id],
            |r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,
                r.get::<_,Option<String>>(3)?,r.get::<_,String>(4)?,r.get::<_,String>(5)?,r.get::<_,String>(6)?)))
            .optional().map_err(db_error)?;
        if let Some((action, target, channel, device, kind, detail, tier)) = previous {
            let saved: Value = serde_json::from_str(&detail).map_err(|_| conflict())?;
            let mut fingerprint = json!(req);
            // B10 receipts spelled an absent gate as null. Match that spelling only.
            if req.confirm.is_none()
                && saved["approvalRequest"].get("confirm") == Some(&Value::Null)
            {
                fingerprint["confirm"] = Value::Null;
            }
            if action != "drivers.probe"
                || target != guard.action.target_id
                || channel != encode_tag(guard.actor.channel())?
                || device.as_deref() != guard.actor.device_id()
                || kind != encode_tag(guard.actor.kind())?
                || saved["approvalRequest"] != fingerprint
            {
                return Err(conflict());
            }
            guard.action = Action::DriversProbe.descriptor(target);
            if tier != encode_tag(guard.action.tier)?
                || saved["approvalTier"] != json!(guard.action.tier)
            {
                return Err(conflict());
            }
            let permit = guard.authorize_replay_scope(tx, None)?;
            let entry =
                serde_json::from_value(saved["approvalReceipt"].clone()).map_err(|_| conflict())?;
            guard.replayed(tx, permit)?;
            return Ok(Err(entry));
        }
        if tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM decisions WHERE request_id=?1)",
                [&req.request_id],
                |r| r.get::<_, bool>(0),
            )
            .map_err(db_error)?
        {
            return Err(conflict());
        }
        if req.device_id != "local" {
            exe_caps::check_remote(tx, &req.executable_id, &req.device_id, true)?;
        }
        if let Some(spec) = self.config.custom_driver_specs.get(&req.executable_id) {
            if !custom_drivers::matches_enabled(tx, &req.executable_id, spec)? {
                return Err(stale("Custom driver changed before probe"));
            }
        }
        let invocation = exe_caps::probe_invocation(&self.config, req)?;
        guard.action = Action::DriversProbe.descriptor(guard.action.target_id.clone());
        guard.check(tx, None, "", &Value::Null, None)?;
        if tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM consent_records
            WHERE scope IN ('live_probe','local_cli_scan') AND NOT granted)",
                [],
                |r| r.get::<_, bool>(0),
            )
            .map_err(db_error)?
        {
            return Err(AppError::new(
                ErrorCode::GuardForbidden,
                "CLI probe consent was declined",
            ));
        }
        current_policy(tx)?.check_placement(
            PlacementTarget::invocation(&invocation),
            &json!({"operation":"drivers.probe","requestId":req.request_id,"alias":invocation.alias,
                "revision":self.config.revision}),
            req.confirm.as_ref(),
        )?;
        Ok(Ok(invocation))
    }
}
