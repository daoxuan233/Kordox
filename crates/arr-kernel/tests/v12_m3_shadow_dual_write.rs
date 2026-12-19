#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

use std::sync::{Arc, Mutex};

use arr_kernel::{
    error::ErrorCode,
    ipc::dto::{ExecutionMode, OrchStartReq, OrchestrationState, ReviewConfig},
    orchestrator::{
        events::{fold, project},
        OrchestratorEngine,
    },
    storage::repo::{
        orchestration::{RunPatch, StepWrite, WorkflowTransition},
        run_event_blobs, run_events,
    },
};
use arr_kernel_api::ActorContext;
use engine::{Barrier, Rig};
use rusqlite::{params, Connection, TransactionBehavior};
use serde_json::{json, Value};
use support::{Lab, Result};

#[tokio::test]
async fn both_hosts_keep_v1_checkpoints_and_publish_committed_shadow_events() -> Result {
    for dag in [false, true] {
        let lab = Lab::new()?;
        let mut rig = Rig::new(&lab, Barrier::Summary)?;
        let observed = Arc::new(Mutex::new(Vec::new()));
        let sink = observed.clone();
        let services = rig.services(&lab);
        rig.engine = Arc::new(
            OrchestratorEngine::new(lab.db.clone(), services.runs, services.runners)
                .with_write_locks(services.locks)
                .with_emitter(move |event| sink.lock().expect("events").push(event)),
        );
        let run = rig.start(&lab, dag, false, false).await?;
        let pending = rig.summary(&run).await?;
        let req = engine::decision(&pending, "accept_current")?;
        let receipt = rig.decide(req.clone()).await?;
        let view = rig.until(&run, |v| v.ended_at.is_some()).await?;
        assert_eq!(view.state, OrchestrationState::Completed);
        rig.engine.stop().await;
        let checkpoint = |sql: &str| {
            lab.sql
                .query_row(sql, [&run], |row| row.get::<_, String>(0))
        };
        let old_bytes = if dag {
            checkpoint("SELECT json_extract(pins_json,'$.workflowProgress') FROM orchestration_runs WHERE id=?1")?
        } else {
            checkpoint("SELECT output_json FROM orchestration_steps WHERE run_id=?1 AND seq=1")?
        };
        let mut events = lab.db.events_since(&run, 0, 1000).await?;
        for e in &mut events {
            if let Some(sha) = e.payload["blob"].as_str() {
                let body = run_event_blobs::get(&lab.sql, &run, sha)?.ok_or("blob")?;
                assert_eq!(Some(body.len() as u64), e.payload["bytes"].as_u64());
                e.payload = serde_json::from_slice(&body)?;
            }
        }
        assert_eq!(events.first().ok_or("start")?.kind, "run.started");
        let resolved = events
            .iter()
            .find(|e| e.kind == "decision.resolved")
            .ok_or("resolution")?;
        assert_eq!(
            resolved.idempotency_key.as_deref(),
            Some(req.request_id.as_str())
        );
        assert_eq!(resolved.payload["receipt"], serde_json::to_value(&receipt)?);
        let shadow = fold(None, &events).expect("fold shadow");
        assert_eq!(shadow.state, view.state);
        if dag {
            let snapshot = events
                .iter()
                .position(|e| e.kind == "snapshot")
                .ok_or("terminal snapshot")?;
            assert_eq!(
                serde_json::to_value(&shadow.graph)?,
                serde_json::to_value(
                    fold(None, &events[snapshot..])
                        .expect("snapshot fold")
                        .graph
                )?
            );
            let prior = fold(None, &events[..snapshot]).expect("delta-only fold");
            let checkpoint: Value = serde_json::from_str(&old_bytes)?;
            assert_eq!(
                serde_json::to_value(prior.graph.ok_or("graph")?.progress)?,
                checkpoint
            );
        } else {
            assert!(shadow.graph.is_none());
            assert!(!events.iter().any(|e| e.kind == "snapshot"));
            assert!(old_bytes.contains("\"version\":1"));
        }
        let sql = if dag {
            "SELECT json_extract(pins_json,'$.workflowProgress') FROM orchestration_runs WHERE id=?1"
        } else {
            "SELECT output_json FROM orchestration_steps WHERE run_id=?1 AND seq=1"
        };
        assert_eq!(checkpoint(sql)?.as_bytes(), old_bytes.as_bytes());
        assert!(
            lab.sql.query_row(
                "SELECT count(*)=1 FROM orchestration_runs WHERE id=?1 AND engine IN ('standard','graph') AND (budget_v2_json IS NULL OR json_valid(budget_v2_json))",
                [&run], |r| r.get::<_,bool>(0),
            )?
        );
        let projection: Vec<_> = events
            .iter()
            .filter_map(project)
            .map(|r| (r.kind.to_owned(), r.summary_json))
            .collect();
        let mut stmt = lab.sql.prepare(
            "SELECT kind,summary_json FROM companion_outbox WHERE run_id=?1 ORDER BY seq",
        )?;
        let outbox = stmt
            .query_map([&run], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(outbox.len(), projection.len());
        for ((out_kind, out_raw), (proj_kind, proj_raw)) in outbox.iter().zip(&projection) {
            assert_eq!(out_kind, proj_kind);
            if matches!(out_kind.as_str(), "budget.warn" | "budget.exceeded") {
                let out_val: Value = serde_json::from_str(out_raw)?;
                let proj_val: Value = serde_json::from_str(proj_raw)?;
                for (k, v) in proj_val.as_object().ok_or("projection object")? {
                    assert_eq!(&out_val[k], v, "{out_kind}.{k}");
                }
            } else {
                assert_eq!(out_raw, proj_raw);
            }
        }

        let count = |table| {
            lab.sql
                .query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                    row.get::<_, i64>(0)
                })
        };
        let stable_tables = [
            "orchestration_runs",
            "orchestration_steps",
            "decisions",
            "task_cards",
            "run_events",
            "companion_outbox",
        ];
        let before = stable_tables.map(count);
        let audit_count = count("approval_audit")?;
        let broadcasts = observed.lock().expect("events").len();
        let current = lab.db.get_run_view(&run).await?;
        let replay = rig.decide(req.clone()).await?;
        assert_eq!(serde_json::to_vec(&replay)?, serde_json::to_vec(&receipt)?);
        assert_eq!(
            serde_json::to_value(lab.db.get_run_view(&run).await?)?,
            serde_json::to_value(current)?
        );
        for (table, before) in stable_tables.into_iter().zip(before) {
            assert_eq!(count(table)?, before?, "replay changed {table} count");
        }
        assert_eq!(observed.lock().expect("events").len(), broadcasts);
        assert_eq!(count("approval_audit")?, audit_count + 1);
        assert_eq!(
            lab.sql.query_row(
                "SELECT count(*) FROM approval_audit WHERE request_id=?1 AND outcome='replayed'",
                [&req.request_id],
                |row| row.get::<_, i64>(0),
            )?,
            1
        );
        let mut changed = req;
        changed.note = Some("changed".into());
        assert!(
            matches!(rig.decide(changed).await, Err(error) if error.downcast_ref::<arr_kernel::error::AppError>().is_some_and(|e| e.code == ErrorCode::IdempotencyConflict))
        );
    }
    Ok(())
}

