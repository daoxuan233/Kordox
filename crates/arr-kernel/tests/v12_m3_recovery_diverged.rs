#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;
use support::{Lab, Result};

#[path = "fixtures/v12_m3/resume/mod.rs"]
mod resume;
use arr_kernel::{
    error::{AppError, ErrorCode},
    ipc::dto::{
        DecisionChoiceKind, DecisionKind, DecisionState, OrchestrationRunView, OrchestrationState,
        SpanState, StepState,
    },
    storage::{
        repo::{run_event_blobs, run_events, spans::SpanCompletion},
        Storage,
    },
};
use rusqlite::{config::DbConfig, params, Connection};
use serde_json::json;

async fn interrupted_standard() -> Result<(Lab, engine::Rig, OrchestrationRunView)> {
    let mut lab = Lab::new()?;
    let (first, stream) = resume::rig(&lab, Some(3))?;
    let run = first.start(&lab, false, false, false).await?;
    tokio::time::timeout(
        std::time::Duration::from_secs(10),
        stream.reached.notified(),
    )
    .await?;
    first.engine.stop().await;
    lab.db = Storage::init(&lab.paths)?;
    let restart = lab.db.get_run_view(&run).await?;
    let second = engine::Rig::new(&lab, engine::Barrier::None)?;
    Ok((lab, second, restart))
}

#[tokio::test]
async fn standard_replay_read_error_leaves_restart_retryable() -> Result {
    let (mut lab, second, restart) = interrupted_standard().await?;
    let tx = lab.sql.transaction()?;
    let blob = run_event_blobs::put(&tx, &restart.id, b"{}")?;
    run_events::append(
        &tx,
        &restart.id,
        "transition.recorded",
        1,
        &json!({"blob": blob, "bytes": 2}),
        None,
        1,
    )?;
    tx.commit()?;

    // Fail the blob SELECT without preventing decision writes or changing the event.
    lab.sql
        .execute_batch("ALTER TABLE run_event_blobs RENAME COLUMN bytes TO unavailable_bytes")?;
    let result = second.decide(engine::decision(&restart, "resume")?).await;
    lab.sql
        .execute_batch("ALTER TABLE run_event_blobs RENAME COLUMN unavailable_bytes TO bytes")?;
    let error = result.err().ok_or("expected replay read error")?;
    let after = lab.db.get_run_view(&restart.id).await?;
    assert_eq!(after.rev, restart.rev);
    assert!(!after
        .decisions
        .iter()
        .any(|d| d.kind == DecisionKind::RecoveryDiverged));
    assert_eq!(
        error.downcast_ref::<AppError>().ok_or("typed error")?.code,
        ErrorCode::DbError
    );

    second.decide(engine::decision(&restart, "resume")?).await?;
    let done = second.until(&restart.id, |v| v.ended_at.is_some()).await?;
    second.engine.stop().await;
    assert_eq!(done.state, OrchestrationState::Completed);
    Ok(())
}

#[tokio::test]
async fn incompatible_standard_replay_still_requires_stop() -> Result {
    let (mut lab, second, restart) = interrupted_standard().await?;
    let tx = lab.sql.transaction()?;
    run_events::append(&tx, &restart.id, "future.kind", 1, &json!({}), None, 1)?;
    tx.commit()?;
    assert!(second
        .decide(engine::decision(&restart, "resume")?)
        .await
        .is_err());
    let blocked = lab.db.get_run_view(&restart.id).await?;
    second.engine.stop().await;
    let card = blocked
        .decisions
        .iter()
        .find(|d| d.state == DecisionState::Pending)
        .ok_or("pending")?;
    assert_eq!(card.kind, DecisionKind::RecoveryDiverged);
    assert_eq!(card.options.len(), 1);
    assert_eq!(card.options[0].choice, DecisionChoiceKind::Stop);
    Ok(())
}

