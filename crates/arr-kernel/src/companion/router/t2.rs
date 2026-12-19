use arr_ccp::wire::{
    AuthEnvelope, JsonRpcRequest, MergeAppliedEntry, MergeQueueApplyParams, MergeQueueApplyResult,
    OrchStartParams,
};
use arr_kernel_api::{ActorContext, CompanionFactors, ConfirmGate, ConfirmReason, Tier};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine as _};
use rusqlite::{params, OptionalExtension, Transaction};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::{error, t1::Call, t3, CcpRouter};
use crate::{
    approval::{
        confirm,
        guard::{Action, DispatchMode, Guard},
        params_digest,
    },
    companion::{
        challenge::{Intent, IssueRequest, Ticket},
        invalid,
        session::{Admission, SessionId},
    },
    error::{AppError, ErrorCode},
    ipc::dto::{
        DecisionChoiceKind as C, DecisionKind, DecisionState, MergeBatchReceipt,
        MergeQueueApplyReq, SandboxMergePreviewReq,
    },
    orchestrator::budget,
    projects::write_lock::ProjectWriteLock,
    sandbox::FilesystemSandboxStore,
    storage::{
        repo::{
            approval_audit::{db_error, encode_tag},
            decisions, m4_worktrees, merge_queue, orchestration,
        },
        Storage,
    },
};

#[derive(Clone)]
pub(super) struct Approval {
    pub gate: ConfirmGate,
    pub factors: CompanionFactors,
    pub payload: Value,
    pub audit_meta: Value,
}

struct Review {
    project: String,
    payload: Value,
}

fn reviewed(p: &arr_ccp::wire::MergeApplyParams, attempt: u32) -> Value {
    let paths: std::collections::BTreeSet<_> = p.approved_out_of_scope_paths.iter().collect();
    json!({"runId":p.run_id,"taskCardId":p.task_card_id,"resolvedAttempt":attempt,
        "targetWorktreeId":p.target_worktree_id,"expectedOutputsDigest":p.expected_outputs_digest,
        "expectedTargetHead":p.expected_target_head,"expectedTargetState":p.expected_target_state,
        "approvedOutOfScopePaths":paths,"allowRemerge":p.allow_remerge})
}

// B14's gate covers the batch and exact path set. The CCP challenge additionally
// binds idempotencyKey via params_digest on the original request.
fn batch_payload(p: &MergeQueueApplyParams) -> Value {
    json!({"queueId":p.queue_id,"batchId":p.batch_id,"expectedBatchDigest":p.expected_batch_digest,
        "expectedTargetHead":p.expected_target_head,"expectedTargetState":p.expected_target_state,
        "approvedOutOfScopePaths":p.approved_out_of_scope_paths.as_deref().unwrap_or_default()})
}

pub(super) fn queue_error(err: AppError) -> AppError {
    // Desktop-only errors may contain paths or recovery details, not CCP error data.
    match err.code {
        ErrorCode::SandboxMergeStale
        | ErrorCode::SandboxViolation
        | ErrorCode::ConfirmDigestMismatch => invalid(),
        _ => err,
    }
}

fn receipt_value(receipt: MergeBatchReceipt) -> Value {
    json!(MergeQueueApplyResult {
        batch_id: receipt.batch_id,
        applied: receipt
            .applied
            .into_iter()
            .map(|e| MergeAppliedEntry {
                entry_id: e.entry_id,
                merge_id: e.merge_id,
            })
            .collect(),
        shadow_ref: receipt.shadow_ref,
        target_head_after: receipt.target_head_after,
    })
}

pub(super) async fn apply_queue(
    sandbox: FilesystemSandboxStore,
    db: &Storage,
    locks: &ProjectWriteLock,
    actor: ActorContext,
    p: MergeQueueApplyParams,
    gate: ConfirmGate,
) -> Result<Value, AppError> {
    let req = MergeQueueApplyReq {
        queue_id: p.queue_id,
        batch_id: p.batch_id,
        expected_batch_digest: p.expected_batch_digest,
        expected_target_head: p.expected_target_head,
        expected_target_state: p.expected_target_state,
        idempotency_key: p.idempotency_key,
        approved_out_of_scope_paths: p.approved_out_of_scope_paths,
        confirm: Some(gate),
    };
    sandbox
        .apply_queue_batch_as(db, locks, actor, req)
        .await
        .map(receipt_value)
        .map_err(queue_error)
}

pub(super) fn review_for_test(request: JsonRpcRequest, attempt: u32) -> Result<Value, AppError> {
    match Call::decode(request).map_err(|_| invalid())? {
        Call::Decision(req, _) => Ok(budget::payload(
            &req,
            budget::amount(&req)?.ok_or_else(invalid)?,
        )),
        Call::Apply(p) => Ok(reviewed(&p, attempt)),
        Call::QueueApply(p) => Ok(batch_payload(&p)),
        _ => Err(invalid()),
    }
}