#[tokio::test]
async fn events_since_only_reads_committed_rows() -> Result {
    let lab = Lab::new()?;
    let mut conn = Connection::open(&lab.paths.db_path)?;
    let run = &lab.runs[0];
    for commit in [false, true] {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        run_events::append(
            &tx,
            run,
            "run.started",
            1,
            &json!({"engine":"standard","state":"planning"}),
            None,
            1,
        )?;
        assert_eq!(run_events::events_since(&tx, run, 0, 100)?.len(), 1);
        assert!(lab.db.events_since(run, 0, 100).await?.is_empty());
        if commit {
            tx.commit()?;
        } else {
            tx.rollback()?;
        }
        assert_eq!(
            lab.db.events_since(run, 0, 100).await?.len(),
            usize::from(commit)
        );
    }
    assert!(lab.db.events_since(run, 1, 100).await?.is_empty());
    assert!(lab.db.events_since(run, 0, 0).await?.is_empty());
    Ok(())
}

#[tokio::test]
async fn active_graph_is_checkpointed_after_two_hundred_events() -> Result {
    let lab = Lab::new()?;
    let run = &lab.runs[0];
    let mut conn = Connection::open(&lab.paths.db_path)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute(
        "UPDATE orchestration_runs SET event_authority='shadow',events_schema=1,
         state='execution',ended_at=NULL WHERE id=?1",
        [run],
    )?;
    run_events::append(
        &tx,
        run,
        "run.started",
        1,
        &json!({"engine":"graph","state":"execution","progress":{
            "version":1,"latest":[],"verdicts":[],"rounds":[],"feedback":{},"failures":{},
        }}),
        None,
        1,
    )?;
    for _ in 2..200 {
        run_events::append(&tx, run, "transition.recorded", 1, &json!({}), None, 1)?;
    }
    tx.commit()?;
    let view = lab.db.get_run_view(run).await?;
    lab.db
        .apply_transition(
            run,
            view.rev,
            RunPatch::default(),
            vec![],
            vec![],
            vec![],
            vec![],
        )
        .await?;
    let page = lab.db.events_since(run, 199, 10).await?;
    assert_eq!(page.len(), 2);
    assert_eq!(page[1].kind, "snapshot");
    let snapshot = fold(None, &page[1..]).expect("periodic checkpoint");
    assert_eq!(snapshot.seq, 201);
    assert_eq!(snapshot.state, OrchestrationState::Execution);
    Ok(())
}

