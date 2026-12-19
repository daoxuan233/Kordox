//! Offline model transport. Admission, placement, span lifecycle and Git
//! operations still use the desktop services; no user CLI is ever launched.
use std::sync::Arc;

use anyhow::Result;
use arr_kernel::{
    companion::router::MethodServices,
    ipc::dto::{NodeStatus, TranscriptStream},
    kernel::KernelBuilder,
    orchestrator::OrchestratorEngine,
    paths::AppPaths,
    projects::write_lock::ProjectWriteLock,
    runner::{contract::*, ExecServices},
    runs::RunService,
    sandbox::worktree::WorktreeManager,
    storage::Storage,
};
use arr_kernel_api::AppError;
use arr_types::{ExeCaps, SandboxCap, VerifiedBy};
use serde_json::{json, Value};

pub(super) fn methods(paths: &AppPaths, db: &Storage) -> Result<MethodServices> {
    let kernel = KernelBuilder::new(db.clone())
        .with_module(Arc::new(arr_drivers::DriversModule))
        .with_module(Arc::new(arr_mod_isolation::IsolationModule))
        .build()?;
    let exec = ExecServices::from_capabilities(kernel.capabilities());
    let runs = RunService::new(paths, |_| {}).with_kernel(&kernel);
    let runners = RunnerSet::with_local(Arc::new(Replay)).with_exec(exec.clone());
    let locks = ProjectWriteLock::default();
    let engine = Arc::new(
        OrchestratorEngine::new(db.clone(), runs.clone(), runners.clone())
            .with_write_locks(locks.clone()),
    );
    // Match the offline engine fixture: all seats must resolve locally, even
    // when fake-cli is not installed and the default Claude node is remote.
    let mut config: Value =
        serde_json::from_str(include_str!("../../../config/model-aliases.e2e.json"))?;
    config["executables"]["codex"]["command"] = json!(std::env::current_exe()?);
    config["routing"]["tiers"] = json!({});
    for role in ["controller", "claude", "gemini"] {
        config["roles"][role] = config["roles"]["codex"].clone();
    }
    // Evidence is confined to this disposable database and the replay seat.
    let mut caps = ExeCaps::default();
    caps.headless_edit.declared = Some(true);
    caps.headless_edit.verified = Some(VerifiedBy {
        via: "probe:local".into(),
        at: 1,
        probe_version: ExeCaps::PROBE_VERSION,
    });
    caps.sandbox.declared = Some(SandboxCap::Native {
        name: "workspace-write".into(),
        flags: vec!["--sandbox".into(), "workspace-write".into()],
    });
    caps.sandbox.verified = caps.headless_edit.verified.clone();
    rusqlite::Connection::open(&paths.db_path)?.execute(
        "INSERT OR IGNORE INTO exe_caps(executable_id,device_id,caps_json,probe_version,verified_via,verified_at)
         VALUES ('codex','local',?1,?2,'probe:local',1)",
        rusqlite::params![serde_json::to_string(&caps)?, ExeCaps::PROBE_VERSION],
    )?;
    Ok(MethodServices {
        engine,
        config: Arc::new(serde_json::from_value(config)?),
        worktrees: WorktreeManager::new(&paths.data_dir)
            .with_exec(exec)
            .with_baselines(runs.shared_baselines()),
        runs,
        runners,
        locks,
    })
}

struct Replay;

#[async_trait::async_trait]
impl Transport for Replay {
    fn id(&self) -> &str {
        "local"
    }
    async fn health_check(&self) -> Result<Vec<NodeStatus>, AppError> {
        Ok(vec![])
    }
    async fn abort(&self, _: &ExecutionHandle, _: AbortReason) -> Result<(), AppError> {
        Ok(())
    }
    async fn invoke(&self, req: AgentInvokeRequest) -> Result<AgentEventStream, AppError> {
        let (tx, events) = tokio::sync::mpsc::channel(2);
        let plan = json!({"summary":"Fixture","approach":[],"risks":[],"openQuestions":[],
            "taskCards":[{"key":"TC-01","title":"Demo","goal":"Demo","writeScope":["demo.txt"],
            "acceptance":["Done"],"dependsOn":[]}]});
        let reply = RunnerEvent::Parsed {
            raw: RawLine {
                stream: TranscriptStream::Stdout,
                bytes: b"fixture\n".to_vec(),
                received_at: arr_kernel::clock::now_utc_ms(),
            },
            events: vec![AgentEvent::Result {
                final_text: Some(format!("```json arrangement-plan/v1\n{plan}\n```")),
                is_error: false,
                duration_ms: None,
            }],
        };
        for event in [reply, RunnerEvent::Exited(ExitInfo { code: Some(0) })] {
            let _ = tx.try_send(Ok(event));
        }
        Ok(AgentEventStream {
            cleanup: None,
            handle: ExecutionHandle {
                span_id: req.span_id,
            },
            events,
        })
    }
}
