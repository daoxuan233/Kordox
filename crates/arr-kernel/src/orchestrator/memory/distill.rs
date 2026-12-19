use std::{sync::Arc, time::Duration};

use arr_kernel_api::{ActorContext, AppError};
use arr_types::redact::Redactor;
use rusqlite::{params, Transaction};
use serde_json::json;

use super::{candidates, invalid, providers, Services};
use crate::{
    clock::now_utc_ms,
    ids::new_id,
    ipc::dto::{ExecutionMode, OrchStartReq, RunBudgetReq, WriteIsolationMode},
    orchestrator::{budget, events::KernelEventSink, race::RaceLaunch, workflow::*, EngineInner},
    storage::{repo::approval_audit::db_error, Storage},
};

pub(in crate::orchestrator) const TEMPLATE: &str = "kordox.memory.distill.v1";
const LIMIT: u64 = 20_000;

impl super::OrchestratorEngine {
    #[doc(hidden)]
    pub async fn memory_tick_for_test(
        &self,
        _: arr_kernel_api::TestOnly,
        sink: &KernelEventSink,
    ) -> Result<(), AppError> {
        if let Some(services) = providers(&self.services) {
            tick(&self.services, sink, &services).await?;
        }
        Ok(())
    }
}

pub(in crate::orchestrator) fn start(engine: &Arc<EngineInner>, sink: &KernelEventSink) {
    let Some(services) = providers(engine) else {
        return;
    };
    let weak = Arc::downgrade(engine);
    let mut shutdown = engine.shutdown.subscribe();
    let events = sink.clone();
    sink.runtime.spawn(async move {
        let mut ticks = tokio::time::interval(Duration::from_secs(2));
        ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                biased;
                _=shutdown.changed()=>return,
                _=ticks.tick()=>{}
            }
            let Some(engine) = weak.upgrade() else { return };
            if engine.is_shutting_down() {
                return;
            }
            if let Err(err) = tick(&engine, &events, &services).await {
                tracing::warn!(code=?err.code,"Memory reconciliation failed");
            }
        }
    });
}

// Called by the initial run.started writer, before the new session and run commit.
pub(in crate::orchestrator) fn attach(
    tx: &Transaction<'_>,
    run: &str,
    now: i64,
) -> Result<(), AppError> {
    let changed = tx
        .execute(
            "UPDATE repo_memory_captures SET state='distilling',distill_run_id=?1,updated_at=?2
         WHERE state='captured' AND (id,project_id)=(SELECT json_extract(origin_json,'$.captureId'),project_id
             FROM orchestration_runs WHERE id=?1 AND json_extract(origin_json,'$.kind')='memory_distill')",
            params![run, now],
        )
        .map_err(db_error)?;
    if changed != 1 {
        return Err(invalid("Stale memory capture"));
    }
    Ok(())
}

pub(super) async fn fail(db: &Storage, id: String, reason: &'static str) -> Result<(), AppError> {
    db.write(move |conn| {
        conn.execute(
            "UPDATE repo_memory_captures SET state='failed',failure=?2,updated_at=?3
            WHERE id=?1 AND state IN ('captured','distilling')",
            params![id, reason, now_utc_ms()],
        )
        .map_err(db_error)?;
        Ok(())
    })
    .await
}

struct Pending {
    id: String,
    project: String,
    root: String,
    state: String,
    run: Option<String>,
    exceeded: bool,
}

async fn tick(
    engine: &EngineInner,
    sink: &KernelEventSink,
    services: &Services,
) -> Result<(), AppError> {
    let entries = engine
        .db
        .read(|c| {
            let mut stmt = c
                .prepare(
                    "SELECT m.id,m.project_id,p.root_path,COALESCE(r.state,m.state),m.distill_run_id,
                            EXISTS(SELECT 1 FROM run_events e WHERE e.run_id=r.id AND e.kind='budget.exceeded')
                     FROM repo_memory_captures m JOIN projects p ON p.id=m.project_id AND p.archived_at IS NULL
                     LEFT JOIN orchestration_runs r ON r.id=m.distill_run_id
                     WHERE m.state IN ('captured','distilling')
                       AND (r.id IS NULL OR r.state IN ('completed','failed','cancelled','awaiting_decision')
                            OR EXISTS(SELECT 1 FROM run_events e WHERE e.run_id=r.id AND e.kind='budget.exceeded'))
                     ORDER BY m.created_at,m.id LIMIT 16",
                )
                .map_err(db_error)?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(Pending {
                        id: r.get(0)?,
                        project: r.get(1)?,
                        root: r.get(2)?,
                        state: r.get(3)?,
                        run: r.get(4)?,
                        exceeded: r.get(5)?,
                    })
                })
                .map_err(db_error)?;
            rows.collect::<Result<Vec<_>, _>>().map_err(db_error)
        })
        .await?;
    for entry in entries {
        if engine.is_shutting_down() {
            break;
        }
        let id = entry.id.clone();
        if let Err(err) = advance(engine, sink, services, entry).await {
            tracing::warn!(code=?err.code,"Memory distillation failed");
            if !engine.is_shutting_down() {
                fail(&engine.db, id, "distill_error").await?;
            }
        }
    }
    Ok(())
}

