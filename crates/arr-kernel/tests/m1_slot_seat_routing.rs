#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;

use arr_kernel::{
    aliases::model::AliasConfig,
    approval::guard::desktop_owner,
    ipc::dto::*,
    kernel::KernelBuilder,
    orchestrator::{workflow::*, OrchestratorEngine},
    paths::AppPaths,
    runner,
    runs::RunService,
    storage::{lane, Storage},
};
use arr_kernel_api::{
    exec::*, isolation::*, sandbox::*, AppError, ErrorCode, KernelModule, ModuleManifest, Registrar,
};
use arr_types::runner::contract::ProgramKind;
use async_trait::async_trait;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
    time::Duration,
};

type Test = Result<(), Box<dyn std::error::Error>>;

#[derive(Clone)]
struct Fixture {
    binary: PathBuf,
    scenario: PathBuf,
}

// The worker has no native isolation, so it still requires explicit seat consent.
// Model host admission only for the fixture CLI, not for arbitrary executables.
#[async_trait]
impl SandboxProvider for Fixture {
    fn caps(&self) -> SandboxCaps {
        SandboxCaps {
            kind: SandboxKind::Landlock,
            fs: FsStrength::Strong,
            net: NetEnforce::ProxyOnly,
            local_sockets: false,
            landlock_abi: Some(3),
            userns: true,
            probe_version: 3,
        }
    }

    async fn prepare(
        &self,
        policy: &SandboxPolicy,
        attempt: &str,
    ) -> Result<PreparedSandbox, AppError> {
        assert!(policy.read_roots.contains(&self.binary));
        let profile = b"seat-fixture".to_vec();
        let ticket = SandboxTicket {
            attempt: attempt.into(),
            nonce: "ab".repeat(32),
            fs: self.caps().fs,
            net: self.caps().net,
            policy_sha256: hex::encode(Sha256::digest(
                serde_json::to_vec(policy).map_err(|_| failed())?,
            )),
            profile_sha256: hex::encode(Sha256::digest(&profile)),
        };
        PreparedSandbox::new(policy.clone(), profile, ticket)
    }

    fn wrap(
        &self,
        spec: SpawnSpec,
        prepared: &PreparedSandbox,
        ticket: &SandboxTicket,
    ) -> Result<SpawnSpec, AppError> {
        prepared.validate_ticket(ticket)?;
        assert_eq!(spec.program, self.binary);
        assert!(!spec.env.inherit);
        Ok(spec)
    }
}

fn failed() -> AppError {
    AppError::new(ErrorCode::SandboxViolation, "Harvest test fixture failed")
}

