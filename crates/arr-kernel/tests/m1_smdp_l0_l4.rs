#![forbid(unsafe_code)]
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;

use arr_kernel::{
    aliases::model::AliasConfig,
    ipc::dto::*,
    kernel::HookRegistry,
    orchestrator::{workflow::*, OrchestratorEngine},
    paths::AppPaths,
    runner::{local_with_exec, ExecServices},
    runs::RunService,
    storage::Storage,
};
use arr_kernel_api::{exec::*, AppError, ErrorCode, Hook, HookCtx, HookOutcome, HookPoint};
use arr_types::execution::{ExitInfo, RawLine};
use async_trait::async_trait;
use serde_json::{json, Value};
use std::{
    env, fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::mpsc;
type Result<T = ()> = std::result::Result<T, Box<dyn std::error::Error>>;

fn template(limit: u32) -> WorkflowTemplateSpec {
    let mut spec = builtin_layout_design_template();
    spec.id = "kernel-only".into();
    spec.builtin = false;
    spec.nodes
        .retain(|n| matches!(n.id.as_str(), "executor" | "r3" | "summarize"));
    for node in &mut spec.nodes {
        node.role_slot = Some("codex".into());
        node.binding = Some(NodeBinding {
            driver_id: Some("codex".into()),
            ..Default::default()
        });
    }
    spec.edges.retain(|e| {
        spec.nodes.iter().any(|n| n.id == e.from) && spec.nodes.iter().any(|n| n.id == e.to)
    });
    spec.gates.retain(|g| g.id == "r3");
    spec.gates[0].max_rounds = limit;
    spec
}

struct Finished {
    lines: Option<mpsc::Receiver<std::result::Result<RawLine, AppError>>>,
    code: Option<i32>,
}
impl Finished {
    fn output(bytes: Vec<u8>, code: Option<i32>) -> Box<dyn ProcessHandle> {
        let (tx, rx) = mpsc::channel(1);
        if !bytes.is_empty() {
            tx.try_send(Ok(RawLine {
                stream: TranscriptStream::Stdout,
                bytes,
                received_at: 0,
            }))
            .unwrap_or_else(|_| unreachable!());
        }
        Box::new(Self {
            lines: Some(rx),
            code,
        })
    }
}
struct Noop;
impl ProcessControl for Noop {
    fn cancel(&self) {}
}
#[async_trait]
impl ProcessHandle for Finished {
    fn lines(&mut self) -> Option<mpsc::Receiver<std::result::Result<RawLine, AppError>>> {
        self.lines.take()
    }
    fn cancel_handle(&self) -> Arc<dyn ProcessControl> {
        Arc::new(Noop)
    }
    async fn wait(&mut self) -> std::result::Result<ExitInfo, AppError> {
        Ok(ExitInfo { code: self.code })
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Case {
    Absent,
    Fallback,
    Promoted,
    NoProfile,
    Builtin(ReviewGate),
}

struct Driver {
    prompts: Mutex<Vec<String>>,
    case: Case,
}
#[async_trait]
impl ProcessLauncher for Driver {
    fn resolve_program(&self, p: &Path) -> std::result::Result<(PathBuf, ProgramKind), AppError> {
        Ok((p.into(), ProgramKind::Other))
    }
    async fn spawn(
        &self,
        spec: SpawnSpec,
    ) -> std::result::Result<Box<dyn ProcessHandle>, AppError> {
        for arg in &spec.args {
            let arg = arg.to_string_lossy();
            assert!(!arg.starts_with("--resume"));
            assert!(!matches!(
                arg.as_ref(),
                "resume" | "--continue" | "-r" | "old-session"
            ));
        }
        let text = match spec.stdin {
            StdinPlan::WriteAndClose(StdinInput::Bytes(bytes)) => {
                String::from_utf8_lossy(&bytes).into_owned()
            }
            StdinPlan::WriteAndClose(StdinInput::File(path)) => {
                fs::read_to_string(path).unwrap_or_default()
            }
            _ => String::new(),
        };
        let mut prompts = self
            .prompts
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let body = if text.contains("[prereg]") {
            json!({"hypotheses":["race","loss","timeout"]}).to_string()
        } else if text.contains("[review]")
            && matches!(self.case, Case::Builtin(_) | Case::NoProfile)
        {
            let mut review = json!({"verdict":"blocking","points":[{
                "severity":"blocking","text":"unchecked","kind":"code","file":"source.txt",
                "lines":[1],"evidence_ref":"seed","ref":"TC-01"
            }]});
            if self.case == Case::Builtin(ReviewGate::R2) {
                review["cards"] = json!([{"key":"TC-01","verdict":"pass","note":"ok"}]);
            }
            if self.case == Case::NoProfile {
                review["points"][0]["repro"] = json!("cargo test; injected");
            }
            format!("\x60\x60\x60json arrangement-review/v1\n{review}\n\x60\x60\x60")
        } else if text.contains("arrangement-plan/v1") {
            let plan = json!({"summary":"plan","approach":[],"risks":[],"openQuestions":[],
                "taskCards":[{"key":"TC-01","title":"edit","goal":"edit","writeScope":["source.txt"],
                    "acceptance":["done"],"dependsOn":[]}]});
            format!("\x60\x60\x60json arrangement-plan/v1\n{plan}\n\x60\x60\x60")
        } else if self.case == Case::Absent && prompts.len() == 1 {
            format!(
                "\x60\x60\x60json arrangement-review/v1\n{}\n\x60\x60\x60",
                json!({"verdict":"pass","points":[]})
            )
        } else if text.contains("[review]") {
            format!(
                "\x60\x60\x60json arrangement-review/v1\n{}\n\x60\x60\x60",
                json!({
                "verdict":"blocking","points":[
                    {"severity":"blocking","text":"unproven"},
                    {"severity":"blocking","text":"injection","kind":"command","evidence_ref":"x","repro":"cargo test; injected"}
                ]})
            )
        } else {
            "ok".into()
        };
        prompts.push(text);
        Ok(Finished::output(body.into_bytes(), Some(0)))
    }
    fn open_pipes(&self, _: PipeSpec) -> std::result::Result<ProcessPipes, AppError> {
        Err(AppError::new(
            ErrorCode::ProcessSpawnFailed,
            "unexpected pipe",
        ))
    }
}

// This L2 test injects an intentionally untrustworthy amendment instead of
// linking an L3 dependency. The module's real proposals are tested in its crate.
struct Probe;
#[async_trait]
impl Hook for Probe {
    fn id(&self) -> &'static str {
        "smdp"
    }
    async fn call(&self, ctx: &mut HookCtx<'_>) -> std::result::Result<HookOutcome, AppError> {
        Ok(HookOutcome::Amend(match ctx {
            HookCtx::ScoreSeats {
                candidates, config, ..
            } => {
                assert!(!candidates.is_empty());
                assert_eq!(config.mode, SmdpMode::Auto);
                json!({"familyCount":1,"sameFamily":true,"layers":["L0","L1","L2","L3","L4"]})
            }
            HookCtx::BeforeReviewPrompt {
                prompt,
                prereg,
                layers,
                ..
            } => {
                assert!(!layers.contains(&SmdpLayer::L3));
                if *prereg {
                    assert!(!prompt.contains("Sandbox diff"));
                }
                let phase = if *prereg { "[prereg]" } else { "[review]" };
                json!({"task":format!("{phase} {}", prompt.replace("identity-test","[hidden]"))})
            }
            HookCtx::OnReviewVerdict { .. } => {
                json!({"weight":1,"verdict":"blocking","reproPassed":false})
            }
            _ => unreachable!(),
        }))
    }
}

#[tokio::test]
async fn two_fresh_phases_only_one_review_and_no_model_command() -> Result {
    run_review(Case::Fallback).await
}

#[tokio::test]
async fn critic_uses_the_next_supported_effort() -> Result {
    run_review(Case::Promoted).await
}

#[tokio::test]
async fn absent_module_preserves_one_review_and_null_score() -> Result {
    run_review(Case::Absent).await
}

#[tokio::test]
async fn builtin_auto_keeps_code_blocking_at_every_gate() -> Result {
    for gate in [ReviewGate::R1, ReviewGate::R2, ReviewGate::R3] {
        run_review(Case::Builtin(gate)).await?;
    }
    Ok(())
}

#[tokio::test]
async fn dag_without_trusted_profile_warns_and_keeps_l2_blocking() -> Result {
    run_review(Case::NoProfile).await
}

async fn run_review(case: Case) -> Result {
    let smdp = case != Case::Absent;
    let xhigh = case == Case::Promoted;
    let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target");
    fs::create_dir_all(&scratch)?;
    let dir = tempfile::tempdir_in(scratch)?;
    let root = dunce::canonicalize(dir.path())?;
    let paths = AppPaths {
        data_dir: root.join("data"),
        db_path: root.join("data/test.db"),
        log_dir: root.clone(),
        config_dir: root.clone(),
        aliases_path: root.join("aliases.json"),
        temp_dir: root.join("temp"),
        sandbox_work_dir: root.join("data/sandbox-work"),
    };
    let db = Storage::init(&paths)?;
    let mut caps = ExeCaps::default();
    caps.headless_edit.declared = Some(true);
    caps.headless_edit.verified = Some(arr_types::VerifiedBy {
        via: "probe:local".into(),
        at: 1,
        probe_version: ExeCaps::PROBE_VERSION,
    });
    caps.sandbox.declared = Some(arr_types::SandboxCap::Native {
        name: "workspace-write".into(),
        flags: vec!["--sandbox".into(), "workspace-write".into()],
    });
    caps.sandbox.verified = caps.headless_edit.verified.clone();
    rusqlite::Connection::open(&paths.db_path)?.execute(
        "INSERT INTO exe_caps(executable_id,device_id,caps_json,probe_version,verified_via,verified_at)
         VALUES ('codex','local',?1,?2,'probe:local',1)",
        rusqlite::params![serde_json::to_string(&caps)?, ExeCaps::PROBE_VERSION],
    )?;
    let project = root.join("project");
    fs::create_dir(&project)?;
    fs::write(project.join("source.txt"), "seed\n")?;
    let project = db
        .create_project("review".into(), project.to_string_lossy().into_owned())
        .await?;
    let session = db.create_session(&project.id, "review".into()).await?.id;
    let mut config: Value =
        serde_json::from_str(include_str!("../../../config/model-aliases.e2e.json"))?;
    config["executables"]["codex"]["command"] = json!(env::current_exe()?);
    config["executables"]["agy"]["command"] = json!(env::current_exe()?);
    if matches!(case, Case::Builtin(_)) {
        config["routing"]["tiers"] = json!({});
        for role in ["controller", "claude", "gemini"] {
            config["roles"][role] = config["roles"]["codex"].clone();
        }
    }
    if case == Case::NoProfile {
        // Tamper a separate non-pinned reviewer driver so BE-N3 still allows codex's sandbox-write executor.
        let mut reviewer = config["executables"]["codex"].clone();
        reviewer["invoke"]["effortDelivery"] = json!("model-suffix");
        reviewer["invoke"]["effortArgs"] = json!([]);
        reviewer["profiles"]["readonly-chat"]["extraArgs"] = json!([
            "--sandbox",
            "read-only",
            "--resume",
            "old-session",
            "--continue",
            "-r",
            "old-session",
            "resume",
            "old-session",
            "--resume=old-session"
        ]);
        config["executables"]["reviewer"] = reviewer;
        config["aliases"]["sol-review"] = config["aliases"]["sol"].clone();
        config["aliases"]["sol-review"]["executable"] = json!("reviewer");
        config["roles"]["codex"]["aliases"] = json!(["sol", "sol-review"]);
    }
    if xhigh {
        config["efforts"] = json!(["low", "high", "xhigh", "max"]);
        config["roles"]["codex"]["efforts"] = json!(["high", "xhigh", "max"]);
        config["aliases"]["sol"]["efforts"]["xhigh"] =
            json!({"verified":"live","verifiedVia":"node:local"});
    }
    let driver = Arc::new(Driver {
        prompts: Mutex::default(),
        case,
    });
    let exec = ExecServices::new(driver.clone(), Arc::new(fake_exec::FakeDriverRegistry));
    let runs = RunService::new(&paths, |_| {});
    let mut hooks = HookRegistry::default();
    for point in [
        HookPoint::ScoreSeats,
        HookPoint::BeforeReviewPrompt,
        HookPoint::OnReviewVerdict,
    ] {
        hooks.register(point, 0, Duration::from_secs(2), Arc::new(Probe));
    }
    let hooks = Arc::new(hooks);
    if smdp {
        hooks.bind_reviews(&runs);
    }
    let (tx, mut events) = mpsc::unbounded_channel();
    let engine =
        OrchestratorEngine::new(db.clone(), runs, local_with_exec(exec)).with_emitter(move |e| {
            let _ = tx.send(e.data);
        });
    let (workflow_id, review) = if let Case::Builtin(gate) = case {
        let review = ReviewConfig {
            master: true,
            r1: gate == ReviewGate::R1,
            r2: gate == ReviewGate::R2,
            r3: gate == ReviewGate::R3,
            r3_limit: R3Limit::One,
        };
        (None, Some(review))
    } else {
        let mut spec = template(1);
        if case == Case::NoProfile {
            let r3 = spec
                .nodes
                .iter_mut()
                .find(|n| n.id == "r3")
                .ok_or("missing r3 node")?;
            r3.binding = Some(NodeBinding {
                seats: vec![ExecutionSeat {
                    executable_id: "reviewer".into(),
                    alias_id: "sol-review".into(),
                    device_id: "local".into(),
                    effort: Effort::High,
                }],
                ..Default::default()
            });
        }
        let spec = db.save_workflow_template(spec).await?;
        (Some(spec.id), None)
    };
    let config = Arc::new(serde_json::from_value::<AliasConfig>(config)?);
    let req = OrchStartReq {
        budget: None,
        confirm: None,
        session_id: session,
        workflow_id,
        prompt: "Review identity-test.".into(),
        refs: vec!["source.txt".into()],
        review,
        mode: RouteMode::Auto,
        pins: Default::default(),
        execution: ExecutionMode::Sandbox,
        write_isolation: None,
        isolation: None,
    };
    let started = engine.start(config, req).await?;
    let mut score = false;
    let view = tokio::time::timeout(Duration::from_secs(45), async {
        while let Some(view) = events.recv().await {
            if let Some(e) = &view.smdp_event {
                assert_eq!(e.run_id, started.run_id);
                assert_eq!(e.smdp.level, Some(SmdpLayer::L4));
                assert!(!e.smdp.layers.contains(&SmdpLayer::L3));
                score = true;
            }
            if matches!(
                view.state,
                OrchestrationState::Completed
                    | OrchestrationState::AwaitingDecision
                    | OrchestrationState::Failed
            ) {
                return Some(view);
            }
        }
        None
    })
    .await?
    .ok_or("no result")?;
    engine.shutdown().await;
    assert_eq!(score, smdp);
    if matches!(case, Case::Builtin(_) | Case::NoProfile) {
        let policy = view.smdp.as_ref().ok_or("missing effective policy")?;
        assert!(policy.layers.contains(&SmdpLayer::L2));
        assert!(!policy.layers.contains(&SmdpLayer::L3));
        assert_eq!(view.state, OrchestrationState::AwaitingDecision);
        let (gate, decision) = match case {
            Case::Builtin(gate) => (
                gate,
                match gate {
                    ReviewGate::R1 => DecisionKind::D4PlanDispute,
                    ReviewGate::R2 => DecisionKind::D4TaskcardDispute,
                    ReviewGate::R3 => DecisionKind::R3Fuse,
                },
            ),
            _ => {
                assert!(policy.warnings.iter().any(|s| s.contains("L3")));
                assert!(policy.warnings.iter().any(|s| s.contains("已剥离")));
                (ReviewGate::R3, DecisionKind::D4PlanDispute)
            }
        };
        assert!(view.decisions.iter().any(|d| d.kind == decision));
        let round = view
            .reviews
            .iter()
            .find(|r| r.gate == gate)
            .ok_or("missing gate")?;
        assert_eq!(round.verdict, Some(ReviewVerdict::Blocking));
        assert_eq!(round.points[0].severity, ReviewSeverity::Blocking);
        return Ok(());
    }
    assert_eq!(
        view.state,
        OrchestrationState::Completed,
        "{:?}",
        view.error_message
    );
    assert_eq!(view.reviews.len(), 1);
    assert_eq!(view.reviews[0].verdict, Some(ReviewVerdict::Pass));
    let sql = rusqlite::Connection::open(&paths.db_path)?;
    let prompts = driver.prompts.lock().map_err(|_| "poisoned")?;
    if !smdp {
        assert!(view.smdp.is_none());
        assert_eq!(prompts.len(), 3);
        assert!(prompts[1].contains("identity-test"));
        let untouched: bool = sql.query_row("SELECT smdp_json IS NULL AND NOT EXISTS (
            SELECT 1 FROM orchestration_steps WHERE json_type(output_json,'$.smdp_phase') IS NOT NULL)
            FROM orchestration_runs WHERE id=?1", [&view.id], |r|r.get(0))?;
        assert!(untouched);
        return Ok(());
    }
    assert!(view.reviews[0]
        .points
        .iter()
        .all(|p| p.severity != ReviewSeverity::Blocking));
    let critic = view
        .route
        .iter()
        .find(|r| r.workflow_node_id.as_deref() == Some("r3"))
        .ok_or("missing reviewer route")?;
    let expected = if xhigh { Effort::Xhigh } else { Effort::High };
    assert_eq!(critic.effort, expected);
    let adjustments: Vec<_> = critic
        .adjustments
        .iter()
        .filter_map(|a| match a {
            RouteAdjustment::SmdpPersona { effort, .. } => Some(*effort),
            _ => None,
        })
        .collect();
    if xhigh {
        assert!(adjustments.is_empty());
    } else {
        assert_eq!(adjustments, [Some((Effort::Xhigh, Effort::High))]);
    }
    let phases:String=sql.query_row("SELECT group_concat(phase,',') FROM
        (SELECT json_extract(output_json,'$.smdp_phase') AS phase FROM orchestration_steps ORDER BY seq)",[],|r|r.get(0))?;
    assert_eq!(phases, "prereg,review");
    assert_eq!(prompts.len(), 4);
    assert!(!prompts[1].contains("identity-test"));
    assert!(!prompts[2].contains("identity-test"));
    assert!(prompts[2].contains("Adversarial Critic"));
    Ok(())
}

#[tokio::test]
async fn template_policy_round_trip_and_atomic_audit() -> Result {
    let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target");
    fs::create_dir_all(&scratch)?;
    let dir = tempfile::tempdir_in(scratch)?;
    let root = dunce::canonicalize(dir.path())?;
    let paths = AppPaths {
        data_dir: root.join("data"),
        db_path: root.join("data/test.db"),
        log_dir: root.clone(),
        config_dir: root.clone(),
        aliases_path: root.join("aliases.json"),
        temp_dir: root.join("temp"),
        sandbox_work_dir: root.join("data/sandbox-work"),
    };
    let db = Storage::init(&paths)?;
    let legacy: WorkflowTemplateDocument = serde_json::from_value(json!(template(1)))?;
    assert_eq!(legacy.smdp.mode, SmdpMode::Auto);
    assert!(legacy.smdp.l3_auto_dismiss);
    let omitted: WorkflowSaveReq = serde_json::from_value(json!({"template":legacy.graph}))?;
    assert!(omitted.template.smdp.is_none());
    let mut doc = db.save_workflow_document(omitted.template.clone()).await?;
    assert_eq!(doc.smdp, legacy.smdp);
    let mut explicit = legacy.clone();
    explicit.graph.id = "explicit-default".into();
    db.save_workflow_document(explicit.clone()).await?;
    assert!(db
        .list_approval_audit(Default::default(), None, 10)
        .await?
        .iter()
        .all(|r| r.entry.action != "smdp.config_changed"));
    doc.smdp.mode = SmdpMode::Off;
    db.save_workflow_document(doc.clone()).await?;
    db.save_workflow_document(doc.clone()).await?;
    let preserved = db.save_workflow_document(omitted.template).await?;
    assert_eq!(preserved.smdp, doc.smdp);
    explicit.graph.id = "explicit-off".into();
    explicit.smdp.mode = SmdpMode::Off;
    db.save_workflow_document(explicit).await?;
    let logs = db.list_approval_audit(Default::default(), None, 10).await?;
    let mut targets: Vec<_> = logs
        .iter()
        .filter(|r| r.entry.action == "smdp.config_changed")
        .map(|r| r.entry.target_id.as_str())
        .collect();
    targets.sort_unstable();
    assert_eq!(targets, ["explicit-off", doc.graph.id.as_str()]);
    let sql = rusqlite::Connection::open(&paths.db_path)?;
    sql.execute_batch("CREATE TRIGGER fail_smdp BEFORE INSERT ON approval_audit WHEN NEW.action='smdp.config_changed'
        BEGIN SELECT RAISE(ABORT,'audit failure'); END;")?;
    doc.smdp.mode = SmdpMode::Lightweight;
    assert!(db.save_workflow_document(doc.clone()).await.is_err());
    assert_eq!(
        db.get_workflow_document(&doc.graph.id)
            .await?
            .ok_or("missing doc")?
            .smdp
            .mode,
        SmdpMode::Off
    );
    Ok(())
}

#[test]
fn routing_uses_only_the_lane_compatibility_boundary() {
    for code in [
        include_str!("../src/orchestrator/plan_driver/host.rs"),
        include_str!("../src/orchestrator/mailbox.rs"),
        include_str!("../src/orchestrator/legacy_import.rs"),
        include_str!("../src/orchestrator/mod.rs"),
        include_str!("../src/orchestrator/effects.rs"),
        include_str!("../src/orchestrator/dag_runtime.rs"),
        include_str!("../src/orchestrator/core/state.rs"),
    ] {
        assert!(!code.contains("Role::"));
    }
}
