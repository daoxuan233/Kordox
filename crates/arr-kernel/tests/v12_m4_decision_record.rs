#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

use arr_kernel::{
    ids::new_id,
    ipc::dto::*,
    storage::repo::decisions::{DecisionWrite, NewDecision},
};
use arr_kernel_api::{ActorContext, ErrorCode, TestOnly};
use engine::{Barrier, Rig};
use rusqlite::params;
use serde_json::json;
use support::{Lab, Result};

fn open(
    lab: &Lab,
    run: &str,
    kind: &str,
    choice: &str,
    card: Option<&str>,
) -> Result<OrchDecideReq> {
    let id = new_id();
    let options = json!([{"choice":choice,"label":"choose","recommended":false,"requiresConfirm":false,"disabledReason":null}]);
    lab.sql.execute("INSERT INTO decisions(id,run_id,kind,state,task_card_id,title,context_json,options_json,created_at,rev)
        VALUES(?1,?2,?3,'pending',?4,'Choose',json_quote('context'),?5,1,0)",params![id,run,kind,card,options.to_string()])?;
    Ok(serde_json::from_value(
        json!({"requestId":new_id(),"decisionId":id,"runId":run,"rev":0,"choice":choice}),
    )?)
}

fn setup() -> Result<(Lab, Rig)> {
    let lab = Lab::new()?;
    lab.sql.execute_batch("UPDATE orchestration_runs SET event_authority='primary',events_schema=1,pins_json=json_object('marker',1)")?;
    let rig = Rig::new(&lab, Barrier::None)?;
    Ok((lab, rig))
}

fn snapshot(lab: &Lab) -> Result<Vec<Vec<rusqlite::types::Value>>> {
    let mut rows = Vec::new();
    for sql in [
        "SELECT state,pins_json,rev,ended_at FROM orchestration_runs ORDER BY id",
        "SELECT * FROM orchestration_steps ORDER BY id",
    ] {
        let mut stmt = lab.sql.prepare(sql)?;
        let cols = stmt.column_count();
        for row in stmt.query_map([], |r| {
            (0..cols)
                .map(|i| r.get(i))
                .collect::<rusqlite::Result<Vec<_>>>()
        })? {
            rows.push(row?);
        }
    }
    Ok(rows)
}

fn counts(lab: &Lab) -> Result<Vec<i64>> {
    [
        "decisions",
        "approval_audit",
        "audit_logs",
        "run_events",
        "companion_outbox",
    ]
    .iter()
    .map(|t| {
        Ok(lab
            .sql
            .query_row(&format!("SELECT count(*) FROM {t}"), [], |r| r.get(0))?)
    })
    .collect()
}

#[tokio::test]
async fn terminal_options_are_record_only_and_replay_without_writes() -> Result {
    let (lab, rig) = setup()?;
    let run = &lab.runs[0];
    let baseline = snapshot(&lab)?;
    for (kind, choices) in [
        ("merge_conflict", &["stop", "mediate", "eject_card"][..]),
        (
            "contract_drift",
            &["stop", "accept_drift", "requeue_with_notice"][..],
        ),
        ("race_inconclusive", &["stop"][..]),
    ] {
        for choice in choices {
            let req = open(
                &lab,
                run,
                kind,
                choice,
                (kind != "race_inconclusive").then_some(&lab.cards[0]),
            )?;
            let mut stale = req.clone();
            stale.rev += 1;
            assert_eq!(
                rig.engine
                    .decide_as(ActorContext::desktop(), None, stale)
                    .await
                    .err()
                    .ok_or("stale accepted")?
                    .code,
                ErrorCode::DecisionStale
            );
            let view = rig
                .engine
                .decide_as(ActorContext::desktop(), None, req.clone())
                .await?;
            assert_eq!(view.state, OrchestrationState::Completed);
            let row: (String, String, String, String) = lab.sql.query_row(
                "SELECT state,choice,actor,choice_json FROM decisions WHERE request_id=?1",
                [&req.request_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )?;
            assert_eq!(
                row,
                (
                    "resolved".into(),
                    choice.to_string(),
                    "user".into(),
                    "{}".into()
                )
            );
            let before = counts(&lab)?;
            assert_eq!(json!(rig.decide(req.clone()).await?), json!(view));
            assert_eq!(counts(&lab)?, before);
            let mut changed = req;
            changed.note = Some("different".into());
            assert_eq!(
                rig.engine
                    .decide_as(ActorContext::desktop(), None, changed)
                    .await
                    .err()
                    .ok_or("conflict accepted")?
                    .code,
                ErrorCode::IdempotencyConflict
            );
            assert_eq!(snapshot(&lab)?, baseline);
        }
    }
    assert_eq!(
        lab.sql.query_row(
            "SELECT count(*) FROM run_events WHERE kind='decision.resolved'",
            [],
            |r| r.get::<_, i64>(0)
        )?,
        7
    );
    Ok(())
}

#[tokio::test]
async fn pick_winner_is_run_scoped_and_part_of_the_fingerprint() -> Result {
    let (lab, rig) = setup()?;
    let mut req = open(&lab, &lab.runs[0], "race_inconclusive", "pick_winner", None)?;
    lab.sql.execute("INSERT INTO race_entries(id,run_id,seat_id,node_id,provider,model_family,created_at,updated_at)
        VALUES('winner',?1,'s','n','p','m',1,1),('foreign',?2,'s','n','p','m',1,1)",params![lab.runs[0],lab.runs[1]])?;
    for id in [None, Some("foreign"), Some("missing")] {
        req.options = Some(serde_json::from_value(json!({"entryId":id}))?);
        req.request_id = new_id();
        assert_eq!(
            rig.engine
                .decide_as(ActorContext::desktop(), None, req.clone())
                .await
                .err()
                .ok_or("bad entry accepted")?
                .code,
            ErrorCode::InvalidArgument
        );
    }
    req.options = Some(serde_json::from_value(json!({"entryId":"winner"}))?);
    req.request_id = new_id();
    rig.decide(req.clone()).await?;
    assert_eq!(
        lab.sql.query_row(
            "SELECT choice_json FROM decisions WHERE id=?1",
            [&req.decision_id],
            |r| r.get::<_, String>(0)
        )?,
        r#"{"entryId":"winner"}"#
    );
    req.options = None;
    assert_eq!(
        rig.engine
            .decide_as(ActorContext::desktop(), None, req)
            .await
            .err()
            .ok_or("entry not fingerprinted")?
            .code,
        ErrorCode::IdempotencyConflict
    );
    let mut stop = open(
        &lab,
        &lab.runs[0],
        "merge_conflict",
        "stop",
        Some(&lab.cards[0]),
    )?;
    stop.options = Some(serde_json::from_value(json!({"entryId":"winner"}))?);
    assert_eq!(
        rig.engine
            .decide_as(ActorContext::desktop(), None, stop)
            .await
            .err()
            .ok_or("stop accepted entry")?
            .code,
        ErrorCode::InvalidArgument
    );
    Ok(())
}

#[tokio::test]
async fn live_stop_does_not_cancel_and_actor_decision_queues_then_promotes() -> Result {
    let (lab, rig) = setup()?;
    let run = &lab.runs[0];
    lab.sql.execute(
        "UPDATE orchestration_runs SET state='execution',ended_at=NULL WHERE id=?1",
        [run],
    )?;
    let req = open(&lab, run, "contract_drift", "stop", Some(&lab.cards[0]))?;
    let view = lab.db.get_run_view(run).await?;
    lab.db
        .apply_transition(
            run,
            view.rev,
            Default::default(),
            vec![],
            vec![],
            vec![DecisionWrite::Insert(NewDecision {
                id: "actor".into(),
                kind: DecisionKind::StepFailure,
                task_card_id: None,
                step_id: Some(lab.steps[0].clone()),
                anchor_span_id: None,
                title: "Actor decision".into(),
                context: "failure".into(),
                options: vec![],
            })],
            vec![],
        )
        .await?;
    let view = lab.db.get_run_view(run).await?;
    assert_eq!(view.queued_decision_count, 1);
    assert_eq!(
        lab.sql.query_row(
            "SELECT state FROM decisions WHERE id='actor' AND queued=1",
            [],
            |r| r.get::<_, String>(0)
        )?,
        "superseded"
    );
    let before = snapshot(&lab)?;
    let view = rig.decide(req).await?;
    assert_eq!(snapshot(&lab)?, before);
    assert_eq!(view.queued_decision_count, 0);
    assert!(view
        .decisions
        .iter()
        .any(|d| d.id == "actor" && d.state == DecisionState::Pending));
    Ok(())
}

#[tokio::test]
async fn dag_mailbox_rejects_direct_m4_command() -> Result {
    let lab = Lab::new()?;
    let rig = Rig::new(&lab, Barrier::Slot)?;
    let run = rig.start(&lab, true, false, false).await?;
    tokio::time::timeout(
        std::time::Duration::from_secs(15),
        rig.replay.started.notified(),
    )
    .await?;
    let req = open(&lab, &run, "race_inconclusive", "stop", None)?;
    let result = rig
        .engine
        .send_actor_decision_for_test(TestOnly::new(), req.clone())
        .await;
    assert_eq!(
        result.err().ok_or("actor accepted M4")?.code,
        ErrorCode::OrchInvalidTransition
    );
    let view = rig.decide(req).await?;
    assert!(view.ended_at.is_none());
    rig.replay.release.notify_one();
    rig.engine.stop().await;
    Ok(())
}

#[test]
fn legacy_options_remain_byte_identical() -> Result {
    for old in [r#"{}"#, r#"{"newMaxTokens":400,"effortMax":true}"#] {
        let options: OrchDecideOptions = serde_json::from_str(old)?;
        assert!(options.entry_id.is_none());
        assert_eq!(serde_json::to_string(&options)?, old);
    }
    Ok(())
}
