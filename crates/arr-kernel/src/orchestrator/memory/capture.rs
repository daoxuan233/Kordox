use arr_kernel_api::{memory::DecisionFacts, ActorKind, AppError, HookCtx, HookOutcome};
use rusqlite::{params, OptionalExtension};
use serde_json::json;

use super::{invalid, sha};
use crate::{
    clock::now_utc_ms,
    ids::new_id,
    kernel::HookRegistry,
    orchestrator::{
        events::{Kind, Writer},
        EngineHandle,
    },
    storage::{repo::approval_audit::db_error, Storage},
};

pub(in crate::orchestrator) async fn after_decision(handle: EngineHandle, decision_id: String) {
    let Some(engine) = handle.upgrade() else {
        return;
    };
    let Some(hooks) = HookRegistry::reviews(&engine.runs) else {
        return;
    };
    let db = engine.db.clone();
    drop(engine);
    let result = async {
        let facts = db
            .read(move |conn| {
                conn.query_row(
                    "SELECT r.project_id,d.run_id,d.id,d.kind,d.choice,d.note,d.task_card_id
                 FROM decisions d JOIN orchestration_runs r ON r.id=d.run_id
                 WHERE d.id=?1 AND d.state='resolved' AND d.actor='user'",
                    [decision_id],
                    |row| {
                        Ok(DecisionFacts {
                            project_id: row.get(0)?,
                            run_id: row.get(1)?,
                            decision_id: row.get(2)?,
                            kind: row.get(3)?,
                            choice: row.get(4)?,
                            note: row.get(5)?,
                            task_card_id: row.get(6)?,
                            actor: ActorKind::User,
                        })
                    },
                )
                .optional()
                .map_err(db_error)
            })
            .await?;
        let Some(facts) = facts else { return Ok(()) };
        // A panicking third-party hook must not cancel the post-commit capture.
        let registry = hooks.clone();
        let run_id = facts.run_id.clone();
        let decision_id = facts.decision_id.clone();
        if tokio::spawn(async move {
            registry
                .run(
                    HookCtx::AfterDecision {
                        run_id: &run_id,
                        decision_id: &decision_id,
                    },
                    HookOutcome::Continue,
                )
                .await;
        })
        .await
        .is_err()
        {
            tracing::warn!("AfterDecision hook interrupted");
        }
        if hooks
            .memory
            .get()
            .is_some_and(|m| m.rules.should_capture(&facts))
        {
            record(&db, facts).await?;
        }
        Ok::<_, AppError>(())
    }
    .await;
    if let Err(error) = result {
        tracing::warn!(code=?error.code, "Memory capture failed");
    }
}

async fn record(db: &Storage, facts: DecisionFacts) -> Result<(), AppError> {
    let hash = sha(facts.note.as_deref().unwrap_or_default());
    db.write(move |conn| {
        let tx = conn.transaction().map_err(db_error)?;
        let id = new_id();
        let now = now_utc_ms();
        let changed = tx
            .execute(
                "INSERT INTO repo_memory_captures(id,project_id,decision_id,run_id,task_card_id,note_sha256,state,created_at,updated_at)
             VALUES(?1,?2,?3,?4,?5,?6,'captured',?7,?7) ON CONFLICT(decision_id) DO NOTHING",
                params![id, facts.project_id, facts.decision_id, facts.run_id, facts.task_card_id, hash, now],
            )
            .map_err(db_error)?;
        if changed == 1 {
            Writer::new(&tx, &facts.run_id, now)?.ok_or_else(|| invalid("Missing memory event stream"))?.append(
                Kind::MemoryCaptured,
                json!({"captureId":id,"decisionId":facts.decision_id}),
                Some(&format!("memory.captured:{}", facts.decision_id)),
            )?;
        }
        tx.commit().map_err(db_error)
    })
    .await
}