#[tokio::test]
async fn incompatible_replay_supersedes_restart_before_finish_or_any_other_transition() -> Result {
    for fault in [
        "future",
        "unknown",
        "progress",
        "version",
        "span",
        "key",
        "binding",
        "cooled",
        "failed",
        "completed",
    ] {
        let mut lab = Lab::new()?;
        let (first, stream) = resume::rig(&lab, Some(3))?;
        let run = first.start(&lab, true, false, false).await?;
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            stream.reached.notified(),
        )
        .await?;
        first.engine.stop().await;
        let before = lab.db.get_run_view(&run).await?;
        let span = before.steps[0].span_id.as_ref().ok_or("span")?;
        if fault == "span" {
            lab.sql.execute(
                "UPDATE orchestration_steps SET span_id=NULL WHERE run_id=?1",
                [&run],
            )?;
        } else if fault == "binding" {
            // Simulate on-disk corruption on a private fixture connection only.
            // The application connections and the write-once trigger stay intact.
            let corrupt = Connection::open(&lab.paths.db_path)?;
            corrupt.set_db_config(DbConfig::SQLITE_DBCONFIG_ENABLE_TRIGGER, false)?;
            assert_eq!(
                corrupt.execute(
                    "UPDATE execution_spans SET cli_session_ref='wrong-session' WHERE id=?1",
                    [span],
                )?,
                1
            );
        } else if matches!(fault, "cooled" | "failed" | "completed") {
            // W6 committed, but the scheduler has not yet written step progress.
            let failed = fault != "completed";
            let evidence = (fault == "cooled").then(|| {
                json!({
                    "origin":{"parser":"codex-exec-json","record":"turn.failed","parser_version":1,
                        "text_source":"terminal"},
                    "http_status":429,"rule_id":"structured.v1.http_429"
                })
            });
            lab.db
                .complete_span_with_evidence(
                    span,
                    SpanCompletion {
                        state: if failed {
                            SpanState::Failed
                        } else {
                            SpanState::Done
                        },
                        exit_code: Some(i32::from(failed)),
                        error_code: None,
                        external_approval_only: false,
                        error_message: None,
                        final_text: None,
                    },
                    [0; 32],
                    None,
                    evidence.map(serde_json::from_value).transpose()?,
                )
                .await?;
            let events = lab.db.events_since(&run, 0, 1000).await?;
            let recorded = |kind: &str| {
                events.iter().any(|e| {
                    e.kind == kind && e.payload["span"] == *span && !e.payload["seq"].is_number()
                })
            };
            if failed {
                assert!(recorded("step.failed"));
                assert_eq!(recorded("quota.cooled"), fault == "cooled");
            } else {
                assert!(recorded("step.completed"));
            }
            assert_eq!(
                lab.sql.execute(
                    "UPDATE execution_spans SET state=?2 WHERE id=?1",
                    params![span, if failed { "done" } else { "failed" }],
                )?,
                1
            );
        } else {
            lab.sql.execute(
                "UPDATE execution_spans SET state='done',ended_at=1 WHERE id=?1",
                [span],
            )?;
        }
        match fault {
            "future" | "unknown" => {
                lab.sql.execute(
                    "INSERT INTO run_events(run_id,seq,kind,schema_version,payload_json,created_at)
                    SELECT ?1,max(seq)+1,?2,?3,'{}',1 FROM run_events WHERE run_id=?1",
                    params![
                        run,
                        if fault == "future" {
                            "step.changed"
                        } else {
                            "future.kind"
                        },
                        if fault == "future" { 99 } else { 1 }
                    ],
                )?;
            }
            "progress" => {
                lab.sql.execute("UPDATE orchestration_runs SET pins_json=json_set(pins_json,'$.workflowProgress.skip_verification',json('true')) WHERE id=?1",[&run])?;
            }
            "key" => {
                lab.sql.execute("UPDATE orchestration_runs SET pins_json=json_set(pins_json,'$.recovery_key','wrong') WHERE id=?1",[&run])?;
            }
            "version" => {
                lab.sql.execute("UPDATE orchestration_runs SET pins_json=json_set(pins_json,'$.workflowProgress.version',99) WHERE id=?1",[&run])?;
            }
            _ => (),
        }
        lab.db = Storage::init(&lab.paths)?;
        let restart = lab.db.get_run_view(&run).await?;
        let events = lab.db.events_since(&run, 0, 1000).await?;
        let second = engine::Rig::new(&lab, engine::Barrier::None)?;
        assert!(
            second
                .decide(engine::decision(&restart, "resume")?)
                .await
                .is_err(),
            "{fault}"
        );
        let blocked = lab.db.get_run_view(&run).await?;
        assert_eq!(blocked.rev, restart.rev + 1);
        assert_eq!(blocked.steps[0].state, StepState::Running);
        assert_eq!(blocked.decisions.len(), 2);
        assert!(blocked
            .decisions
            .iter()
            .any(|d| d.kind == DecisionKind::AppRestarted && d.state == DecisionState::Superseded));
        let d = blocked
            .decisions
            .iter()
            .find(|d| d.state == DecisionState::Pending)
            .ok_or("diverged")?;
        assert_eq!(d.kind, DecisionKind::RecoveryDiverged);
        assert!(d.step_id.is_none() && d.task_card_id.is_none());
        assert_eq!(d.options.len(), 1);
        assert_eq!(d.options[0].choice, DecisionChoiceKind::Stop);
        let delta = lab
            .db
            .events_since(&run, events.last().ok_or("events")?.seq, 100)
            .await?;
        for kind in ["decision.superseded", "decision.opened"] {
            assert_eq!(delta.iter().filter(|e| e.kind == kind).count(), 1);
        }
        assert!(!delta
            .iter()
            .any(|e| e.kind.starts_with("step.") || e.kind == "graph.progress"));
        second.decide(engine::decision(&blocked, "stop")?).await?;
        second.engine.stop().await;
    }
    Ok(())
}
