use crate::{
    error::AppError,
    ipc::dto::StepView,
    storage::{repo::approval_audit::db_error, Storage},
};
use rusqlite::{params, OptionalExtension};

/// Restore the B20 withdrawal fences. A remote result was never projected into
/// the controller checkout, so the next admission must re-arm its writer fence.
pub(crate) fn withdraw_remote_sandbox(
    tx: &rusqlite::Transaction<'_>,
    run: &str,
    step: &str,
    span: &str,
    now: i64,
) -> Result<(), AppError> {
    tx.execute(
        "UPDATE card_worktrees AS w SET integrity_json=json_set(integrity_json,
          '$.treeUnconfirmed',json('false'),'$.budgetWithdrawn',json('true')),updated_at=?3
         WHERE run_id=?1 AND state='executing' AND EXISTS (SELECT 1 FROM orchestration_steps s
         WHERE s.id=?2 AND s.task_card_id=w.task_card_id AND s.attempt=w.attempt)",
        params![run, step, now],
    )
    .map_err(db_error)?;
    tx.execute(
        "UPDATE orchestration_runs SET pins_json=json_patch(pins_json,json_object(
         'awaiting_sandbox',json_object(?2,?3),
         'awaiting_budget',json_object(?2,json_object(
           'step_id',?2,'span_id',?3,'awaiting_budget',json('true'),'reason',NULL,'card',
           json((SELECT json_object('id',w.id,'attempt',w.attempt,'base',w.base_sha,'path',w.path,
             'integrity',w.integrity_json) FROM card_worktrees w JOIN orchestration_steps s
             ON w.run_id=s.run_id AND w.task_card_id=s.task_card_id AND w.attempt=s.attempt
             WHERE s.id=?2 AND w.state='executing')))))) WHERE id=?1",
        params![run, step, span],
    )
    .map_err(db_error)?;
    Ok(())
}

pub(crate) enum Parked {
    Undecided,
    Wait,
    Weak,
}

/// Only a decision on the withdrawn span can unblock it. New attempts
/// and subsequent withdrawals have different anchors.
pub(crate) async fn blocker(
    db: &Storage,
    run: &str,
    step: &StepView,
) -> Result<Option<Parked>, AppError> {
    let Some(span) = step.span_id.clone() else {
        return Ok(None);
    };
    let (run, id, attempt) = (run.to_owned(), step.id.clone(), step.attempt);
    db.read(move|conn|{
        conn.query_row("SELECT d.choice,CAST(json_extract(d.choice_json,'$.resume.policy') AS TEXT),json_extract(d.choice_json,'$.attempt')
            FROM orchestration_runs r JOIN json_each(r.pins_json,'$.awaiting_sandbox') m
            LEFT JOIN decisions d ON d.run_id=r.id AND d.step_id=m.key AND d.anchor_span_id=m.value
            AND d.kind='sandbox_unavailable' AND d.state='resolved'
            WHERE r.id=?1 AND m.key=?2 AND m.value=?3 ORDER BY d.resolved_at DESC,d.rowid DESC LIMIT 1",
            params![run,id,span],|r|{
                let choice:Option<String>=r.get(0)?;
                Ok(match choice.as_deref(){
                    Some("wait_and_resume") if r.get::<_,Option<String>>(1)?.as_deref()==Some(super::capacity::RESUME)=>Parked::Wait,
                    Some("run_weak_isolation") if r.get::<_,Option<u32>>(2)?==Some(attempt)=>Parked::Weak,
                    _=>Parked::Undecided,
                })
            }).optional().map_err(db_error)
    }).await
}
