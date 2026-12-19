#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;
use support::{Lab, Result};

use arr_kernel::{
    ipc::dto::{
        DecisionChoiceKind as Choice, DecisionKind, NodeStatus, OrchestrationRunView,
        OrchestrationState, StepState, TranscriptStream,
    },
    orchestrator::OrchestratorEngine,
    runner::contract::{
        AbortReason, AgentEvent, AgentEventStream, AgentInvokeRequest, ExecutionHandle, ExitInfo,
        RawLine, RunnerEvent, RunnerSet, Transport,
    },
    runs::RunService,
    storage::Storage,
};
use arr_kernel_api::{AppError, ErrorCode};
use serde_json::{json, Value};
use std::sync::Arc;

async fn blocked(lab: &Lab) -> Result<(engine::Rig, OrchestrationRunView)> {
    lab.sql.execute("INSERT INTO quota_cooldowns VALUES ('unknown:openai','openai','quota_exhausted',NULL,1,1,NULL)",[])?;
    let rig = engine::Rig::new(lab, engine::Barrier::None)?;
    let run = rig.start(lab, true, false, false).await?;
    let view = rig
        .until(&run, |v| v.state == OrchestrationState::AwaitingDecision)
        .await?;
    let d = &view.decisions[0];
    assert_eq!(d.kind, DecisionKind::CapacityExhausted);
    assert!(d.step_id.is_none() && d.task_card_id.is_none());
    assert_eq!(
        d.options.iter().map(|o| o.choice).collect::<Vec<_>>(),
        [Choice::WaitAndResume, Choice::SwitchSeat, Choice::Stop]
    );
    assert_eq!(view.steps[0].state, StepState::Pending);
    let context: Value = serde_json::from_str(&d.context)?;
    assert_eq!(context["seat"]["aliasId"], "sol");
    assert_eq!(context["unknown_reset"], true);
    assert!(rig.replay.calls.lock().map_err(|_| "calls")?.is_empty());
    Ok((rig, view))
}

#[tokio::test]
async fn switch_authorizes_one_exact_launch_and_clears_on_success() -> Result {
    let lab = Lab::new()?;
    let (rig, view) = blocked(&lab).await?;
    let request = engine::decision(&view, "switch_seat")?;
    rig.decide(request.clone()).await?;
    let done = rig.until(&view.id, |v| v.ended_at.is_some()).await?;
    rig.decide(request).await?;
    assert_eq!(done.state, OrchestrationState::Completed);
    assert_eq!(done.steps.len(), 1);
    assert_eq!(done.steps[0].attempt, 1);
    assert_eq!(rig.replay.calls.lock().map_err(|_| "calls")?.len(), 1);
    assert_eq!(
        lab.sql
            .query_row("SELECT count(*) FROM quota_cooldowns", [], |r| r
                .get::<_, i64>(0))?,
        0
    );
    let events = lab.db.events_since(&view.id, 0, 100).await?;
    for kind in ["step.dispatched", "quota.cleared"] {
        assert_eq!(events.iter().filter(|e| e.kind == kind).count(), 1);
    }
    rig.engine.stop().await;
    Ok(())
}

struct FailFirst(Arc<engine::Replay>);

#[async_trait::async_trait]
impl Transport for FailFirst {
    fn id(&self) -> &str {
        self.0.id()
    }

    async fn health_check(&self) -> std::result::Result<Vec<NodeStatus>, AppError> {
        self.0.health_check().await
    }

    async fn abort(
        &self,
        handle: &ExecutionHandle,
        reason: AbortReason,
    ) -> std::result::Result<(), AppError> {
        self.0.abort(handle, reason).await
    }

    async fn invoke(
        &self,
        req: AgentInvokeRequest,
    ) -> std::result::Result<AgentEventStream, AppError> {
        let mut stream = self.0.invoke(req).await?;
        let invalid = || AppError::new(ErrorCode::InvalidArgument, "Invalid quota fixture");
        if self.0.calls.lock().map_err(|_| invalid())?.len() == 1 {
            let error: AgentEvent = serde_json::from_value(json!({
                "kind":"error","code":"PROCESS_EXIT_NONZERO","message":"limited",
                "provider":{"origin":{"parser":"codex-exec-json","record":"turn.failed",
                    "parser_version":1,"text_source":"terminal"},
                    "http_status":429,"rule_id":"structured.v1.http_429"}
            }))
            .map_err(|_| invalid())?;
            let (tx, events) = tokio::sync::mpsc::channel(2);
            let failure = RunnerEvent::Parsed {
                raw: RawLine {
                    stream: TranscriptStream::Stdout,
                    bytes: b"limited\n".to_vec(),
                    received_at: 1,
                },
                events: vec![error],
            };
            for event in [failure, RunnerEvent::Exited(ExitInfo { code: Some(1) })] {
                tx.try_send(Ok(event)).map_err(|_| invalid())?;
            }
            stream.events = events;
        }
        Ok(stream)
    }
}

