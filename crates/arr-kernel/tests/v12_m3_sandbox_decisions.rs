#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

use support::{Lab, Result};

use arr_kernel::ipc::dto::{
    DecisionChoiceKind as C, DecisionKind, OrchestrationRunView, OrchestrationState, StepState,
};

async fn blocked(lab: &Lab) -> Result<(engine::Rig, OrchestrationRunView)> {
    let rig = engine::Rig::new(lab, engine::Barrier::None)?;
    lab.sql.execute("UPDATE exe_caps SET caps_json=json_set(caps_json,'$.sandbox.declared',json_object('kind','wrappable'))",[])?;
    let run = rig.start(lab, true, false, false).await?;
    let view = rig
        .until(&run, |v| {
            v.state == OrchestrationState::AwaitingDecision || v.ended_at.is_some()
        })
        .await?;
    assert_eq!(view.state, OrchestrationState::AwaitingDecision);
    assert_eq!(view.decisions[0].kind, DecisionKind::SandboxUnavailable);
    Ok((rig, view))
}

#[tokio::test]
async fn rt09_no_provider_parks_one_attempt_and_stop_cancels_it() -> Result {
    let lab = Lab::new()?;
    let (rig, view) = blocked(&lab).await?;
    let d = &view.decisions[0];
    assert_eq!(d.step_id.as_ref(), Some(&view.steps[0].id));
    assert_eq!(view.steps[0].state, StepState::Pending);
    assert_eq!(
        d.options.iter().map(|o| o.choice).collect::<Vec<_>>(),
        [C::WaitAndResume, C::RunWeakIsolation, C::Stop]
    );
    let stopped = rig.decide(engine::decision(&view, "stop")?).await?;
    assert_eq!(stopped.state, OrchestrationState::Cancelled);
    assert_eq!(stopped.steps[0].state, StepState::Cancelled);
    assert!(rig.replay.calls.lock().map_err(|_| "calls")?.is_empty());
    rig.engine.stop().await;
    Ok(())
}

#[tokio::test]
async fn wait_is_authored_by_host_and_does_not_start_a_retry_loop() -> Result {
    let lab = Lab::new()?;
    let (rig, view) = blocked(&lab).await?;
    let req = engine::decision(&view, "wait_and_resume")?;
    let accepted = rig.decide(req.clone()).await?;
    assert_eq!(rig.decide(req).await?.rev, accepted.rev);
    rig.engine.stop().await;
    let receipt: String = lab.sql.query_row(
        "SELECT json_remove(choice_json,'$.approvalRequest','$.approvalReceipt',
                '$.approvalActorKind','$.approvalTarget','$.approvalTier','$.meta')
         FROM decisions WHERE id=?1 AND json_extract(choice_json,'$.approvalTier')='t1'
         AND json_extract(choice_json,'$.approvalRequest.choice')='wait_and_resume'
         AND json_extract(choice_json,'$.approvalReceipt.id')=run_id",
        [&view.decisions[0].id],
        |r| r.get(0),
    )?;
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&receipt)?,
        serde_json::json!({"resume":{"policy":"on_trigger"}})
    );
    assert!(rig.replay.calls.lock().map_err(|_| "calls")?.is_empty());
    assert_eq!(
        lab.db
            .events_since(&view.id, 0, 100)
            .await?
            .iter()
            .filter(|e| e.kind == "step.withheld")
            .count(),
        1
    );
    Ok(())
}
