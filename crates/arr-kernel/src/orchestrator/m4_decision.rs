//! Post-harvest decisions are receipts, not transitions of the original DAG.
use arr_kernel_api::{ActorContext, AppError, ErrorCode};
use rusqlite::params;
use serde_json::json;

use crate::{
    clock::now_utc_ms,
    ipc::dto::{DecisionChoiceKind, DecisionKind, OrchDecideReq, OrchestrationRunView},
    storage::{
        repo::{
            decisions::{
                self, CheckedDecision, DecisionActor, DecisionAttribution, DecisionResolution,
                DecisionSubmission,
            },
            merge_queue::Sql,
            orchestration,
        },
        Storage,
    },
};

pub(crate) fn record_only(kind: DecisionKind) -> bool {
    matches!(
        kind,
        DecisionKind::MergeConflict | DecisionKind::ContractDrift | DecisionKind::RaceInconclusive
    )
}

impl super::OrchestratorEngine {
    #[doc(hidden)]
    pub async fn send_actor_decision_for_test(
        &self,
        _: arr_kernel_api::TestOnly,
        req: OrchDecideReq,
    ) -> Result<OrchestrationRunView, AppError> {
        let tx = self.actor(&req.run_id, None, true).await?;
        let (reply, wait) = tokio::sync::oneshot::channel();
        let submission = DecisionSubmission::new(ActorContext::desktop(), req);
        tx.send(super::Command::Decide(Box::new(submission), None, reply))
            .await
            .map_err(|_| super::mailbox::actor_stopped())?;
        wait.await.map_err(|_| super::mailbox::actor_stopped())?
    }
}

pub(super) async fn target(db: &Storage, req: &OrchDecideReq) -> Result<bool, AppError> {
    let run = req.run_id.clone();
    let id = req.decision_id.clone();
    db.read(move |c| c.query_row("SELECT EXISTS(SELECT 1 FROM decisions
        WHERE run_id=?1 AND id=?2 AND kind IN ('merge_conflict','contract_drift','race_inconclusive'))",
        params![run,id],|r| r.get(0)).db()).await
}

pub(crate) async fn record_as(
    db: &Storage,
    actor: ActorContext,
    req: OrchDecideReq,
) -> Result<OrchestrationRunView, AppError> {
    let submission = DecisionSubmission::new(actor, req);
    decisions::run_guarded(db, submission.clone(), move |guard, tx, checked| {
        let (permit, harvest) = match checked {
            CheckedDecision::Replay(view) => return Ok(*view),
            CheckedDecision::Ready(permit, harvest, _) => (permit, harvest),
        };
        let req = &submission.req;
        let invalid = || AppError::new(ErrorCode::InvalidArgument, "Invalid M4 decision options");
        let view = orchestration::run_view(tx, &req.run_id)?;
        if !view
            .decisions
            .iter()
            .any(|d| d.id == req.decision_id && record_only(d.kind))
            || req
                .options
                .as_ref()
                .is_some_and(|o| o.effort_max.is_some() || o.new_max_tokens.is_some())
        {
            return Err(invalid());
        }
        let entry = req.options.as_ref().and_then(|o| o.entry_id.as_deref());
        let choice_json = match (req.choice, entry) {
            (DecisionChoiceKind::PickWinner, Some(id))
                if !id.trim().is_empty()
                    && tx
                        .query_row(
                            "SELECT EXISTS(SELECT 1 FROM race_entries WHERE run_id=?1 AND id=?2)",
                            params![req.run_id, id],
                            |r| r.get::<_, bool>(0),
                        )
                        .db()? =>
            {
                json!({"entryId":id})
            }
            (DecisionChoiceKind::PickWinner, _) | (_, Some(_)) => return Err(invalid()),
            _ => json!({}),
        };
        let now = now_utc_ms();
        decisions::resolve(
            tx,
            Some(&req.run_id),
            &req.decision_id,
            req.rev,
            &DecisionResolution {
                choice: req.choice,
                choice_json: Some(choice_json),
                note: req.note.clone(),
                actor: DecisionActor::User,
            },
            &DecisionAttribution::from_actor(&submission.actor)?,
            now,
        )?;
        decisions::promote(tx, &req.run_id, now, false)?;
        submission.finish(tx, guard, permit, None, harvest)
    })
    .await
}