#[tokio::test]
async fn retry_withdrawn_at_w5_uses_its_own_switch_once_not_the_previous_wait() -> Result {
    let lab = Lab::new()?;
    let mut rig = engine::Rig::new(&lab, engine::Barrier::None)?;
    rig.engine = Arc::new(OrchestratorEngine::new(
        lab.db.clone(),
        RunService::new(&lab.paths, |_| {}),
        RunnerSet::with_local(Arc::new(FailFirst(rig.replay.clone()))).with_exec(fake_exec::fake()),
    ));
    let run = rig.start(&lab, true, false, false).await?;
    let first = rig
        .until(&run, |v| v.state == OrchestrationState::AwaitingDecision)
        .await?;
    assert_eq!(first.steps[0].state, StepState::Failed);
    assert_eq!(first.decisions[0].kind, DecisionKind::CapacityExhausted);

    // Expire A's strike on resolution, then inject a fresh strike between B's W2 and W5.
    lab.sql.execute_batch(
        "CREATE TRIGGER expire_first AFTER UPDATE ON decisions WHEN NEW.choice='wait_and_resume'
         BEGIN UPDATE quota_cooldowns SET until_ms=0; END;
         CREATE TRIGGER cool_again AFTER INSERT ON orchestration_steps WHEN NEW.attempt=2
         BEGIN UPDATE quota_cooldowns SET until_ms=NULL,strikes=strikes+1; END;",
    )?;
    rig.decide(engine::decision(&first, "wait_and_resume")?)
        .await?;
    let retry = rig
        .until(&run, |v| {
            v.state == OrchestrationState::AwaitingDecision && v.decisions.len() == 2
        })
        .await?;
    let step = &retry.steps[1];
    assert_eq!(step.attempt, 2);
    assert_eq!(step.state, StepState::Pending);
    assert_eq!(rig.replay.calls.lock().map_err(|_| "calls")?.len(), 1);
    let markers = || -> Result<Value> {
        let raw: String = lab.sql.query_row(
            "SELECT json_extract(pins_json,'$.awaiting_capacity') FROM orchestration_runs WHERE id=?1",
            [&run],
            |r| r.get(0),
        )?;
        Ok(serde_json::from_str(&raw)?)
    };
    let pending = markers()?;
    assert_eq!(pending.as_object().ok_or("markers")?.len(), 1);
    assert_eq!(pending[&step.id]["span_id"], json!(step.span_id));
    let request = engine::decision(&retry, "switch_seat")?;
    rig.decide(request.clone()).await?;
    let done = rig.until(&run, |v| v.ended_at.is_some()).await?;
    rig.decide(request).await?;
    assert_eq!(done.state, OrchestrationState::Completed);
    assert_eq!(done.steps.len(), 2);
    let admitted = done.steps[1].span_id.as_ref().ok_or("admitted span")?;
    assert_ne!(Some(admitted), step.span_id.as_ref());
    let receipt: String = lab.sql.query_row(
        "SELECT json_extract(choice_json,'$.admitted_span_id') FROM decisions
         WHERE run_id=?1 AND choice='switch_seat'",
        [&run],
        |r| r.get(0),
    )?;
    assert_eq!(&receipt, admitted);
    assert_eq!(markers()?, json!({}));
    let calls = rig.replay.calls.lock().map_err(|_| "calls")?.clone();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[1], (step.id.clone(), receipt));
    rig.engine.stop().await;
    Ok(())
}

#[tokio::test]
async fn stop_never_dispatches() -> Result {
    let lab = Lab::new()?;
    let (rig, view) = blocked(&lab).await?;
    let stopped = rig.decide(engine::decision(&view, "stop")?).await?;
    assert_eq!(stopped.state, OrchestrationState::Cancelled);
    assert!(rig.replay.calls.lock().map_err(|_| "calls")?.is_empty());
    rig.engine.stop().await;
    Ok(())
}

#[tokio::test]
async fn wait_is_host_authored_and_unknown_policy_reopens_instead_of_launching() -> Result {
    let mut lab = Lab::new()?;
    let (rig, view) = blocked(&lab).await?;
    rig.decide(engine::decision(&view, "wait_and_resume")?)
        .await?;
    rig.engine.stop().await;
    let policy: String = lab.sql.query_row(
        "SELECT json_extract(choice_json,'$.resume.policy') FROM decisions WHERE id=?1",
        [&view.decisions[0].id],
        |r| r.get(0),
    )?;
    assert_eq!(policy, "on_trigger");
    let events = lab.db.events_since(&view.id, 0, 100).await?;
    assert!(events
        .iter()
        .any(|e| e.kind == "decision.resolved"
            && e.payload["resume"] == json!({"policy":"on_trigger"})));
    lab.sql.execute("UPDATE decisions SET choice_json=json_set(choice_json,'$.resume.policy','future') WHERE id=?1",[&view.decisions[0].id])?;
    lab.db = Storage::init(&lab.paths)?;
    let restored = engine::Rig::new(&lab, engine::Barrier::None)?;
    let restart = lab.db.get_run_view(&view.id).await?;
    let _ = restored.decide(engine::decision(&restart, "resume")?).await;
    let pending = lab.db.get_run_view(&view.id).await?;
    assert!(pending
        .decisions
        .iter()
        .any(|d| d.kind == DecisionKind::CapacityExhausted
            && d.state == arr_kernel::ipc::dto::DecisionState::Pending));
    assert!(restored
        .replay
        .calls
        .lock()
        .map_err(|_| "calls")?
        .is_empty());
    restored.engine.stop().await;
    Ok(())
}