#[tokio::test]
async fn projection_bytes_match_without_shadow_and_large_progress_uses_blobs() -> Result {
    let lab = Lab::new()?;
    let graph = arr_kernel::orchestrator::workflow::builtin_layout_design_template();
    let journal = json!({"_runtime":{"version":1,"initial":null,"decision_ids":[],"events":[]}});
    let progress = json!({
        "version":1,"latest":[1],"verdicts":[null],"rounds":[],"feedback":{},"failures":{},
        "advisories":{"0":"\u{754c}".repeat(6000)},
    });
    for dag in [false, true] {
        for (i, run) in lab.runs.iter().enumerate() {
            lab.sql.execute(
                "UPDATE orchestration_runs SET state='execution',ended_at=NULL,
                 pins_json=CASE WHEN ?1 THEN json_object('workflow',json(?4)) ELSE '{}' END,
                 event_authority=CASE WHEN ?2 THEN 'shadow' ELSE 'none' END,events_schema=?2 WHERE id=?3",
                params![dag,i == 0,run,serde_json::to_string(&graph)?],
            )?;
            let view = lab.db.get_run_view(run).await?;
            let patch = RunPatch {
                state: Some(OrchestrationState::Completed),
                workflow: dag.then(|| WorkflowTransition {
                    progress: progress.clone(),
                    audit: None,
                }),
                ..Default::default()
            };
            let step = StepWrite {
                step: view.steps[0].clone(),
                output_json: Some(journal.clone()),
            };
            lab.db
                .apply_transition(run, view.rev, patch, vec![step], vec![], vec![], vec![])
                .await?;
        }
        let sql = if dag {
            "SELECT json_extract(pins_json,'$.workflowProgress') FROM orchestration_runs WHERE id=?1"
        } else {
            "SELECT output_json FROM orchestration_steps WHERE run_id=?1 AND seq=1"
        };
        let bytes = |run: &str| lab.sql.query_row(sql, [run], |r| r.get::<_, String>(0));
        assert_eq!(bytes(&lab.runs[0])?, bytes(&lab.runs[1])?);
    }
    let events = lab.db.events_since(&lab.runs[0], 0, 100).await?;
    for kind in ["graph.progress", "snapshot"] {
        let event = events
            .iter()
            .find(|e| e.kind == kind)
            .ok_or("missing large event")?;
        let sha = event.payload["blob"]
            .as_str()
            .ok_or("missing blob reference")?;
        let body = run_event_blobs::get(&lab.sql, &lab.runs[0], sha)?.ok_or("missing blob body")?;
        assert!(body.len() > run_events::MAX_PAYLOAD_BYTES);
        assert_eq!(event.payload["bytes"], json!(body.len()));
    }
    assert!(lab.db.events_since(&lab.runs[1], 0, 100).await?.is_empty());
    Ok(())
}

