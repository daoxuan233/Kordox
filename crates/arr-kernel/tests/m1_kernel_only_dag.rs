#![forbid(unsafe_code)]
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[path = "support/policy.rs"]
mod policy_fixture;
use arr_kernel::{
    aliases::model::AliasConfig,
    ipc::dto::*,
    kernel::KernelBuilder,
    orchestrator::{workflow::*, OrchestratorEngine},
    paths::AppPaths,
    policy::CONFIRM_WINDOW_MS,
    runner::{local_with_exec, ExecServices},
    runs::RunService,
    storage::Storage,
};
use arr_kernel_api::{
    exec::{CAP_DRIVERS, CAP_PROCESS},
    ErrorCode,
};
use fake_exec::{FakeModule, FakeProcessLauncher};
use policy_fixture::PolicyFixture as _;
use serde_json::{json, Value};
use std::{
    env, fs,
    path::Path,
    sync::{
        atomic::{AtomicI64, Ordering},
        Arc,
    },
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

async fn exercise(installed: bool, confirm_placement: bool, multiple_seats: bool) -> Result {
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
    let mut agy = ExeCaps::default();
    agy.sandbox.declared = Some(arr_types::SandboxCap::Native {
        name: "read-only".into(),
        flags: vec![],
    });
    agy.sandbox.verified = caps.sandbox.verified.clone();
    rusqlite::Connection::open(&paths.db_path)?.execute(
        "INSERT INTO exe_caps(executable_id,device_id,caps_json,probe_version,verified_via,verified_at)
         VALUES ('codex','local',?1,?3,'probe:local',1), ('reviewer','local',?2,?3,'probe:local',1)",
        rusqlite::params![serde_json::to_string(&caps)?, serde_json::to_string(&agy)?, ExeCaps::PROBE_VERSION],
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
    let exe_path = env::current_exe()?;
    config["executables"]["codex"]["command"] = json!(&exe_path);
    let mut reviewer = config["executables"]["agy"].clone();
    reviewer["command"] = json!(&exe_path);
    config["executables"]["reviewer"] = reviewer;
    config["aliases"]["hydrogen"]["executable"] = json!("reviewer");

    let process = Arc::new(FakeProcessLauncher::default());
    let builder = KernelBuilder::new(db.clone());
    let mut kernel = if installed {
        builder.with_module(Arc::new(FakeModule(process.clone())))
    } else {
        builder
    }
    .build()?;
    kernel.start().await?;
    let caps = kernel.capabilities();
    assert_eq!(caps.get(CAP_PROCESS).is_some(), installed);
    assert_eq!(caps.get(CAP_DRIVERS).is_some(), installed);
    let exec = ExecServices::from_capabilities(caps);
    if !installed {
        assert_eq!(
            exec.process().err().ok_or("unexpected launcher")?.code,
            ErrorCode::NodeUnavailable
        );
        assert_eq!(
            exec.drivers().err().ok_or("unexpected drivers")?.code,
            ErrorCode::NodeUnavailable
        );
    }
    let (tx, mut events) = mpsc::unbounded_channel();
    let issued_at = 5 * CONFIRM_WINDOW_MS;
    let clock = Arc::new(AtomicI64::new(issued_at));
    let clock_for_entry = clock.clone();
    let clock_for_event = clock.clone();
    let engine = OrchestratorEngine::new(
        db.clone(),
        RunService::new(&paths, |_| {}),
        local_with_exec(exec),
    )
    .with_placement_clock(move || clock_for_entry.load(Ordering::SeqCst))
    .with_emitter(move |event| {
        if event
            .data
            .steps
            .iter()
            .any(|step| step.state == StepState::Done)
        {
            clock_for_event.store(issued_at + 3 * CONFIRM_WINDOW_MS, Ordering::SeqCst);
        }
        let _ = tx.send(event.data);
    });
    let mut spec = template(1);
    if multiple_seats {
        let summarize = spec
            .nodes
            .iter_mut()
            .find(|node| node.id == "summarize")
            .ok_or("missing summary node")?;
        summarize.role_slot = Some("controller".into());
        summarize.binding = Some(NodeBinding {
            driver_id: Some("reviewer".into()),
            ..Default::default()
        });
    }
    db.save_workflow_template(spec.clone()).await?;
    let config = Arc::new(serde_json::from_value::<AliasConfig>(config)?);
    let mut req = OrchStartReq {
        budget: None,
        confirm: None,
        session_id: session,
        workflow_id: Some(spec.id),
        prompt: "Review this work.".into(),
        refs: vec!["source.txt".into()],
        review: None,
        mode: RouteMode::Auto,
        pins: Default::default(),
        execution: ExecutionMode::Sandbox,
        write_isolation: None,
        isolation: None,
    };
    if confirm_placement {
        db.confirm_policy(PolicyUpdateReq {
            id: PolicyPresetId::Custom,
            rules: Some(serde_json::from_value(json!({"placementRules": [{
                "id": "confirm-local-codex", "enabled": true, "effect": "confirm", "origin": "user",
                "selector": {"deviceScope": "local"}
            }]}))?),
            passthrough_allowlist: None,
            confirm: None,
        })
        .await?;
        let error = engine
            .start(config.clone(), req.clone())
            .await
            .err()
            .ok_or("missing placement challenge")?;
        assert_eq!(error.code, ErrorCode::ConfirmationRequired);
        assert_eq!(process.calls.load(Ordering::SeqCst), 0);
        let detail = error.detail.ok_or("missing placement detail")?;
        let targets = detail["targets"].as_array().ok_or("missing batch")?;
        assert_eq!(targets.len(), if multiple_seats { 2 } else { 1 });
        assert!(targets.iter().any(|target| target["executable"] == "codex"));
        assert_eq!(
            targets
                .iter()
                .any(|target| target["executable"] == "reviewer"),
            multiple_seats
        );
        req.confirm = Some(serde_json::from_value(detail)?);
        let other = root.join("other");
        fs::create_dir(&other)?;
        fs::write(other.join("source.txt"), "seed\n")?;
        let other = db
            .create_project("Other".into(), other.to_string_lossy().into_owned())
            .await?;
        let other_session = db.create_session(&other.id, "Other".into()).await?;
        let mut replay = req.clone();
        replay.session_id = other_session.id;
        let error = engine
            .start(config.clone(), replay)
            .await
            .err()
            .ok_or("cross-project replay")?;
        assert_eq!(error.code, ErrorCode::ConfirmDigestMismatch);
        assert_eq!(
            error.detail.ok_or("missing mismatch")?["diagnostic"],
            "scope_or_targets_changed"
        );
        let mut changed = (*config).clone();
        changed
            .aliases
            .get_mut("sol")
            .ok_or("missing fixture alias")?
            .cli_model = Some("unapproved-model".into());
        let error = engine
            .start(Arc::new(changed), req.clone())
            .await
            .err()
            .ok_or("unapproved target")?;
        assert_eq!(error.code, ErrorCode::ConfirmDigestMismatch);
        assert_eq!(process.calls.load(Ordering::SeqCst), 0);
    }
    let started = engine.start(config.clone(), req.clone()).await?;
    let view = tokio::time::timeout(Duration::from_secs(45), async {
        while let Some(view) = events.recv().await {
            if matches!(
                view.state,
                OrchestrationState::Completed
                    | OrchestrationState::Failed
                    | OrchestrationState::AwaitingDecision
            ) {
                return Some(view);
            }
        }
        None
    })
    .await?
    .ok_or("scheduler stopped")?;
    assert_eq!(view.id, started.run_id);
    assert_eq!(
        view.isolation,
        Some(json!({"mode": "worktree", "repoKind": "non_git"}))
    );
    assert!(view.route.iter().any(|entry| entry
        .adjustment
        .as_deref()
        .is_some_and(|notice| notice.contains("Non-Git project"))));
    if confirm_placement {
        assert_eq!(
            clock.load(Ordering::SeqCst),
            issued_at + 3 * CONFIRM_WINDOW_MS
        );
        clock.store(issued_at, Ordering::SeqCst);
        let error = engine
            .start(config, req)
            .await
            .err()
            .ok_or("cross-turn replay")?;
        assert_eq!(error.code, ErrorCode::ConfirmDigestMismatch);
        assert_eq!(
            error.detail.ok_or("missing mismatch")?["diagnostic"],
            "scope_or_targets_changed"
        );
    }
    engine.shutdown().await;
    kernel.stop().await?;
    if installed {
        assert_eq!(
            view.state,
            OrchestrationState::Completed,
            "{:?}",
            view.error_message
        );
        for node in ["executor", "r3", "summarize"] {
            assert!(
                view.steps
                    .iter()
                    .any(|s| s.workflow_node_id.as_deref() == Some(node)
                        && s.state == StepState::Done),
                "{node}"
            );
        }
        assert_eq!(process.calls.load(Ordering::SeqCst), 3);
    } else {
        assert_ne!(view.state, OrchestrationState::Completed);
        assert_eq!(process.calls.load(Ordering::SeqCst), 0);
        assert!(serde_json::to_string(&view)?.contains("DRIVER_UNAVAILABLE"));
    }
    Ok(())
}

#[tokio::test]
async fn kernel_runs_dag_with_registered_fake_drivers() -> Result {
    exercise(true, false, false).await
}
#[tokio::test]
async fn absent_module_fails_closed_without_launching() -> Result {
    exercise(false, false, false).await
}

#[tokio::test]
async fn placement_confirmation_applies_to_shared_seat_within_one_dag() -> Result {
    exercise(true, true, false).await
}

#[tokio::test]
async fn one_confirmation_covers_two_dag_seats_after_three_windows() -> Result {
    exercise(true, true, true).await
}