async fn advance(
    engine: &EngineInner,
    sink: &KernelEventSink,
    services: &Services,
    entry: Pending,
) -> Result<(), AppError> {
    if entry.state == "captured" {
        return launch(engine, entry).await;
    }
    let db = &engine.db;
    let Some(run) = entry.run else {
        return fail(db, entry.id, "distill_run_missing").await;
    };
    let state = entry.state;
    let outcome = db
        .read(move |c| {
            if entry.exceeded
                || budget::load(c, &run)?.is_some_and(|s| !s.exceeded_dims().is_empty())
                || budget::consumed(c, &run)? > LIMIT
            {
                return Ok(Err("budget_exceeded"));
            }
            if state != "completed" {
                return Ok(Err("distill_failed"));
            }
            let text = c
                .query_row(
                    "SELECT COALESCE((SELECT s.final_text FROM orchestration_steps t
                     JOIN execution_spans s ON t.span_id=s.id
                     WHERE t.run_id=?1 AND t.state='done' ORDER BY t.seq DESC LIMIT 1),'')",
                    [run],
                    |r| r.get::<_, String>(0),
                )
                .map_err(db_error)?;
            Ok(Ok(text))
        })
        .await?;
    match outcome {
        Ok(text) => {
            candidates::propose(db, sink, services.clone(), entry.id, entry.root, text).await
        }
        Err(reason) => fail(db, entry.id, reason).await,
    }
}

fn block(name: &str, value: &str) -> String {
    let mut text = Redactor::diagnostics()
        .text_with_embedded_json(value)
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('\0', " ");
    text.truncate(text.floor_char_boundary(16 * 1024));
    format!("<{name} untrusted=\"true\">\n{text}\n</{name}>\n")
}

async fn context(engine: &EngineInner, capture: String) -> Result<String, AppError> {
    let (note, goal, acceptance, run, card, attempt, changes, checks) = engine
        .db
        .read(move |c| {
            c.query_row(
                "SELECT d.note,COALESCE(t.goal,''),COALESCE(t.acceptance_json,'[]'),m.run_id,t.card_key,
                    COALESCE(t.attempts,0),
                    COALESCE((SELECT group_concat(change_kind || ' ' || rel_path,char(10))
                        FROM (SELECT change_kind,rel_path FROM sandbox_outputs
                        WHERE task_card_id=t.id AND run_id=m.run_id ORDER BY created_at DESC,rel_path LIMIT 1024)),''),
                    COALESCE((SELECT group_concat(check_id || ': ' || COALESCE(excerpt,''),char(10))
                        FROM (SELECT check_id,excerpt FROM card_verifications WHERE task_card_id=t.id
                        AND state IN ('failed','errored','timed_out') ORDER BY started_at DESC LIMIT 8)),'')
             FROM repo_memory_captures m JOIN decisions d ON d.id=m.decision_id
             LEFT JOIN task_cards t ON t.id=m.task_card_id AND t.run_id=m.run_id WHERE m.id=?1",
                [capture],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, Option<String>>(4)?,
                        r.get::<_, u32>(5)?,
                        r.get::<_, String>(6)?,
                        r.get::<_, String>(7)?,
                    ))
                },
            )
            .map_err(db_error)
        })
        .await?;
    let mut diff = changes;
    if let (Some(card), Some(ctx)) = (card, engine.options().context) {
        if let Ok(bytes) = engine
            .runs
            .sandbox
            .card_context_diff(&engine.db, ctx.bundles.clone(), &run, &card, attempt)
            .await
        {
            diff = String::from_utf8_lossy(&bytes[..bytes.len().min(16384)]).into_owned();
        }
    }
    Ok(block("note", &note)
        + &block("goal", &goal)
        + &block("acceptance", &acceptance)
        + &block("diff", &diff)
        + &block("failedChecks", &checks))
}

async fn launch(engine: &EngineInner, entry: Pending) -> Result<(), AppError> {
    let config = match engine.options().aliases {
        Some(registry) => registry.config()?,
        None => crate::aliases::embedded_config()?,
    };
    let prompt = context(engine, entry.id.clone()).await?;
    let graph = WorkflowTemplateSpec {
        // The internal graph ID is restricted to [a-z0-9_-]; keep the dotted workflow ID on the run.
        id: TEMPLATE.replace('.', "-"),
        name: TEMPLATE.into(),
        description: String::new(),
        builtin: false,
        dispatcher: DispatcherPolicy {
            enabled: false,
            summary_model: None,
            effort: None,
        },
        nodes: vec![WorkflowNode {
            id: "distill".into(),
            label: "Distill review feedback".into(),
            kind: WorkflowNodeKind::Summarize,
            role_slot: Some("reviewer".into()),
            write_permission: WriteScope::ReadOnly,
            prompt_template: candidates::instructions(),
            binding: None,
            x: 0.,
            y: 0.,
        }],
        edges: vec![],
        gates: vec![],
        updated_at: 0,
        isolation: IsolationDefaults {
            execution: ExecutionMode::PlanOnly,
            write_isolation: WriteIsolationMode::WriteLock,
        },
    };
    let mut launch = RaceLaunch::from((graph, Default::default()));
    launch.origin = Some(json!({"kind":"memory_distill","captureId":entry.id}));
    let actor = ActorContext::system().fill_request_id(format!("memory.distill:{}", entry.id));
    let req = OrchStartReq {
        session_id: new_id(),
        workflow_id: Some(TEMPLATE.into()),
        prompt,
        refs: vec![],
        mode: Default::default(),
        review: None,
        pins: Default::default(),
        confirm: None,
        execution: ExecutionMode::PlanOnly,
        write_isolation: None,
        isolation: None,
        budget: Some(RunBudgetReq { max_tokens: LIMIT }),
    };
    engine
        .start_prepared_with_race_as(actor, config, req.into(), Some(entry.project), Some(launch))
        .await?;
    Ok(())
}