#[tokio::test]
async fn start_replays_without_notifications_and_failed_start_never_broadcasts() -> Result {
    let lab = Lab::new()?;
    let rig = Rig::new(&lab, Barrier::Summary)?;
    let observed = Arc::new(Mutex::new(Vec::new()));
    let sink = observed.clone();
    let services = rig.services(&lab);
    let engine = OrchestratorEngine::new(lab.db.clone(), services.runs, services.runners)
        .with_emitter(move |event| sink.lock().expect("events").push(event));
    let req = OrchStartReq {
        session_id: "p1".into(),
        prompt: "Review.".into(),
        refs: vec![],
        workflow_id: None,
        mode: Default::default(),
        pins: Default::default(),
        review: Some(ReviewConfig {
            master: false,
            ..Default::default()
        }),
        budget: None,
        confirm: None,
        execution: ExecutionMode::PlanOnly,
        write_isolation: None,
        isolation: None,
    };
    let actor = ActorContext::desktop().fill_request_id("test-start-replay".into());
    lab.sql.execute_batch(
        "CREATE TABLE failed_commit(run TEXT REFERENCES orchestration_runs(id) DEFERRABLE INITIALLY DEFERRED);
         CREATE TRIGGER fail_before_commit AFTER INSERT ON run_events
         WHEN NEW.kind='run.started' BEGIN INSERT INTO failed_commit VALUES ('missing-run'); END;",
    )?;
    assert!(engine
        .start_as(actor.clone(), rig.config.clone(), req.clone())
        .await
        .is_err());
    assert!(observed.lock().expect("events").is_empty());
    assert_eq!(
        lab.sql
            .query_row("SELECT count(*) FROM run_events", [], |r| r
                .get::<_, i64>(0))?,
        0,
    );
    lab.sql.execute_batch("DROP TRIGGER fail_before_commit")?;
    let res = engine
        .start_as(actor.clone(), rig.config.clone(), req.clone())
        .await?;
    rig.until(&res.run_id, |v| v.ended_at.is_some()).await?;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    while !observed
        .lock()
        .expect("events")
        .iter()
        .any(|e| e.data.id == res.run_id && e.data.ended_at.is_some())
    {
        assert!(
            tokio::time::Instant::now() < deadline,
            "missing terminal broadcast"
        );
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let n = observed.lock().expect("events").len();
    assert!(n > 0);
    let replay = engine
        .start_as(actor.clone(), rig.config.clone(), req.clone())
        .await?;
    assert_eq!(serde_json::to_vec(&res)?, serde_json::to_vec(&replay)?);
    let mut changed = req;
    changed.prompt.push_str(" Changed");
    let conflict = engine.start_as(actor, rig.config.clone(), changed).await;
    assert!(matches!(conflict, Err(error) if error.code == ErrorCode::IdempotencyConflict));
    assert_eq!(observed.lock().expect("events").len(), n);
    assert_eq!(
        lab.sql.query_row(
            "SELECT count(*) FROM run_events WHERE run_id=?1 AND kind='run.started'",
            params![res.run_id],
            |r| r.get::<_, i64>(0)
        )?,
        1
    );
    engine.stop().await;
    Ok(())
}
