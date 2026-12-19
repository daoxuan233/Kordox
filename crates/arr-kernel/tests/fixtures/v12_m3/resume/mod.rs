#![allow(dead_code)]
use crate::{
    engine::{Barrier, Rig},
    fake_exec,
    support::{Lab, Result},
};
use arr_kernel::{
    ipc::dto::{NodeStatus, TranscriptStream},
    orchestrator::OrchestratorEngine,
    runner::contract::{
        AbortReason, AgentEvent, AgentEventStream, AgentInvokeRequest, ExecutionHandle, ExitInfo,
        RawLine, RunnerEvent, RunnerSet, Transport,
    },
    runs::{RunEvent, RunService},
    storage::repo::spans::SessionBinding,
};
use arr_kernel_api::AppError;
use async_trait::async_trait;
use serde_json::json;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use tokio::sync::{mpsc, Notify};

pub fn binding() -> SessionBinding {
    SessionBinding {
        driver_id: "demo".into(),
        device_id: "local".into(),
        quota_scope: "label:team".into(),
        state_dir: "fingerprint".into(),
    }
}

pub type Log = Arc<Mutex<Vec<(u64, AgentEvent)>>>;
pub struct Stream {
    pub seen: Log,
    pub reached: Arc<Notify>,
    pub cut: Option<usize>,
    first_output: Mutex<Option<u64>>,
    // Cleanup of a completed span must not release a later paused span.
    stopped: Mutex<HashMap<String, Arc<Notify>>>,
}

pub fn rig(lab: &Lab, cut: Option<usize>) -> Result<(Rig, Arc<Stream>)> {
    rig_with_first_output(lab, cut, None)
}

pub fn rig_with_first_output(
    lab: &Lab,
    cut: Option<usize>,
    first_output: Option<u64>,
) -> Result<(Rig, Arc<Stream>)> {
    let mut rig = Rig::new(lab, Barrier::None)?;
    let exe = Arc::make_mut(&mut rig.config)
        .executables
        .get_mut("codex")
        .ok_or("codex")?;
    exe.resume_args = Some(vec!["resume".into(), "{session_ref}".into()]);
    exe.state = Some(serde_json::from_value(
        json!({"envVar":["FIXTURE_DIR"],"login":"env_credential"}),
    )?);
    exe.env.set.insert(
        "FIXTURE_DIR".into(),
        lab.paths.data_dir.to_str().ok_or("path")?.into(),
    );
    let stream = Arc::new(Stream {
        seen: Default::default(),
        reached: Default::default(),
        cut,
        first_output: Mutex::new(first_output),
        stopped: Default::default(),
    });
    let sink = stream.clone();
    let runs = RunService::new(&lab.paths, move |event| {
        if let RunEvent::Agent(payload) = event {
            let reached = cut.map(|n| n as u64) == Some(payload.source_seq)
                && sink
                    .stopped
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .contains_key(&payload.span_id);
            sink.seen
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push((payload.source_seq, payload.event));
            if reached {
                sink.reached.notify_one();
            }
        }
    });
    let runners = RunnerSet::with_local(stream.clone()).with_exec(fake_exec::fake());
    rig.engine = Arc::new(OrchestratorEngine::new(lab.db.clone(), runs, runners));
    Ok((rig, stream))
}

#[async_trait]
impl Transport for Stream {
    fn id(&self) -> &str {
        "local"
    }
    async fn health_check(&self) -> std::result::Result<Vec<NodeStatus>, AppError> {
        Ok(vec![])
    }
    async fn abort(
        &self,
        handle: &ExecutionHandle,
        _: AbortReason,
    ) -> std::result::Result<(), AppError> {
        if let Some(stopped) = self
            .stopped
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&handle.span_id)
        {
            stopped.notify_one();
        }
        Ok(())
    }
    async fn invoke(
        &self,
        req: AgentInvokeRequest,
    ) -> std::result::Result<AgentEventStream, AppError> {
        let (tx, events) = mpsc::channel(8);
        let first_output = self
            .first_output
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        let cut = self.cut.filter(|_| first_output.is_none());
        let id = req.span_id;
        let stopped = cut.map(|_| {
            let stopped = Arc::new(Notify::new());
            self.stopped
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(id.clone(), stopped.clone());
            stopped
        });
        let session = id.clone();
        tokio::spawn(async move {
            let start = |session_ref| AgentEvent::SessionStarted { session_ref };
            let mut parsed = vec![
                start(None),
                start(Some(String::new())),
                start(Some(session)),
                start(Some("later".into())),
            ];
            for i in 0..cut.unwrap_or(1) {
                parsed.push(AgentEvent::Usage {
                    input: Some(0),
                    output: Some(first_output.unwrap_or(0)),
                    cached: Some(i as u64),
                });
            }
            parsed.push(AgentEvent::Result {
                final_text: Some("done".into()),
                is_error: false,
                duration_ms: None,
            });
            for event in parsed.into_iter().take(cut.unwrap_or(usize::MAX)) {
                let raw = RawLine {
                    stream: TranscriptStream::Stdout,
                    bytes: b"fixture\n".to_vec(),
                    received_at: 1,
                };
                if tx
                    .send(Ok(RunnerEvent::Parsed {
                        raw,
                        events: vec![event],
                    }))
                    .await
                    .is_err()
                {
                    return;
                }
            }
            if let Some(stopped) = stopped {
                stopped.notified().await;
            }
            let _ = tx
                .send(Ok(RunnerEvent::Exited(ExitInfo { code: Some(0) })))
                .await;
        });
        Ok(AgentEventStream {
            events,
            handle: ExecutionHandle { span_id: id },
            cleanup: None,
        })
    }
}
