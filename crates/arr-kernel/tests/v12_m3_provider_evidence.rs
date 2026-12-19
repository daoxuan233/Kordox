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
    aliases::model::ErrorHint,
    ipc::dto::{DecisionKind, NodeStatus, OrchestrationState, TranscriptStream},
    orchestrator::OrchestratorEngine,
    runner::contract::{
        AbortReason, AgentEvent, AgentEventStream, AgentInvokeRequest, ExecutionHandle, ExitInfo,
        RawLine, RunnerEvent, RunnerSet, Transport,
    },
    runs::RunService,
};
use arr_kernel_api::{AppError, ErrorCode};
use serde_json::json;
use std::sync::Arc;

#[test]
fn old_error_event_is_byte_exact() -> Result {
    let line = r#"{"kind":"error","code":"PROCESS_EXIT_NONZERO","message":"429 rate limit"}"#;
    let event: AgentEvent = serde_json::from_str(line)?;
    assert!(matches!(event, AgentEvent::Error { provider: None, .. }));
    assert_eq!(serde_json::to_string(&event)?, line);
    Ok(())
}

struct Failure(bool);

#[async_trait::async_trait]
impl Transport for Failure {
    fn id(&self) -> &str {
        "local"
    }
    async fn health_check(&self) -> std::result::Result<Vec<NodeStatus>, AppError> {
        Ok(vec![])
    }
    async fn abort(
        &self,
        _: &ExecutionHandle,
        _: AbortReason,
    ) -> std::result::Result<(), AppError> {
        Ok(())
    }
    async fn invoke(
        &self,
        req: AgentInvokeRequest,
    ) -> std::result::Result<AgentEventStream, AppError> {
        let (tx, events) = tokio::sync::mpsc::channel(2);
        let provider=self.0.then(||serde_json::from_value(json!({"origin":{"parser":"codex-exec-json","record":"turn.failed","parser_version":1,
            "text_source":"terminal"},"provider_code":"quota_exhausted","rule_id":"structured.v1.quota_exhausted","window":"weekly"})))
            .transpose().map_err(|_|AppError::new(ErrorCode::InvalidArgument,"evidence"))?;
        let _ = tx
            .send(Ok(RunnerEvent::Parsed {
                raw: RawLine {
                    stream: TranscriptStream::Stdout,
                    bytes: b"fixture".to_vec(),
                    received_at: 1,
                },
                events: vec![AgentEvent::Error {
                    code: "PROCESS_EXIT_NONZERO".into(),
                    message: "429 rate limit".into(),
                    provider,
                }],
            }))
            .await;
        let _ = tx
            .send(Ok(RunnerEvent::Exited(ExitInfo { code: Some(1) })))
            .await;
        Ok(AgentEventStream {
            events,
            handle: ExecutionHandle {
                span_id: req.span_id,
            },
            cleanup: None,
        })
    }
}

#[tokio::test]
async fn hint_changes_only_display_and_cannot_invent_or_erase_evidence() -> Result {
    for typed in [false, true] {
        let lab = Lab::new()?;
        let mut rig = engine::Rig::new(&lab, engine::Barrier::None)?;
        Arc::make_mut(&mut rig.config)
            .executables
            .get_mut("codex")
            .ok_or("exe")?
            .error_hints = vec![ErrorHint {
            matches: "429".into(),
            code: ErrorCode::ProcessExitNonZero,
            hint: "mapped".into(),
        }];
        rig.engine = Arc::new(OrchestratorEngine::new(
            lab.db.clone(),
            RunService::new(&lab.paths, |_| {}),
            RunnerSet::with_local(Arc::new(Failure(typed))).with_exec(fake_exec::fake()),
        ));
        let run = rig.start(&lab, true, false, false).await?;
        let view = rig
            .until(&run, |v| v.state == OrchestrationState::AwaitingDecision)
            .await?;
        assert_eq!(
            view.decisions[0].kind,
            if typed {
                DecisionKind::CapacityExhausted
            } else {
                DecisionKind::StepFailure
            }
        );
        let (message,class,window):(String,String,Option<String>)=lab.sql.query_row(
            "SELECT error_message,failure_class,json_extract(failure_evidence_json,'$.window') FROM execution_spans WHERE turn_id=?1",
            [&view.turn_id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
        assert_eq!(message, "mapped");
        assert_eq!(class, if typed { "quota_exhausted" } else { "unknown" });
        assert_eq!(window.as_deref(), typed.then_some("weekly"));
        if typed {
            rig.decide(engine::decision(&view, "switch_seat")?).await?;
            rig.until(&run, |v| v.decisions.len() == 2).await?;
            let (strikes, until): (i64, Option<i64>) =
                lab.sql
                    .query_row("SELECT strikes,until_ms FROM quota_cooldowns", [], |r| {
                        Ok((r.get(0)?, r.get(1)?))
                    })?;
            assert_eq!((strikes, until), (2, None));
        }
        rig.engine.stop().await;
    }
    Ok(())
}
