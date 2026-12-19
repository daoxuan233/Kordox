#![forbid(unsafe_code)]

#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;

use std::{
    fs,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use arr_kernel::{
    aliases::{model::AliasConfig, validate::load_config},
    approval::guard::desktop_owner,
    clock::now_utc_ms,
    devices,
    error::{AppError, ErrorCode},
    ipc::dto::*,
    orchestrator::{workflow::*, OrchestratorEngine},
    paths::AppPaths,
    runner::contract::{
        AbortReason, AgentEvent, AgentEventStream, AgentInvokeRequest, ExecutionHandle, ExitInfo,
        RawLine, RunnerEvent, RunnerKind, RunnerSet, Transport,
    },
    runs::RunService,
    sandbox::LEGACY_ISO_REF_NAMESPACE,
    storage::Storage,
};
use arr_kernel_api::{ConfirmGate, ConfirmReason};
use async_trait::async_trait;
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use tokio::sync::mpsc;

type Result<T = ()> = std::result::Result<T, Box<dyn std::error::Error>>;
type Events = mpsc::UnboundedReceiver<OrchestrationRunView>;

#[path = "fixtures/legacy/runner_decode.rs"]
mod runner_decode;

fn history() -> Result<Value> {
    Ok(serde_json::from_str(include_str!(
        "fixtures/legacy/control-plane.json"
    ))?)
}

#[test]
fn project_and_job_ids_round_trip_with_canonical_keys() -> Result {
    let project = json!({"id": "p", "remoteProjectId": "project-1"});
    let patch: ProjectUpdateReq = serde_json::from_value(project.clone())?;
    assert_eq!(
        patch.remote_project_id,
        RemoteProjectPatch::Set("project-1".into())
    );
    assert_eq!(serde_json::to_value(patch)?, project);

    let job = json!({
        "projectId": "p", "refName": "refs/heads/example", "remoteJobId": "job-1",
    });
    let target: arr_cnp::types::RemoteDiscardTarget = serde_json::from_value(job.clone())?;
    assert_eq!(target.remote_job_id, "job-1");
    assert_eq!(serde_json::to_value(target)?, job);
    Ok(())
}

fn paths(dir: &std::path::Path) -> AppPaths {
    AppPaths {
        data_dir: dir.join("data"),
        db_path: dir.join("data/test.db"),
        log_dir: dir.join("log"),
        config_dir: dir.join("config"),
        aliases_path: dir.join("aliases.json"),
        temp_dir: dir.join("temp"),
        sandbox_work_dir: dir.join("data/sandbox-work"),
    }
}

fn migrated() -> Result<(tempfile::TempDir, Connection, Storage)> {
    let dir = tempfile::tempdir()?;
    let paths = paths(dir.path());
    fs::create_dir_all(&paths.data_dir)?;
    let sql = Connection::open(&paths.db_path)?;
    sql.pragma_update(None, "foreign_keys", false)?;
    for ddl in [
        include_str!("../migrations/0001_init.sql"),
        include_str!("../migrations/0002_m2_orchestration.sql"),
        include_str!("../migrations/0003_m4_worktrees.sql"),
        include_str!("../migrations/0004_v11_policy_cli_workflow.sql"),
        include_str!("../migrations/0005_open_transport_ids.sql"),
        include_str!("../migrations/0006_v12_cnp_devices.sql"),
    ] {
        sql.execute_batch(ddl)?;
    }
    sql.pragma_update(None, "foreign_keys", true)?;
    sql.execute_batch(include_str!("fixtures/legacy/v0006_seed.sql"))?;
    sql.pragma_update(None, "user_version", 6)?;
    let db = Storage::init(&paths)?;
    Ok((dir, sql, db))
}

#[tokio::test]
async fn archived_device_not_loaded_as_active() -> Result {
    let (_dir, _sql, db) = migrated()?;
    let archived = db.list_archived_devices().await?;
    assert_eq!(archived.len(), 2);
    assert_eq!(archived[0].id, "retired");
    assert_eq!(archived[0].executors.len(), 2);
    assert!(db.get_device("retired").await?.is_none());
    let mut active: Vec<_> = devices::list(&db)
        .await?
        .into_iter()
        .map(|d| d.id)
        .collect();
    active.sort();
    assert_eq!(active, ["lan", "local", "ssh"]);
    Ok(())
}

#[tokio::test]
async fn legacy_error_code_text_columns_render() -> Result {
    let (_dir, sql, db) = migrated()?;
    let old = history()?;
    let old_runner = old["runner"].as_str().ok_or("runner")?;
    let old_span_code = old["failure"]["code"].as_str().ok_or("span code")?;
    sql.execute(
        "INSERT INTO execution_spans (id,session_id,turn_id,role,provider,executable,model_alias,cli_model,
             effort,exec_node,runner,aliases_revision,state,queued_at,error_code,error_message)
         VALUES ('span','s','t','claude','vendor','tool','alias','model','high','retired',?1,'v1','failed',3,?2,'Keep me')",
        params![old_runner, old_span_code],
    )?;
    sql.execute(
        "UPDATE orchestration_runs SET error_code=?1, review_json=?2 WHERE id='run'",
        params![
            old["runCode"].as_str(),
            serde_json::to_string(&ReviewConfig::default())?
        ],
    )?;
    sql.execute(
        "UPDATE review_rounds SET points_json='[]' WHERE run_id='run'",
        [],
    )?;
    sql.execute("INSERT INTO cli_probes (id,executable,ok,live,error_code,probed_at) VALUES ('probe','tool',0,0,?1,4)",
        [old["probeCode"].as_str()])?;
    sql.execute(
        "INSERT INTO legacy_isolation_refs (project_id,ref_name,span_id,base_sha,origin,state,created_at,updated_at)
         VALUES ('p',?1,'span',?2,'recorded','held',3,3)",
        params![format!("{LEGACY_ISO_REF_NAMESPACE}span"), "0".repeat(40)],
    )?;

    let span = db.get_span("span").await?.ok_or("missing span")?.view;
    assert_eq!(span.error_code.as_deref(), Some("LEGACY"));
    assert_eq!(span.error_message.as_deref(), Some("Keep me"));
    assert_eq!(span.runner.as_str(), old_runner);
    assert_eq!(
        db.get_run_view("run").await?.error_code.as_deref(),
        Some("LEGACY")
    );
    let session = db.get_session("s").await?.ok_or("missing session")?;
    assert_eq!(session.summary.last_error_code.as_deref(), Some("LEGACY"));
    let probe = db
        .latest_cli_probe("tool", Some(false))
        .await?
        .ok_or("missing probe")?
        .probe;
    assert_eq!(probe.error_code, Some(ErrorCode::Legacy));
    let refs = db.list_project_refs("p").await?;
    assert_eq!(refs.len(), 1);
    assert_eq!(refs[0].state, IsoRefState::Held);
    assert_eq!(
        refs[0].span_runner.as_ref().map(RunnerKind::as_str),
        Some(old_runner)
    );
    let stored: String = sql.query_row(
        "SELECT error_code FROM execution_spans WHERE id='span'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(stored, old_span_code);
    sql.execute(
        "UPDATE execution_spans SET error_code='REMOTE_AUTH_FAILED' WHERE id='span'",
        [],
    )?;
    assert_eq!(
        db.list_spans("s").await?[0].view.error_code.as_deref(),
        Some("REMOTE_AUTH_FAILED")
    );
    Ok(())
}

#[tokio::test]
async fn legacy_choice_json_readonly_decodes() -> Result {
    let (_dir, sql, db) = migrated()?;
    let historic = history()?["choice"].clone();
    sql.execute(
        "UPDATE decisions SET choice_json=?1 WHERE id='manual'",
        [historic.to_string()],
    )?;
    sql.execute(
        "UPDATE orchestration_runs SET review_json=?1 WHERE id='run'",
        [serde_json::to_string(&ReviewConfig::default())?],
    )?;
    sql.execute(
        "UPDATE review_rounds SET points_json='[]' WHERE run_id='run'",
        [],
    )?;
    let view = db.get_run_view("run").await?;
    assert!(view
        .decisions
        .iter()
        .any(|d| d.id == "manual" && d.choice == Some(DecisionChoiceKind::Stop)));
    let stored: String = sql.query_row(
        "SELECT choice_json FROM decisions WHERE id='manual'",
        [],
        |r| r.get(0),
    )?;
    let decoded: OrchDecideOptions = serde_json::from_str(&stored)?;
    assert_eq!(decoded.effort_max, Some(false));
    assert!(decoded.confirm.is_none());
    assert_eq!(serde_json::from_str::<Value>(&stored)?, historic);
    Ok(())
}

fn bundled() -> [&'static [u8]; 2] {
    [
        include_bytes!("../../../config/model-aliases.json"),
        include_bytes!("../../../config/model-aliases.e2e.json"),
    ]
}

fn load(bytes: &[u8]) -> Result<AliasConfig> {
    load_config(bytes)
        .map(|(config, _)| config)
        .map_err(|issues| json!(issues).to_string().into())
}

#[test]
fn default_topology_local_only() -> Result {
    let historical = history()?;
    let policy_pointer = historical["policyPointer"]
        .as_str()
        .ok_or("missing historical policy pointer")?;
    for (idx, bytes) in bundled().into_iter().enumerate() {
        let config = load(bytes)?;
        assert!(config.runners.keys().eq(["local"]));
        assert!(config.nodes.keys().eq(["local"]));
        if idx == 0 {
            assert_eq!(config.roles["claude"].default.node, "local");
        } else {
            assert!(config.roles["claude"].default.node.is_empty());
        }
        assert!(serde_json::from_slice::<Value>(bytes)?
            .pointer(policy_pointer)
            .is_none());
    }
    Ok(())
}

#[test]
fn verified_via_normalized() -> Result {
    for bytes in bundled() {
        let config = load(bytes)?;
        for proof in config
            .aliases
            .values()
            .flat_map(|alias| alias.efforts.values())
        {
            if let Some(via) = &proof.verified_via {
                let node = via.strip_prefix("node:").ok_or("missing node: prefix")?;
                assert!(config.nodes.contains_key(node));
            }
        }
    }
    Ok(())
}

struct Replay {
    id: String,
    calls: AtomicUsize,
    hold: bool,
    failure: FixtureFailure,
    held: Mutex<Option<mpsc::Sender<std::result::Result<RunnerEvent, AppError>>>>,
    aborts: Mutex<Vec<AbortReason>>,
}

#[derive(Clone, Copy)]
enum FixtureFailure {
    LostResult,
    LegacyPeer,
    LegacyAgentEvent,
    LocalConfirmation,
}

impl Replay {
    fn new(id: String, hold: bool, failure: FixtureFailure) -> Self {
        Self {
            id,
            calls: AtomicUsize::new(0),
            hold,
            failure,
            held: Mutex::new(None),
            aborts: Mutex::new(vec![]),
        }
    }
}

#[async_trait]
impl Transport for Replay {
    fn id(&self) -> &str {
        &self.id
    }

    async fn health_check(&self) -> std::result::Result<Vec<NodeStatus>, AppError> {
        Ok(vec![NodeStatus {
            id: "remote-a".into(),
            display: "Remote A".into(),
            runner: RunnerKind::from(self.id.as_str()),
            enabled: true,
            online: Some(true),
            agents: vec!["claude".into(), "agy".into()],
            providers: vec!["anthropic".into(), "google".into()],
            running_spans: 0,
            max_concurrent: None,
            last_probe_at: None,
            detail: None,
        }])
    }

    async fn invoke(
        &self,
        req: AgentInvokeRequest,
    ) -> std::result::Result<AgentEventStream, AppError> {
        let call = self.calls.fetch_add(1, Ordering::SeqCst);
        let (tx, events) = mpsc::channel(3);
        let failure = || AppError::new(ErrorCode::InvalidArgument, "Test transport disconnected");
        let legacy_approval_code = || {
            let checkpoint: Value = serde_json::from_str(include_str!(
                "fixtures/legacy/progress_v1_remote_codes.json"
            ))
            .map_err(|_| failure())?;
            checkpoint["failures"]["3"]["code"]
                .as_str()
                .map(str::to_owned)
                .ok_or_else(failure)
        };
        match self.failure {
            FixtureFailure::LegacyPeer | FixtureFailure::LocalConfirmation => {
                let legacy = matches!(self.failure, FixtureFailure::LegacyPeer);
                let error = if legacy {
                    json!({"code": legacy_approval_code()?, "message": "Approve remotely", "retryable": false})
                } else {
                    json!({"code": "CONFIRMATION_REQUIRED", "message": "Confirm placement", "retryable": false,
                           "detail": {"reason": "placement", "digest": "test-placement-digest"}})
                };
                let event: arr_cnp::node::RunEvent = serde_json::from_value(json!({
                    "spanId": req.span_id, "events": [], "error": error,
                }))
                .map_err(|_| failure())?;
                tx.send(Err(event.error.ok_or_else(failure)?))
                    .await
                    .map_err(|_| failure())?;
                return Ok(AgentEventStream {
                    cleanup: None,
                    handle: ExecutionHandle {
                        span_id: req.span_id,
                    },
                    events,
                });
            }
            FixtureFailure::LegacyAgentEvent => {
                tx.send(Ok(RunnerEvent::Parsed {
                    raw: RawLine {
                        stream: TranscriptStream::Stdout,
                        bytes: b"approval required\n".to_vec(),
                        received_at: now_utc_ms(),
                    },
                    events: vec![AgentEvent::Error {
                        provider: None,
                        code: legacy_approval_code()?,
                        message: "Approve remotely".into(),
                    }],
                }))
                .await
                .map_err(|_| failure())?;
                tx.send(Ok(RunnerEvent::Exited(ExitInfo { code: Some(1) })))
                    .await
                    .map_err(|_| failure())?;
                return Ok(AgentEventStream {
                    cleanup: None,
                    handle: ExecutionHandle {
                        span_id: req.span_id,
                    },
                    events,
                });
            }
            FixtureFailure::LostResult => {}
        }
        let terminal = if call == 0 {
            AgentEvent::Error {
                provider: None,
                code: "REMOTE_RESULT_UNKNOWN".into(),
                message: "Outcome unavailable".into(),
            }
        } else {
            AgentEvent::Result {
                final_text: Some("Verified output".into()),
                is_error: false,
                duration_ms: None,
            }
        };
        let mut parsed = vec![AgentEvent::RemoteJob {
            task_id: format!("task:{call}"),
            state: Some("running".into()),
        }];
        if !self.hold {
            parsed.push(terminal);
        }
        tx.send(Ok(RunnerEvent::Parsed {
            events: parsed,
            raw: RawLine {
                stream: TranscriptStream::Stdout,
                bytes: b"remote event\n".to_vec(),
                received_at: now_utc_ms(),
            },
        }))
        .await
        .map_err(|_| failure())?;
        if self.hold {
            *self.held.lock().map_err(|_| failure())? = Some(tx);
        } else {
            tx.send(Ok(RunnerEvent::Exited(ExitInfo {
                code: Some(if call == 0 { 1 } else { 0 }),
            })))
            .await
            .map_err(|_| failure())?;
        }
        Ok(AgentEventStream {
            cleanup: None,
            handle: ExecutionHandle {
                span_id: req.span_id,
            },
            events,
        })
    }

    async fn abort(
        &self,
        _: &ExecutionHandle,
        reason: AbortReason,
    ) -> std::result::Result<(), AppError> {
        let failure = || AppError::new(ErrorCode::InvalidArgument, "Test transport poisoned");
        self.aborts.lock().map_err(|_| failure())?.push(reason);
        self.held.lock().map_err(|_| failure())?.take();
        Ok(())
    }
}

struct Lab {
    db: Storage,
    paths: AppPaths,
    replay: Arc<Replay>,
    config: Arc<AliasConfig>,
    engine: OrchestratorEngine,
    events: Events,
    run: String,
    session: String,
    _dir: tempfile::TempDir,
}

impl Lab {
    fn engine(
        db: &Storage,
        paths: &AppPaths,
        replay: Arc<Replay>,
    ) -> Result<(OrchestratorEngine, Events)> {
        let (tx, rx) = mpsc::unbounded_channel();
        let mut runners = RunnerSet::default().with_exec(fake_exec::fake());
        runners.register(replay)?;
        let engine = OrchestratorEngine::new(db.clone(), RunService::new(paths, |_| {}), runners)
            .with_emitter(move |e| {
                let _ = tx.send(e.data);
            });
        Ok((engine, rx))
    }

    async fn start(hold: bool) -> Result<Self> {
        Self::start_with(hold, false, FixtureFailure::LostResult).await
    }

    async fn start_with(hold: bool, builtin: bool, failure: FixtureFailure) -> Result<Self> {
        let dir = tempfile::tempdir()?;
        let root = dunce::canonicalize(dir.path())?;
        let paths = paths(&root);
        let db = Storage::init(&paths)?;
        let repo = root.join("project");
        fs::create_dir(&repo)?;
        let project = db
            .create_project(
                "Remote workflow".into(),
                repo.to_string_lossy().into_owned(),
            )
            .await?;
        let session = db
            .create_session(&project.id, "Remote workflow".into())
            .await?
            .id;
        let mut raw: Value = serde_json::from_slice(bundled()[1])?;
        raw["runners"]["test-remote"] = json!({"display":"Test transport", "enabled":true});
        raw["nodes"]["remote-a"] = json!({"display":"Remote A", "runner":"test-remote", "enabled":true, "providers":["anthropic", "google"], "agents":["claude", "agy"]});
        for role in ["claude", "gemini"] {
            raw["roles"][role]["nodes"] = json!(["remote-a"]);
            raw["roles"][role]["default"]["node"] = json!("remote-a");
        }
        if builtin {
            // Built-in startup also validates the local controller and codex
            // routes, although neither is invoked before the decision.
            let fixture = std::env::current_exe()?;
            for executable in ["agy", "codex"] {
                raw["executables"][executable]["command"] = json!(fixture);
            }
        }
        let config = Arc::new(load(&serde_json::to_vec(&raw)?)?);
        // Even a plan-only replay needs sandbox evidence for its exact remote seat.
        let mut caps = ExeCaps::default();
        caps.sandbox.declared = Some(arr_types::SandboxCap::Native {
            name: "replay".into(),
            flags: vec![],
        });
        caps.sandbox.verified = Some(arr_types::VerifiedBy {
            via: "probe:remote:remote-a".into(),
            at: 1,
            probe_version: ExeCaps::PROBE_VERSION,
        });
        Connection::open(&paths.db_path)?.execute(
            "INSERT INTO exe_caps(executable_id,device_id,caps_json,probe_version,verified_via,verified_at)
             VALUES ('claude','remote-a',?1,?2,'probe:remote:remote-a',1)",
            params![serde_json::to_string(&caps)?, ExeCaps::PROBE_VERSION],
        )?;
        db.record_cli_probe(arr_kernel::storage::repo::cli_probes::CliProbe {
            executable: "test-remote".into(),
            resolved_path: None,
            program_kind: None,
            version: None,
            ok: true,
            live: false,
            error_code: None,
            detail: Some(json!({"nodes":[{"id":"remote-a","online":true}]})),
            probed_at: now_utc_ms(),
        })
        .await?;

        let mut template = builtin_layout_design_template();
        template.id = "remote-workflow".into();
        template.builtin = false;
        template.dispatcher.enabled = false;
        template
            .nodes
            .retain(|node| matches!(node.kind, WorkflowNodeKind::Summarize) || node.id == "lead");
        for node in &mut template.nodes {
            node.role_slot = Some("lead".into());
            node.binding = Some(NodeBinding {
                driver_id: Some("claude".into()),
                device_id: Some("remote-a".into()),
                ..Default::default()
            });
        }
        template.edges = vec![WorkflowEdge {
            id: "route".into(),
            from: "lead".into(),
            to: "summarize".into(),
            condition: None,
            label: None,
        }];
        template.gates.clear();
        db.save_workflow_template(template.clone()).await?;
        let replay = Arc::new(Replay::new("test-remote".into(), hold, failure));
        let (engine, events) = Self::engine(&db, &paths, replay.clone())?;
        let run = engine
            .start(
                config.clone(),
                OrchStartReq {
                    budget: None,
                    confirm: None,
                    session_id: session.clone(),
                    workflow_id: (!builtin).then_some(template.id),
                    prompt: "Review this work".into(),
                    refs: vec![],
                    review: None,
                    mode: RouteMode::Auto,
                    pins: Default::default(),
                    execution: ExecutionMode::PlanOnly,
                    write_isolation: None,
                    isolation: None,
                },
            )
            .await?
            .run_id;
        Ok(Self {
            db,
            paths,
            replay,
            config,
            engine,
            events,
            run,
            session,
            _dir: dir,
        })
    }

    async fn until(&mut self, state: OrchestrationState) -> Result<OrchestrationRunView> {
        tokio::time::timeout(Duration::from_secs(15), async {
            while let Some(view) = self.events.recv().await {
                if view.state == state {
                    return Ok(view);
                }
            }
            Err("Workflow stopped".into())
        })
        .await?
    }

    async fn retry(&mut self) -> Result<(OrchestrationRunView, OrchDecideReq)> {
        let view = self.until(OrchestrationState::AwaitingDecision).await?;
        let pending = view
            .decisions
            .iter()
            .find(|d| d.state == DecisionState::Pending)
            .ok_or("missing decision")?;
        assert_eq!(pending.kind, DecisionKind::StepFailure);
        let req = OrchDecideReq {
            request_id: arr_kernel::ids::new_id(),
            confirm: None,
            run_id: view.id.clone(),
            decision_id: pending.id.clone(),
            rev: pending.rev,
            choice: DecisionChoiceKind::RetryStep,
            options: None,
            note: None,
        };
        Ok((view, req))
    }

    async fn challenge(&self, req: OrchDecideReq) -> Result<ConfirmGate> {
        let error = self
            .engine
            .decide_as(desktop_owner(), None, req)
            .await
            .err()
            .ok_or("expected a challenge")?;
        assert_eq!(error.code, ErrorCode::ConfirmationRequired);
        let detail = error.detail.ok_or("missing challenge detail")?;
        assert_eq!(detail["tier"], "t2");
        assert!(detail["summary"].as_str().is_some_and(|s| !s.is_empty()));
        let gate: ConfirmGate = serde_json::from_value(detail)?;
        assert_eq!(gate.reason, ConfirmReason::RemoteRedispatch);
        assert_eq!(gate.digest.len(), 64);
        assert_eq!(hex::decode(&gate.digest)?.len(), 32);
        Ok(gate)
    }
}

async fn assert_external_approval_only(builtin: bool, failure: FixtureFailure) -> Result {
    let mut lab = Lab::start_with(false, builtin, failure).await?;
    let (view, req) = lab.retry().await?;
    let decision = view
        .decisions
        .iter()
        .find(|d| d.id == req.decision_id)
        .ok_or("missing decision")?;
    let retry = decision
        .options
        .iter()
        .find(|o| o.choice == DecisionChoiceKind::RetryStep)
        .ok_or("missing retry")?;
    assert!(retry.disabled_reason.is_none());
    if builtin {
        assert!(!retry.requires_confirm);
        assert!(
            decision.context.contains("远端管理端"),
            "{}",
            decision.context
        );
    }
    let sql = Connection::open(&lab.paths.db_path)?;
    let span = decision
        .anchor_span_id
        .as_deref()
        .ok_or("missing failed span")?;
    let (code, external): (String, bool) = sql.query_row(
        "SELECT error_code, external_approval_only FROM execution_spans WHERE id=?1",
        [span],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    assert_eq!(code, "CONFIRMATION_REQUIRED");
    assert!(external);
    assert!(sql.query_row(
        "SELECT external_approval_only FROM orchestration_runs WHERE id=?1",
        [&lab.run],
        |row| row.get::<_, bool>(0),
    )?);
    for choice in [DecisionChoiceKind::RetryStep, DecisionChoiceKind::Resume] {
        let error = lab
            .engine
            .decide_as(
                desktop_owner(),
                None,
                OrchDecideReq {
                    choice,
                    request_id: arr_kernel::ids::new_id(),
                    ..req.clone()
                },
            )
            .await
            .err()
            .ok_or("external approval bypassed")?;
        assert_eq!(error.code, ErrorCode::GuardForbidden);
        assert_eq!(
            error.detail.ok_or("missing guard detail")?["reason"],
            "ExternalApprovalOnlyForbidden"
        );
    }
    lab.engine.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn legacy_peer_confirmation_blocks_dag_redispatch() -> Result {
    assert_external_approval_only(false, FixtureFailure::LegacyPeer).await
}

#[tokio::test]
async fn legacy_agent_confirmation_blocks_builtin_actor_redispatch() -> Result {
    assert_external_approval_only(true, FixtureFailure::LegacyAgentEvent).await
}

#[tokio::test]
async fn builtin_local_confirmation_does_not_show_remote_guidance() -> Result {
    let mut lab = Lab::start_with(false, true, FixtureFailure::LocalConfirmation).await?;
    let (view, req) = lab.retry().await?;
    let decision = view
        .decisions
        .iter()
        .find(|d| d.id == req.decision_id)
        .ok_or("missing decision")?;
    assert!(
        decision.context.contains("Confirm placement"),
        "{}",
        decision.context
    );
    assert!(!decision.context.contains("远端管理端"));
    let sql = Connection::open(&lab.paths.db_path)?;
    assert!(!sql.query_row(
        "SELECT external_approval_only FROM orchestration_runs WHERE id=?1",
        [&lab.run],
        |row| row.get::<_, bool>(0),
    )?);
    lab.engine.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn remote_retry_without_confirm_returns_confirmation_required_with_digest() -> Result {
    let mut lab = Lab::start(false).await?;
    let (paused, mut req) = lab.retry().await?;
    let first = lab.db.list_spans(&lab.session).await?;
    assert_eq!(first.len(), 1);
    assert_eq!(first[0].view.remote_job_id.as_deref(), Some("task:0"));
    assert_eq!(
        first[0].view.error_code.as_deref(),
        Some("REMOTE_RESULT_UNKNOWN")
    );
    let gate = lab.challenge(req.clone()).await?;
    assert_eq!(gate, lab.challenge(req.clone()).await?);
    assert_eq!(lab.db.get_run_view(&lab.run).await?.rev, paused.rev);
    assert_eq!(lab.replay.calls.load(Ordering::SeqCst), 1);
    req.options = Some(OrchDecideOptions {
        new_max_tokens: None,
        effort_max: None,
        confirm: Some(gate),
        entry_id: None,
    });
    lab.engine.decide_as(desktop_owner(), None, req).await?;
    let completed = lab.until(OrchestrationState::Completed).await?;
    assert_eq!(completed.steps.len(), 3);
    assert_eq!(lab.replay.calls.load(Ordering::SeqCst), 3);
    assert_eq!(
        lab.db
            .get_span(&first[0].view.id)
            .await?
            .ok_or("lost history")?
            .view
            .remote_job_id
            .as_deref(),
        Some("task:0")
    );
    lab.engine.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn confirm_digest_mismatch_rejected() -> Result {
    let mut lab = Lab::start(false).await?;
    let (paused, req) = lab.retry().await?;
    let gate = lab.challenge(req.clone()).await?;
    for (confirm, note) in [
        (
            ConfirmGate {
                reason: ConfirmReason::AcceptBlockingReview,
                ..gate.clone()
            },
            None,
        ),
        (
            ConfirmGate {
                digest: "0".repeat(64),
                ..gate.clone()
            },
            None,
        ),
        (gate, Some("Changed after issuance".into())),
    ] {
        let mut altered = req.clone();
        altered.options = Some(OrchDecideOptions {
            new_max_tokens: None,
            effort_max: None,
            confirm: Some(confirm),
            entry_id: None,
        });
        altered.note = note;
        let error = lab
            .engine
            .decide_as(desktop_owner(), None, altered)
            .await
            .err()
            .ok_or("mismatch was accepted")?;
        assert_eq!(error.code, ErrorCode::ConfirmDigestMismatch);
    }
    assert_eq!(lab.db.get_run_view(&lab.run).await?.rev, paused.rev);
    assert_eq!(lab.replay.calls.load(Ordering::SeqCst), 1);
    lab.engine.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn legacy_errorcode_in_checkpoint_recovers() -> Result {
    let mut lab = Lab::start(false).await?;
    let (_, mut req) = lab.retry().await?;
    lab.engine.stop().await;
    let sql = Connection::open(&lab.paths.db_path)?;
    assert_eq!(
        sql.execute(
            "UPDATE orchestration_runs SET pins_json=json_set(pins_json,
        '$.workflowProgress.failures.0',json(?2)) WHERE id=?1",
            params![lab.run, history()?["failure"].to_string()]
        )?,
        1
    );
    let (engine, _) = Lab::engine(&lab.db, &lab.paths, lab.replay.clone())?;
    req.choice = DecisionChoiceKind::Stop;
    let cancelled = engine
        .decide_as(desktop_owner(), Some(lab.config.clone()), req)
        .await?;
    assert_eq!(cancelled.state, OrchestrationState::Cancelled);
    let code: String = sql.query_row(
        "SELECT json_extract(pins_json,'$.workflowProgress.failures.0.code')
        FROM orchestration_runs WHERE id=?1",
        [&lab.run],
        |row| row.get(0),
    )?;
    assert_eq!(code, "LEGACY");
    engine.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn cancel_remote_workflow_preserves_readback_and_does_not_redispatch() -> Result {
    let lab = Lab::start(true).await?;
    let id = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let Some(span) = lab
                .db
                .list_spans(&lab.session)
                .await?
                .into_iter()
                .find(|span| span.view.remote_job_id.is_some())
            {
                break Ok::<_, AppError>(span.view.id);
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await??;
    lab.engine
        .cancel(OrchCancelReq {
            run_id: lab.run.clone(),
            reason: None,
        })
        .await?;
    let span = lab
        .db
        .get_span(&id)
        .await?
        .ok_or("missing cancelled span")?
        .view;
    assert_eq!(span.remote_job_id.as_deref(), Some("task:0"));
    assert_eq!(span.state, SpanState::Interrupted);
    assert_eq!(
        lab.db.get_run_view(&lab.run).await?.state,
        OrchestrationState::Cancelled
    );
    assert_eq!(lab.replay.calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        *lab.replay.aborts.lock().map_err(|_| "poisoned")?,
        [AbortReason::UserCancel]
    );
    lab.engine.shutdown().await;
    Ok(())
}
