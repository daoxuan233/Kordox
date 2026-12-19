#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[allow(dead_code)]
#[path = "fixtures/v12_m4/race_schedule/mod.rs"]
mod race;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;
use arr_kernel::ipc::dto::*;
use arr_kernel_api::ErrorCode;
use engine::Barrier;
use race::*;
use serde_json::{json, Value};
use support::{Lab, Result};

#[tokio::test]
async fn desktop_race_keeps_v1_hash_worktrees_and_no_window() -> Result {
    let (lab, rig) = setup(Barrier::None)?;
    let spec = request()?.spec;
    let started = rig.engine.race_start(rig.config.clone(), spec).await?;
    assert_eq!(started.workflow_id, HASH);
    let view = rig.until(&started.run_id, |v| v.ended_at.is_some()).await?;
    assert_eq!(view.state, OrchestrationState::Completed);
    assert_eq!(view.workflow_id.as_deref(), Some(HASH));
    assert_eq!(rig.replay.calls.lock().map_err(|_| "calls")?.len(), 2);
    let (raw, origin): (String, String) = lab.sql.query_row(
        "SELECT pins_json,origin_json FROM orchestration_runs WHERE id=?1",
        [&started.run_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let pins: Value = serde_json::from_str(&raw)?;
    assert!(pins.get("raceSchedule").is_none());
    assert_eq!(
        pins["raceWorktrees"],
        json!({"seat-0":started.seats[0].worktree_id,"seat-1":started.seats[1].worktree_id})
    );
    let origin: Value = serde_json::from_str(&origin)?;
    assert_eq!(origin["channel"], "desktop");
    assert_eq!(origin["race"]["budget"]["maxCostMicros"], 3000);
    assert_eq!(count(&lab, "SELECT count(*) FROM race_schedule_fires")?, 0);
    rig.engine.stop().await;
    Ok(())
}

#[tokio::test]
async fn adversarial_and_seat_errors_precede_any_write() -> Result {
    let lab = Lab::new()?;
    let rig = rig(&lab, Barrier::None)?;
    let mut spec = request()?.spec;
    spec.adversarial.enabled = true;
    let err = rig
        .engine
        .race_start(rig.config.clone(), spec.clone())
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::InvalidArgument);
    assert_eq!(
        err.detail,
        Some(json!({"reason":"adversarial_unavailable"}))
    );
    spec.adversarial.enabled = false;
    spec.seats.pop();
    let err = rig
        .engine
        .race_start(rig.config.clone(), spec)
        .await
        .unwrap_err();
    assert!(err.message.contains("spec.seats"));
    assert_eq!(count(&lab, "SELECT count(*) FROM sessions")?, 2);
    Ok(())
}

fn capture(lab: &Lab) -> Result {
    lab.sql.execute_batch(
        "CREATE TABLE initial_launch (pins TEXT, origin TEXT);
        CREATE TRIGGER capture_launch AFTER INSERT ON orchestration_runs
        BEGIN INSERT INTO initial_launch VALUES(NEW.pins_json,NEW.origin_json); END",
    )?;
    Ok(())
}

fn snapshot(lab: &Lab) -> Result<(String, String)> {
    Ok(lab
        .sql
        .query_row("SELECT pins,origin FROM initial_launch", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })?)
}

#[tokio::test]
async fn tuple_and_schedule_differ_only_in_the_two_launch_fields() -> Result {
    let (scheduled, sched) = setup(Barrier::None)?;
    capture(&scheduled)?;
    block(&scheduled)?;
    enable(&sched, request()?).await?;
    tick(&sched).await?;
    let (pins, origin) = snapshot(&scheduled)?;
    let mut pins: Value = serde_json::from_str(&pins)?;
    assert_eq!(pins["workflowId"], HASH);
    assert_eq!(serde_json::from_str::<Value>(&origin)?["channel"], "system");
    let extra = pins
        .as_object_mut()
        .ok_or("object")?
        .remove("raceSchedule")
        .ok_or("schedule")?;
    assert_eq!(extra.as_object().ok_or("pins")?.len(), 3);
    let trees = serde_json::from_value(pins["raceWorktrees"].clone())?;
    sched.engine.stop().await;

    let (old, legacy) = setup(Barrier::None)?;
    capture(&old)?;
    block(&old)?;
    let spec = request()?.spec;
    let req = OrchStartReq {
        session_id: "p1".into(),
        workflow_id: Some(HASH.into()),
        prompt: spec.prompt,
        refs: spec.refs,
        mode: Default::default(),
        review: None,
        pins: Default::default(),
        execution: ExecutionMode::Sandbox,
        write_isolation: Some(WriteIsolationMode::GitWorktree),
        isolation: Some(RunIsolationReq {
            mode: arr_kernel_api::isolation::IsolationMode::Worktree,
            ..Default::default()
        }),
        budget: Some(RunBudgetReq { max_tokens: 1000 }),
        confirm: None,
    };
    legacy
        .engine
        .legacy_race_for_test(
            arr_kernel_api::TestOnly::new(),
            legacy.config.clone(),
            req,
            &spec.seats,
            trees,
        )
        .await?;
    let (base, origin) = snapshot(&old)?;
    assert_eq!(
        origin,
        json!({"channel":"desktop","deviceId":null,"path":null,"requestId":null}).to_string()
    );
    assert_eq!(base, pins.to_string());
    legacy.engine.stop().await;
    Ok(())
}