fn describe(
    tx: &Transaction<'_>,
    guard: &mut Guard,
    call: &Call,
    method: &str,
    raw: &Value,
) -> Result<Option<Review>, AppError> {
    let project_for = |id: &str| -> Result<String, AppError> {
        let project: Option<String> = tx
            .query_row(
                "SELECT project_id FROM orchestration_runs WHERE id=?1",
                [id],
                |r| r.get(0),
            )
            .optional()
            .map_err(db_error)?;
        guard.precheck_scope(tx, project.as_deref())?;
        project.ok_or_else(error::outside)
    };
    let (project, payload) = match call {
        Call::Orch(p) => {
            let (mode, project, n) = match p {
                OrchStartParams::PlanOnly(p) => {
                    (DispatchMode::PlanOnly, &p.project_id, p.max_budget_tokens)
                }
                OrchStartParams::SandboxWrite(p) => (
                    DispatchMode::SandboxWrite,
                    &p.project_id,
                    p.max_budget_tokens,
                ),
                OrchStartParams::Direct(p) => {
                    (DispatchMode::Direct, &p.project_id, p.max_budget_tokens)
                }
                OrchStartParams::Race(p) => (
                    DispatchMode::Race {
                        seats: p.seats.len() as u32,
                    },
                    &p.project_id,
                    p.max_budget_tokens,
                ),
            };
            guard.action =
                Action::TaskDispatch(mode).descriptor_with_budget(project.clone(), Some(n));
            guard.action.name = "run.dispatch";
            let mut payload = params_digest::normalize(method, raw)?;
            payload["execution"] = json!(if matches!(p, OrchStartParams::PlanOnly(_)) {
                "plan_only"
            } else {
                "sandbox"
            });
            payload["workflowId"] = match p {
                OrchStartParams::Race(p) => json!(super::race::workflow_id(&p.seats)?),
                _ => raw["templateId"].clone(),
            };
            (project.clone(), payload)
        }
        Call::Run(p) => {
            guard.action = Action::ReadOnlyChat.descriptor(p.project_id.clone());
            (p.project_id.clone(), Value::Null)
        }
        Call::Decision(req, ack) => {
            let project = project_for(&req.run_id)?;
            let view = orchestration::run_view(tx, &req.run_id)?;
            let Some(d) = view.decisions.iter().find(|d| {
                d.id == req.decision_id && d.rev == req.rev && d.state == DecisionState::Pending
            }) else {
                // Let the decision repository return the attributed stale result or original receipt.
                return Ok(None);
            };
            let option = d
                .options
                .iter()
                .find(|o| o.choice == req.choice)
                .ok_or_else(invalid)?;
            let remote = matches!(req.choice, C::RetryStep | C::Resume) && option.requires_confirm;
            if remote != ack.is_some() {
                return Err(invalid());
            }
            if let Some(ack) = ack {
                let job: Option<String> = tx
                    .query_row(
                        "SELECT remote_job_id FROM execution_spans
                    WHERE turn_id=?1 AND (?2 IS NULL OR id=?2) AND remote_job_id IS NOT NULL
                    ORDER BY queued_at DESC LIMIT 1",
                        params![view.turn_id, d.anchor_span_id],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(db_error)?;
                if job.as_ref() != Some(&ack.remote_job_id)
                    || hex::encode(Sha256::digest(d.context.as_bytes())) != ack.prior_summary_digest
                {
                    return Err(invalid());
                }
            }
            let reason = match req.choice {
                C::RaiseBudget | C::UnlimitedThisRun if d.kind == DecisionKind::BudgetExceeded => {
                    Some(ConfirmReason::BudgetOverride)
                }
                C::AcceptCurrent if option.requires_confirm => {
                    Some(ConfirmReason::AcceptBlockingReview)
                }
                C::RetryStep | C::Resume if remote => Some(ConfirmReason::RemoteRedispatch),
                C::AuthorizeExtraRound | C::AuthorizeExtraHeal => Some(ConfirmReason::TaskDispatch),
                C::TrustAndRun | C::ConfirmSeat | C::AcceptFindings => {
                    return Err(error::detail(
                        ErrorCode::GuardForbidden,
                        json!({"reason":"DesktopOnly"}),
                    ))
                }
                C::AcceptUnverified => Some(ConfirmReason::AcceptUnverified),
                _ if option.requires_confirm => return Err(invalid()),
                _ => None,
            };
            guard.action =
                Action::OrchestrationDecision(reason).descriptor(req.decision_id.clone());
            let payload = match budget::amount(req)? {
                Some(n) => budget::payload(req, n),
                None if req.choice == C::UnlimitedThisRun => {
                    budget::unlimited_payload(req, &decisions::override_dims(tx, req)?)
                }
                None => confirm::decision_request(req, reason).1,
            };
            (project, payload)
        }
        Call::Apply(p) => {
            let project = project_for(&p.run_id)?;
            let attempt = m4_worktrees::merge_attempt(
                tx,
                &SandboxMergePreviewReq {
                    run_id: p.run_id.clone(),
                    task_card_id: p.task_card_id.clone(),
                    attempt: p.attempt,
                    target_worktree_id: p.target_worktree_id.clone(),
                },
            )?;
            let out_of_scope = !p.approved_out_of_scope_paths.is_empty()
                || attempt.outputs.iter().any(|o| !o.view.in_scope);
            guard.action = Action::SandboxMerge { out_of_scope }.descriptor(p.task_card_id.clone());
            (project, reviewed(p, attempt.number))
        }
        Call::QueueApply(p) => {
            let project = tx
                .query_row(
                    "SELECT project_id FROM merge_queues WHERE id=?1",
                    [&p.queue_id],
                    |r| r.get::<_, String>(0),
                )
                .optional()
                .map_err(db_error)?;
            guard.precheck_scope(tx, project.as_deref())?;
            let batch = merge_queue::ready(tx, &p.queue_id, &p.batch_id).map_err(queue_error)?;
            let out_of_scope = batch.out_of_scope
                || batch.members.iter().any(|m| !m.outside.is_empty())
                || p.approved_out_of_scope_paths
                    .as_ref()
                    .is_some_and(|paths| !paths.is_empty());
            guard.action = Action::SandboxMerge { out_of_scope }.descriptor(batch.id);
            if p.expected_batch_digest != batch.digest || p.expected_target_head != batch.head {
                return Err(invalid());
            }
            (batch.project, batch_payload(p))
        }
        Call::Rollback(p) => {
            let (run, shadow): (String, Option<String>) = tx
                .query_row(
                    "SELECT run_id,shadow_ref FROM sandbox_merges WHERE id=?1",
                    [&p.merge_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .map_err(db_error)?
                .ok_or_else(error::outside)?;
            let project = project_for(&run)?;
            guard.action = Action::MergeRollback.descriptor(p.merge_id.clone());
            (
                project,
                json!({"mergeId":p.merge_id,"expectedPostMergeState":p.expected_post_merge_state,
                "shadowRef":shadow,"idempotencyKey":p.idempotency_key}),
            )
        }
        Call::Discard(p) => {
            guard.action = Action::DiscardWorktree {
                snapshot: p.snapshot,
            }
            .descriptor(p.worktree_id.clone());
            m4_worktrees::discard_project(tx, guard)?;
            t3::discard(tx, &p.worktree_id, p.snapshot)?
        }
        _ => return Ok(None),
    };
    Ok(Some(Review { project, payload }))
}

enum Check {
    Pass(Option<Approval>),
    Challenge(&'static str, Tier, ConfirmGate, Value),
}

impl CcpRouter {
    // A lost response must not require a second challenge (or a "ready" batch).
    // Only inspect a committed receipt; this path cannot authorize new work.
    pub(super) async fn queue_receipt(
        &self,
        admission: &Admission,
        actor: &ActorContext,
        request: &JsonRpcRequest,
        p: &MergeQueueApplyParams,
        processed: bool,
    ) -> Result<Option<Value>, AppError> {
        let actor = actor.clone();
        let queue = p.queue_id.clone();
        let batch = p.batch_id.clone();
        let stored = self
            .sessions
            .db
            .read(move |conn| {
                let tx = conn.unchecked_transaction().map_err(db_error)?;
                let row = tx
                    .query_row(
                        "SELECT q.project_id,b.receipt_json,a.detail_json,a.request_id,a.tier
                         FROM merge_queue_batches b JOIN merge_queues q ON q.id=b.queue_id
                         JOIN approval_audit a ON a.target_id=b.id AND a.actor_device_id=b.actor_device_id
                            AND a.channel=b.actor_channel AND a.action='merge.apply'
                            AND a.outcome='succeeded' AND a.webauthn_used=1
                         WHERE b.id=?1 AND b.queue_id=?2 AND b.actor_device_id=?3 AND b.actor_channel=?4
                            AND b.state IN ('applied','rolled_back') AND b.receipt_json IS NOT NULL",
                        params![
                            batch,
                            queue,
                            actor.device_id(),
                            encode_tag(actor.channel())?
                        ],
                        |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, String>(2)?,
                                r.get::<_, String>(3)?,
                                r.get::<_, String>(4)?,
                            ))
                        },
                    )
                    .optional()
                    .map_err(db_error)?;
                let Some((project, receipt, detail, rid, tier)) = row else {
                    return Ok(None);
                };
                let guard = Guard::new(
                    actor,
                    Action::SandboxMerge {
                        out_of_scope: tier == "t3",
                    },
                    batch,
                );
                guard.precheck_scope(&tx, Some(&project))?;
                Ok(Some((receipt, detail, rid, tier)))
            })
            .await?;
        let Some((receipt, detail, rid, tier)) = stored else {
            return Ok(None);
        };
        if processed && rid != p.auth.request_id {
            // The envelope ID already belongs to a different successful action.
            return Ok(None);
        }
        let meta: Value = serde_json::from_str(&detail).map_err(|_| invalid())?;
        let digest = params_digest::params_digest(&request.method, &json!(request.params))?;
        let reason = if tier == "t3" {
            ConfirmReason::OutOfScopeMerge
        } else {
            ConfirmReason::SandboxMerge
        };
        if meta["paramsDigest"] != hex::encode(digest)
            || p.confirm.as_ref().is_some_and(|gate| {
                meta["confirmDigest"] != gate.digest || json!(reason) != gate.reason
            })
        {
            return Err(AppError::new(
                ErrorCode::IdempotencyConflict,
                "Batch request changed",
            ));
        }
        if let Some(proof) = &p.auth.webauthn {
            if rid != p.auth.request_id
                || meta["nonceId"] != hex::encode(Sha256::digest(proof.nonce.as_bytes()))
            {
                return Err(invalid());
            }
            let challenge = B64
                .decode(meta["challenge"].as_str().ok_or_else(invalid)?)
                .map_err(|_| invalid())?
                .try_into()
                .map_err(|_| invalid())?;
            admission.authenticate(request, &self.methods.rp, Some(&challenge))?;
        }
        Ok(Some(receipt_value(
            serde_json::from_str(&receipt).map_err(|_| invalid())?,
        )))
    }

    pub(super) async fn authorize(
        &mut self,
        id: SessionId,
        actor: &ActorContext,
        request: &JsonRpcRequest,
        call: &Call,
        auth: &AuthEnvelope,
        ticket: Option<Ticket>,
    ) -> Result<Option<Approval>, AppError> {
        let method = request.method.clone();
        let raw = Value::Object(request.params.clone().ok_or_else(invalid)?);
        let call = call.clone();
        let code = auth.confirm_code.clone();
        let guard = Guard::pending(actor.clone(), "companion.request", auth.request_id.clone());
        let check = self
            .sessions
            .db
            .guarded(guard, move |g, tx| {
                let Some(review) = describe(tx, g, &call, &method, &raw)? else {
                    return Ok(Check::Pass(None));
                };
                let scope = Some(review.project.as_str());
                let Some(reason) = g.action.confirm else {
                    g.authorize(tx, scope)?;
                    return Ok(Check::Pass(None));
                };
                let gate = confirm::issue(reason, g.action.tier, &review.payload)?;
                let intent = Intent {
                    method: &method,
                    params: &raw,
                    action: g.action.name,
                    tier: g.action.tier,
                    gate: &gate,
                };
                if let Some(ticket) = &ticket {
                    if raw["confirm"] == json!(gate) {
                        if let Ok(factors) = intent.factors(ticket, &g.actor, code.as_deref()) {
                            g.action.factors = Some(factors);
                            g.check(
                                tx,
                                scope,
                                "Confirm Companion request",
                                &review.payload,
                                Some(&gate),
                            )?;
                            return Ok(Check::Pass(Some(Approval {
                                audit_meta: intent.audit_meta(ticket, &g.actor)?,
                                gate,
                                factors,
                                payload: review.payload,
                            })));
                        }
                    }
                }
                if let Err(e) = g.authorize(tx, scope) {
                    if !e.detail.as_ref().is_some_and(|d| {
                        d["reason"] == "WebAuthnRequired"
                            || d["reason"] == "WebAuthnChallengeMismatch"
                    }) {
                        return Err(e);
                    }
                }
                g.append(
                    tx,
                    arr_kernel_api::AuditOutcome::Rejected,
                    json!({"code":"CONFIRMATION_REQUIRED"}),
                )?;
                Ok(Check::Challenge(
                    g.action.name,
                    g.action.tier,
                    gate,
                    review.payload,
                ))
            })
            .await?;
        match check {
            Check::Pass(approval) => Ok(approval),
            Check::Challenge(action, tier, gate, summary) => {
                let params = Value::Object(request.params.clone().ok_or_else(invalid)?);
                let intent = Intent {
                    method: &request.method,
                    params: &params,
                    action,
                    tier,
                    gate: &gate,
                };
                let detail = self.methods.nonces.issue(
                    id,
                    actor,
                    (self.sessions.clock)(),
                    IssueRequest {
                        rp: &self.methods.rp.rp_id,
                        intent,
                        summary,
                    },
                    self.methods.show.as_ref(),
                )?;
                Err(error::detail(ErrorCode::ConfirmationRequired, detail))
            }
        }
    }
}