fn git(root: &Path, index: Option<&Path>, args: &[&str]) -> Result<Vec<u8>, AppError> {
    let mut cmd = Command::new("git");
    cmd.current_dir(root);
    for (key, _) in std::env::vars_os()
        .filter(|(key, _)| key.to_string_lossy().to_uppercase().starts_with("GIT_"))
    {
        cmd.env_remove(key);
    }
    if let Some(index) = index {
        cmd.env("GIT_INDEX_FILE", index);
    }
    let hooks = "core.hooksPath=disabled-hooks";
    let output = cmd
        .args([
            "-c",
            hooks,
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@localhost",
            "-c",
            "commit.gpgSign=false",
            "-c",
            "core.autocrlf=false",
        ])
        .args(args)
        .output()
        .map_err(|_| failed())?;
    if !output.status.success() {
        eprintln!(
            "Fixture Git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        return Err(failed());
    }
    Ok(output.stdout)
}

fn oid(bytes: Vec<u8>) -> Result<String, AppError> {
    String::from_utf8(bytes)
        .map(|value| value.trim_end().to_owned())
        .map_err(|_| failed())
}

#[async_trait]
impl ProcessLauncher for Fixture {
    fn resolve_program(&self, program: &Path) -> Result<(PathBuf, ProgramKind), AppError> {
        if program == Path::new("git") {
            fake_exec::fixtures(None)
                .process()?
                .resolve_program(program)
        } else {
            Ok((program.to_owned(), ProgramKind::Other))
        }
    }

    async fn spawn(&self, mut spec: SpawnSpec) -> Result<Box<dyn ProcessHandle>, AppError> {
        if spec.program == self.binary {
            if !spec.cwd.join(".git").is_file() {
                return fake_exec::FakeProcessLauncher::default().spawn(spec).await;
            }
            let StdinPlan::WriteAndClose(StdinInput::File(prompt)) = spec.stdin else {
                return Err(failed());
            };
            spec.stdin = StdinPlan::WriteAndClose(StdinInput::Bytes(
                fs::read(prompt).map_err(|_| failed())?,
            ));
            for key in ["ARR_FAKE_SCENARIO", "ARR_FAKE_WORK_ROOT"] {
                spec.env
                    .set
                    .insert(key.into(), self.scenario.to_string_lossy().into_owned());
            }
        }
        fake_exec::fixtures(Some(self.binary.clone()))
            .process()?
            .spawn(spec)
            .await
    }

    fn open_pipes(&self, _spec: PipeSpec) -> Result<ProcessPipes, AppError> {
        Err(failed())
    }
}

#[async_trait]
impl IsolationProvider for Fixture {
    async fn provision_card_worktree(
        &self,
        _: &dyn ProcessLauncher,
        req: &ProvisionCard,
    ) -> Result<ProvisionedCard, AppError> {
        let card = &req.checkout;
        git(
            &card.project,
            None,
            &[
                "worktree",
                "add",
                "--detach",
                card.path.to_str().ok_or_else(failed)?,
                &card.base_sha,
            ],
        )?;
        Ok(ProvisionedCard {
            base_sha: card.base_sha.clone(),
            notice: None,
        })
    }

    async fn harvest_card_worktree(
        &self,
        _: &dyn ProcessLauncher,
        card: &CardCheckout,
    ) -> Result<CardHarvest, AppError> {
        let temp = tempfile::tempdir().map_err(|_| failed())?;
        let index_path = temp.path().join("index");
        let index = Some(index_path.as_path());
        git(&card.path, index, &["read-tree", &card.base_sha])?;
        git(&card.path, index, &["add", "-A", "--", "."])?;
        let tree = oid(git(&card.path, index, &["write-tree"])?)?;
        let sha = oid(git(
            &card.path,
            index,
            &[
                "commit-tree",
                &tree,
                "-p",
                &card.base_sha,
                "-m",
                "Harvest fixture",
            ],
        )?)?;
        git(
            &card.path,
            None,
            &["update-ref", &card.harvest_ref, &sha, ""],
        )?;
        let diff = git(
            &card.path,
            None,
            &[
                "diff",
                "--binary",
                &format!("{}..{sha}", card.base_sha),
                "--",
            ],
        )?;
        Ok(CardHarvest {
            sha,
            diff,
            name_status: Vec::new(),
        })
    }

    async fn merge_to_run(&self, _: &dyn ProcessLauncher, req: &RunMerge) -> Result<(), AppError> {
        git(
            &req.checkout,
            None,
            &["cherry-pick", "-x", &req.harvest_sha],
        )?;
        Ok(())
    }

    async fn discard_or_retain(
        &self,
        _: &dyn ProcessLauncher,
        card: &CardCheckout,
        retain: bool,
    ) -> Result<(), AppError> {
        if !retain {
            git(
                &card.project,
                None,
                &[
                    "worktree",
                    "remove",
                    "--force",
                    card.path.to_str().ok_or_else(failed)?,
                ],
            )?;
        }
        Ok(())
    }

    async fn reconcile_orphans(
        &self,
        _: &dyn ProcessLauncher,
        _: &OrphanScan,
    ) -> Result<Vec<PathBuf>, AppError> {
        Ok(Vec::new())
    }
}

impl KernelModule for Fixture {
    fn manifest(&self) -> ModuleManifest {
        ModuleManifest {
            id: "harvest-fixture",
            version: "1",
            api: arr_kernel_api::API_REQ,
            requires: &[],
            provides: &[CAP_PROCESS, CAP_DRIVERS, CAP_ISOLATION],
        }
    }

    fn register(&self, r: &mut dyn Registrar) -> Result<(), AppError> {
        let launcher: Arc<dyn ProcessLauncher> = Arc::new(self.clone());
        let drivers: Arc<dyn DriverRegistry> = Arc::new(fake_exec::FakeDriverRegistry);
        let isolation: Arc<dyn IsolationProvider> = Arc::new(self.clone());
        r.provide_typed(CAP_PROCESS, Arc::new(launcher))?;
        r.provide_typed(CAP_DRIVERS, Arc::new(drivers))?;
        r.provide_typed(CAP_ISOLATION, Arc::new(isolation))?;
        Ok(())
    }
}

#[test]
fn compatibility_codes_are_not_execution_identities() -> Test {
    let config: AliasConfig =
        serde_json::from_str(include_str!("../../../config/model-aliases.e2e.json"))?;
    assert_eq!(
        config.model_family("sol", Some("writer-v2.3-high")),
        config.model_family("sol", Some("writer-4-preview"))
    );
    assert_ne!(
        config.model_family("sol", Some("writer")),
        config.model_family("carbon", Some("writer"))
    );
    for (legacy, slot) in [
        ("controller", Slot::Controller),
        ("claude", Slot::Planner),
        ("codex", Slot::Executor),
        ("gemini", Slot::Reviewer),
    ] {
        let mut raw = serde_json::to_value(&builtin_layout_design_template().nodes[0])?;
        raw.as_object_mut().ok_or("node")?.remove("slot");
        raw["role"] = json!(legacy);
        let node: WorkflowNode = serde_json::from_value(raw)?;
        let saved = serde_json::to_value(node)?;
        assert_eq!(saved["slot"], json!(slot));
        assert!(saved.get("role").is_none());
        assert_eq!(lane::lane_code(slot), legacy);
    }
    for source in [
        include_str!("../src/orchestrator/core/rules.rs"),
        include_str!("../src/preflight.rs"),
    ] {
        for name in ["Codex 路由", "由 Claude 重编"] {
            assert!(!source.contains(name));
        }
    }
    Ok(())
}

#[tokio::test]
async fn one_provider_non_default_cli_harvests_a_card_after_explicit_consent() -> Test {
    let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target");
    fs::create_dir_all(&scratch)?;
    let temp = tempfile::tempdir_in(scratch)?;
    let root = dunce::canonicalize(temp.path())?;
    let fake = root.join(format!("fake-cli{}", std::env::consts::EXE_SUFFIX));
    let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tools/fake-cli/src/main.rs");
    assert!(Command::new("rustc")
        .args(["--edition=2021", "--crate-name", "fake_cli"])
        .arg(source)
        .arg("-o")
        .arg(&fake)
        .status()?
        .success());
    fs::write(root.join("expected.txt"), "written\n")?;
    fs::write(
        root.join("codex.1.ops"),
        "write\tsource.txt\texpected.txt\n",
    )?;
    fs::write(root.join("codex.1.jsonl"), "{\"result\":\"ok\"}\n")?;
    let project = root.join("project");
    fs::create_dir(&project)?;
    git(&project, None, &["init", "-b", "main"])?;
    git(
        &project,
        None,
        &["config", "--local", "core.autocrlf", "false"],
    )?;
    fs::write(project.join("source.txt"), "base\n")?;
    git(&project, None, &["add", "source.txt"])?;
    git(&project, None, &["commit", "-m", "base"])?;
    let paths = AppPaths {
        data_dir: root.join("data"),
        db_path: root.join("data/test.db"),
        log_dir: root.join("logs"),
        config_dir: root.join("config"),
        aliases_path: root.join("aliases.json"),
        temp_dir: root.join("temp"),
        sandbox_work_dir: root.join("data/sandbox-work"),
    };
    let db = Storage::init(&paths)?;
    let project_id = db
        .create_project(
            "Harvest fixtures".into(),
            project.to_string_lossy().into_owned(),
        )
        .await?
        .id;
    let session = db.create_session(&project_id, "Harvest".into()).await?.id;
    let fixture = Arc::new(Fixture {
        binary: fake.clone(),
        scenario: root.clone(),
    });
    let kernel = KernelBuilder::new(db.clone())
        .with_module(fixture.clone())
        .build()?;
    let (tx, mut events) = tokio::sync::mpsc::unbounded_channel();
    let engine = OrchestratorEngine::new(
        db.clone(),
        RunService::new(&paths, |_| {})
            .with_kernel(&kernel)
            .with_sandbox_provider(fixture),
        runner::local_with_exec(ExecServices::from_capabilities(kernel.capabilities())),
    )
    .with_emitter(move |event| {
        let _ = tx.send(event.data);
    });

    let mut aliases: Value =
        serde_json::from_str(include_str!("../../../config/model-aliases.e2e.json"))?;
    let mut worker = aliases["executables"]["codex"].take();
    worker["command"] = json!(fake);
    // Keep the pinned built-in executable ID so BE-N3 catalog verification passes.
    aliases["executables"]["codex"] = worker;
    aliases["aliases"]["sol"]["executable"] = json!("codex");
    let defaults = aliases["roles"]["codex"].clone();
    for role in aliases["roles"]
        .as_object_mut()
        .ok_or("roles")?
        .values_mut()
    {
        *role = defaults.clone();
    }
    let aliases = Arc::new(serde_json::from_value::<AliasConfig>(aliases)?);
    let mut spec = builtin_layout_design_template();
    spec.id = "seat-test".into();
    spec.builtin = false;
    spec.edges.clear();
    spec.gates.clear();
    spec.nodes.retain(|node| node.id == "executor");
    let seat = ExecutionSeat {
        executable_id: "codex".into(),
        alias_id: "sol".into(),
        device_id: "local".into(),
        effort: Effort::High,
    };
    spec.nodes[0].binding = Some(NodeBinding {
        seats: vec![seat.clone()],
        ..Default::default()
    });
    let spec = db.save_workflow_template(spec).await?;
    let mut caps = ExeCaps::default();
    caps.headless_edit.verified = Some(arr_types::VerifiedBy {
        via: "probe:local".into(),
        at: 1,
        probe_version: ExeCaps::PROBE_VERSION,
    });
    caps.sandbox.declared = Some(arr_types::SandboxCap::Wrappable);
    caps.sandbox.verified = caps.headless_edit.verified.clone();
    rusqlite::Connection::open(&paths.db_path)?.execute(
        "INSERT INTO exe_caps(executable_id,device_id,caps_json,probe_version)
            VALUES ('codex','local',?1,?2)",
        rusqlite::params![serde_json::to_string(&caps)?, ExeCaps::PROBE_VERSION],
    )?;
    let request = OrchStartReq {
        budget: None,
        session_id: session,
        workflow_id: Some(spec.id),
        prompt: "Fixture write.".into(),
        refs: vec!["source.txt".into()],
        review: None,
        mode: RouteMode::Auto,
        pins: Default::default(),
        execution: ExecutionMode::Sandbox,
        write_isolation: None,
        isolation: None,
        confirm: None,
    };
    let id = engine.start(aliases.clone(), request).await?.run_id;
    let done = tokio::time::timeout(Duration::from_secs(60), async {
        while let Some(view) = events.recv().await {
            if let Some(d) = view
                .decisions
                .iter()
                .find(|d| d.state == DecisionState::Pending)
            {
                assert_eq!(d.kind, DecisionKind::SeatConfirm);
                let mut req = OrchDecideReq {
                    run_id: id.clone(),
                    request_id: arr_kernel::ids::new_id(),
                    decision_id: d.id.clone(),
                    rev: d.rev,
                    choice: DecisionChoiceKind::ConfirmSeat,
                    confirm: None,
                    note: None,
                    options: None,
                };
                let challenge = engine
                    .decide_as(desktop_owner(), None, req.clone())
                    .await
                    .err()
                    .ok_or("no challenge")?;
                let gate: ConfirmGate =
                    serde_json::from_value(challenge.detail.ok_or("no digest")?)?;
                assert_eq!(gate.reason, ConfirmReason::UnsandboxedWrite);
                req.confirm = Some(gate);
                engine
                    .decide_as(desktop_owner(), Some(aliases.clone()), req)
                    .await?;
            } else if matches!(
                view.state,
                OrchestrationState::Completed | OrchestrationState::Failed
            ) {
                return Ok::<_, Box<dyn std::error::Error>>(view);
            }
        }
        Err("scheduler stopped".into())
    })
    .await??;
    assert_eq!(
        done.state,
        OrchestrationState::Completed,
        "{:?}",
        done.error_message
    );
    assert_eq!(done.route[0].seat.as_ref(), Some(&seat));
    let trees = db.card_worktrees(&id).await?;
    assert_eq!(trees.len(), 1);
    let sha = trees[0].harvest_sha.as_deref().ok_or("harvest missing")?;
    assert_eq!(
        git(&project, None, &["show", &format!("{sha}:source.txt")])?,
        b"written\n"
    );
    assert_eq!(fs::read(project.join("source.txt"))?, b"base\n");
    assert!(db
        .seat_grant(&seat, ConfirmReason::UnsandboxedWrite)
        .await?
        .is_some());
    db.revoke_seat(seat.clone()).await?;
    assert!(db
        .seat_grant(&seat, ConfirmReason::UnsandboxedWrite)
        .await?
        .is_none());
    engine.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn cross_vendor_fallback_is_opt_in_and_audited_only_on_dispatch() -> Test {
    let root = tempfile::tempdir()?;
    let root_dir = dunce::canonicalize(root.path())?;
    let paths = AppPaths {
        data_dir: root_dir.join("data"),
        db_path: root_dir.join("data/test.db"),
        log_dir: root_dir.join("logs"),
        config_dir: root_dir.join("config"),
        aliases_path: root_dir.join("aliases.json"),
        temp_dir: root_dir.join("temp"),
        sandbox_work_dir: root_dir.join("data/sandbox-work"),
    };
    let db = Storage::init(&paths)?;
    let project = root_dir.join("project");
    std::fs::create_dir(&project)?;
    let project = db
        .create_project("seat".into(), project.to_string_lossy().into_owned())
        .await?;
    let session = db.create_session(&project.id, "seat".into()).await?;
    let mut raw: Value =
        serde_json::from_str(include_str!("../../../config/model-aliases.e2e.json"))?;
    let exe = std::env::current_exe()?;
    raw["executables"]["codex"]["command"] = json!(&exe);
    let mut reviewer = raw["executables"]["agy"].clone();
    reviewer["command"] = json!(&exe);
    raw["executables"]["reviewer"] = reviewer;
    raw["aliases"]["hydrogen"]["executable"] = json!("reviewer");
    raw["aliases"]["carbon"]["executable"] = json!("reviewer");
    let mut caps = ExeCaps::default();
    caps.sandbox.declared = Some(arr_types::SandboxCap::Native {
        name: "read-only".into(),
        flags: Vec::new(),
    });
    caps.sandbox.verified = Some(arr_types::VerifiedBy {
        via: "probe:local".into(),
        at: 1,
        probe_version: ExeCaps::PROBE_VERSION,
    });
    rusqlite::Connection::open(&paths.db_path)?.execute(
        "INSERT INTO exe_caps(executable_id,device_id,caps_json,probe_version)
            VALUES ('reviewer','local',?1,?2)",
        rusqlite::params![serde_json::to_string(&caps)?, ExeCaps::PROBE_VERSION],
    )?;
    let (tx, mut events) = tokio::sync::mpsc::unbounded_channel();
    let engine = OrchestratorEngine::new(
        db.clone(),
        RunService::new(&paths, |_| {}),
        runner::local_with_exec(fake_exec::fake()),
    )
    .with_emitter(move |e| {
        let _ = tx.send(e.data);
    });
    let mut spec = builtin_layout_design_template();
    spec.id = "dynamic-seat".into();
    spec.builtin = false;
    spec.nodes.retain(|n| n.id == "summarize");
    spec.edges.clear();
    spec.gates.clear();
    spec.nodes[0].role_slot = Some("controller".into());
    spec.dispatcher.enabled = false;
    spec.nodes[0].binding = Some(NodeBinding {
        driver_id: Some("missing-driver".into()),
        ..Default::default()
    });
    let config = Arc::new(serde_json::from_value::<AliasConfig>(raw)?);
    let spec = db.save_workflow_template(spec).await?;
    let req = OrchStartReq {
        budget: None,
        session_id: session.id,
        workflow_id: Some(spec.id),
        prompt: "Summarize.".into(),
        refs: vec![],
        review: None,
        mode: RouteMode::Auto,
        pins: Default::default(),
        execution: ExecutionMode::PlanOnly,
        write_isolation: None,
        isolation: None,
        confirm: None,
    };
    assert!(engine.start(config.clone(), req.clone()).await.is_err());
    let mut spec = db
        .get_workflow_template("dynamic-seat")
        .await?
        .ok_or("template")?;
    spec.nodes[0]
        .binding
        .as_mut()
        .ok_or("binding")?
        .allow_cross_vendor_fallback = true;
    db.save_workflow_template(spec).await?;
    engine.start(config, req).await?;
    let terminal = tokio::time::timeout(Duration::from_secs(15), async {
        while let Some(view) = events.recv().await {
            if matches!(
                view.state,
                OrchestrationState::Completed | OrchestrationState::Failed
            ) {
                return Some(view);
            }
        }
        None
    })
    .await?
    .ok_or("missing terminal event")?;
    assert_eq!(
        terminal.state,
        OrchestrationState::Completed,
        "{:?}",
        terminal.error_message
    );
    assert!(terminal
        .route_adjustments
        .iter()
        .any(|a| matches!(a, RouteAdjustment::CrossVendorFallback { .. })));
    assert_eq!(
        db.list_approval_audit(Default::default(), None, 30)
            .await?
            .iter()
            .filter(|a| a.entry.action == "route.cross_vendor_fallback")
            .count(),
        1
    );
    engine.shutdown().await;
    Ok(())
}
