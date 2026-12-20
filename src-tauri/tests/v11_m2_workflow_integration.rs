#![cfg(feature = "mod-drivers")]
#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

#[path = "support/exec.rs"]
mod exec;
#[cfg(feature = "mod-isolation")]
#[path = "support/harvest_modes.rs"]
mod harvest_modes;
#[cfg(all(feature = "mod-gates", feature = "mod-isolation", feature = "mod-smdp"))]
#[path = "support/m1_acceptance.rs"]
mod m1_acceptance;
#[cfg(all(feature = "mod-gates", feature = "mod-isolation"))]
#[path = "support/replan_cleanup.rs"]
mod replan_cleanup;

#[path = "../../crates/arr-kernel/tests/support/policy.rs"]
mod policy_fixture;
use policy_fixture::PolicyFixture as _;

use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, OnceLock},
    time::Duration,
};

use arr_kernel::approval::guard::desktop_owner;
#[cfg(feature = "mod-sandbox")]
use arr_kernel_api::exec::SpawnSpec;
#[cfg(feature = "mod-sandbox")]
use arr_sandbox::{
    FsStrength, NetEnforce, PreparedSandbox, SandboxCaps, SandboxKind, SandboxPolicy,
    SandboxProvider, SandboxTicket,
};
use arrangement_studio::{
    aliases::model::AliasConfig,
    error::{AppError, ErrorCode},
    export,
    ipc::dto::*,
    orchestrator::{workflow::*, OrchestratorEngine},
    paths::AppPaths,
    preflight,
    projects::write_lock::ProjectWriteLock,
    runner,
    runs::RunService,
    sandbox::worktree::WorktreeManager,
    storage::Storage,
};
use serde_json::{json, Value};
use tokio::time::{sleep, timeout};

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

// Full-suite runs contend for Git subprocesses, especially on Windows; a
// verification wave can provision and retire several fresh checkouts.
const CHECKPOINT_TIMEOUT: Duration = Duration::from_secs(240);
const DIAGNOSTICS_TIMEOUT: Duration = Duration::from_secs(2);

fn require<T>(value: Option<T>) -> TestResult<T> {
    value.ok_or_else(|| "Missing expected workflow fixture data".into())
}

fn fake_cli() -> TestResult<PathBuf> {
    static BINARY: OnceLock<Result<(tempfile::TempDir, PathBuf), String>> = OnceLock::new();
    match BINARY.get_or_init(|| compile_fake_cli().map_err(|error| error.to_string())) {
        Ok((_, path)) => Ok(path.clone()),
        Err(error) => Err(error.clone().into()),
    }
}

fn compile_fake_cli() -> TestResult<(tempfile::TempDir, PathBuf)> {
    let dir = tempfile::tempdir()?;
    let path = dir
        .path()
        .join(format!("fake-cli{}", env::consts::EXE_SUFFIX));
    let status = Command::new(env::var_os("RUSTC").unwrap_or_else(|| "rustc".into()))
        .args(["--edition=2021", "--crate-name", "fake_cli", "-o"])
        .arg(&path)
        .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("../tools/fake-cli/src/main.rs"))
        .status()?;
    if !status.success() {
        return Err(format!("Could not compile fake CLI: {status}").into());
    }
    Ok((dir, path))
}

fn run_git(root: &Path, args: &[&str]) -> TestResult {
    git_stdout(root, args).map(|_| ())
}

fn git_stdout(root: &Path, args: &[&str]) -> TestResult<Vec<u8>> {
    let result = Command::new("git").args(args).current_dir(root).output()?;
    assert!(
        result.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    Ok(result.stdout)
}

#[cfg(feature = "mod-sandbox")]
struct TestStrongSandboxProvider;

#[cfg(feature = "mod-sandbox")]
#[async_trait::async_trait]
impl SandboxProvider for TestStrongSandboxProvider {
    fn caps(&self) -> SandboxCaps {
        SandboxCaps {
            kind: SandboxKind::Landlock,
            fs: FsStrength::Strong,
            net: NetEnforce::ProxyOnly,
            local_sockets: true,
            landlock_abi: Some(3),
            userns: true,
            probe_version: arr_sandbox::PROBE_VERSION,
        }
    }

    async fn prepare(
        &self,
        policy: &SandboxPolicy,
        attempt: &str,
    ) -> Result<PreparedSandbox, AppError> {
        arr_sandbox::bind_profile(
            &self.caps(),
            policy,
            attempt,
            &uuid::Uuid::now_v7().simple().to_string(),
            b"workflow-fixture".to_vec(),
        )
    }

    fn wrap(
        &self,
        mut spec: SpawnSpec,
        prepared: &PreparedSandbox,
        ticket: &SandboxTicket,
    ) -> Result<SpawnSpec, AppError> {
        prepared.validate_ticket(ticket)?;
        assert!(!spec.env.inherit);
        if spec.verify_direct {
            // Keep the actual verifier command, but use the per-attempt HOME.
            spec.env = arr_sandbox::environment::env_plan(
                prepared.policy(),
                &spec.env,
                &Default::default(),
                &Default::default(),
                None,
                None,
            )?;
            // Reuse installed toolchains without exposing the host Cargo home.
            if let Some(rustup_home) = env::var_os("RUSTUP_HOME")
                .map(PathBuf::from)
                .or_else(|| env::home_dir().map(|home| home.join(".rustup")))
                .filter(|path| path.is_dir())
            {
                spec.env
                    .set
                    .entry("RUSTUP_HOME".into())
                    .or_insert_with(|| rustup_home.to_string_lossy().into_owned());
            }
        }
        Ok(spec)
    }
}

struct Lab {
    paths: AppPaths,
    project: PathBuf,
    project_id: String,
    session: String,
    script: PathBuf,
    base: Value,
    db: Storage,
    locks: ProjectWriteLock,
    _dir: tempfile::TempDir,
}

impl Lab {
    async fn new() -> TestResult<Self> {
        let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("target");
        fs::create_dir_all(&scratch)?;
        let dir = tempfile::tempdir_in(&scratch)?;
        let root = dunce::canonicalize(dir.path())?;
        let project = root.join("project");
        let script = root.join("scripts");
        fs::create_dir(&project)?;
        fs::create_dir(&script)?;
        let paths = AppPaths {
            data_dir: root.join("data"),
            db_path: root.join("data/test.db"),
            log_dir: root.clone(),
            config_dir: root.clone(),
            aliases_path: root.join("aliases.json"),
            temp_dir: dunce::canonicalize(env::temp_dir())?.join("arrangement-studio"),
            sandbox_work_dir: root.join("data/sandbox-work"),
        };
        let db = Storage::init(&paths)?;
        let project_id = db
            .create_project("M2 fixture".into(), project.to_string_lossy().into_owned())
            .await?
            .id;
        let session = db
            .create_session(&project_id, "Workflow run".into())
            .await?
            .id;
        // Existing workflow scenarios exercise harvest, not first-run discovery.
        rusqlite::Connection::open(&paths.db_path)?.execute(
            "INSERT INTO verify_detected_preferences(project_id, skip) VALUES (?1,1)",
            [&project_id],
        )?;
        let mut base: Value =
            serde_json::from_str(include_str!("../../config/model-aliases.e2e.json"))?;
        let executables = require(base["executables"].as_object_mut())?;
        for exe in executables.values_mut() {
            exe["enabled"] = json!(false);
        }
        Ok(Self {
            paths,
            project,
            project_id,
            session,
            script,
            base,
            db,
            locks: ProjectWriteLock::default(),
            _dir: dir,
        })
    }

    fn engine(&self) -> TestResult<OrchestratorEngine> {
        Ok(self.engine_with_kernel(&self.kernel()?))
    }

    fn engine_with_kernel(&self, kernel: &arr_kernel::kernel::Kernel) -> OrchestratorEngine {
        let exec = runner::ExecServices::from_capabilities(kernel.capabilities());
        let runs = RunService::new(&self.paths, |_| {}).with_kernel(kernel);
        #[cfg(feature = "mod-sandbox")]
        let runs = self
            .sandboxed_runs(runs, &exec)
            .unwrap_or_else(|error| panic!("{error}"));
        OrchestratorEngine::new(self.db.clone(), runs, runner::local_with_exec(exec))
            .with_write_locks(self.locks.clone())
    }

    #[cfg(feature = "mod-sandbox")]
    fn sandboxed_runs(
        &self,
        runs: RunService,
        exec: &runner::ExecServices,
    ) -> TestResult<RunService> {
        let host = Arc::new(TestStrongSandboxProvider);
        let data = self.paths.data_dir.clone();
        let launcher = arr_sandbox::SandboxedLauncher::new(exec.process()?.clone()).with_host(
            host.clone(),
            move |cwd, attempt| {
                let home =
                    arr_sandbox::environment::verifier_home(&data, attempt).map_err(|_| {
                        AppError::new(ErrorCode::SandboxViolation, "Cannot create verifier HOME")
                    })?;
                fs::create_dir(home.path().join("tmp")).map_err(|_| {
                    AppError::new(ErrorCode::SandboxViolation, "Cannot create verifier TMP")
                })?;
                let needs = arr_kernel::verification::verifier_needs();
                let policy = arr_kernel::verification::verifier_policy(
                    cwd,
                    home.path(),
                    needs.package_sources,
                    needs.local_sockets,
                );
                Ok((policy, home))
            },
        );
        Ok(runs
            .with_sandbox_provider(host)
            .with_verifier_decoder(arrangement_studio::decode_verifier_profile)
            .with_verifier_launcher(Arc::new(launcher)))
    }

    fn engine_without_isolation(&self, db: Storage) -> OrchestratorEngine {
        OrchestratorEngine::new(
            db,
            RunService::new(&self.paths, |_| {}),
            runner::local_with_exec(exec::services()),
        )
        .with_write_locks(self.locks.clone())
    }

    fn kernel_builder(&self) -> arr_kernel::kernel::KernelBuilder {
        let builder = arr_kernel::kernel::KernelBuilder::new(self.db.clone())
            .with_module(Arc::new(arr_drivers::DriversModule));
        #[cfg(feature = "mod-gates")]
        let builder = builder.with_module(Arc::new(arr_mod_gates::GatesModule(
            arr_kernel::sandbox::harvest_gate::with_scan_input,
        )));
        builder
    }

    fn kernel(&self) -> TestResult<arr_kernel::kernel::Kernel> {
        let builder = self.kernel_builder();
        #[cfg(feature = "mod-isolation")]
        let builder = builder.with_module(Arc::new(arr_mod_isolation::IsolationModule));
        Ok(builder.build()?)
    }

    fn config(&self) -> TestResult<Arc<AliasConfig>> {
        Ok(Arc::new(serde_json::from_value(self.base.clone())?))
    }

    async fn driver(&self, id: &str, body: &str, delay: bool) -> TestResult {
        let output = self.script.join(format!("{id}.txt"));
        fs::write(&output, body)?;
        let mut args = vec![
            "--read-stdin-until-eof".into(),
            "--emit".into(),
            output.to_string_lossy().replace('\\', "/"),
        ];
        if delay {
            args.extend(["--rate".into(), "2".into()]);
        }
        self.db.upsert_custom_driver(serde_json::from_value(json!({
            "id": id, "displayName": id, "command": fake_cli()?, "defaultModel": "fixture",
            "invoke": {"baseArgs": args, "promptDelivery": {"mode": "stdin"}, "outputParser": "plain-text"},
            "profiles": {"readonly": {"extraArgs": []}},
            "maxConcurrent": 4
        }))?, true).await?;
        Ok(())
    }

    fn codex(&mut self) -> TestResult {
        let mut caps = ExeCaps::default();
        caps.headless_edit.declared = Some(true);
        caps.headless_edit.verified = Some(serde_json::from_value(json!({
            "via": "probe:local", "at": 1, "probeVersion": ExeCaps::PROBE_VERSION
        }))?);
        caps.sandbox.declared = Some(serde_json::from_value(json!({
            "kind": "native", "name": "workspace-write",
            "flags": self.base["executables"]["codex"]["profiles"]["sandbox-write"]["extraArgs"],
        }))?);
        caps.sandbox.verified = caps.headless_edit.verified.clone();
        rusqlite::Connection::open(&self.paths.db_path)?.execute(
            "INSERT INTO exe_caps(executable_id,device_id,caps_json,probe_version,verified_via,verified_at)
             VALUES ('codex','local',?1,?2,'probe:local',1)",
            rusqlite::params![serde_json::to_string(&caps)?, ExeCaps::PROBE_VERSION],
        )?;
        self.base["executables"]["codex"]["enabled"] = json!(true);
        self.base["executables"]["codex"]["localEnabled"] = json!(true);
        self.base["executables"]["codex"]["command"] = json!(fake_cli()?);
        self.base["executables"]["codex"]["env"] = json!({
            "inherit": true, "set": {"ARR_FAKE_SCENARIO": self.script, "ARR_FAKE_WORK_ROOT": self._dir.path()}
        });
        fs::write(self.project.join("source.txt"), "seed\n")?;
        run_git(&self.project, &["init", "-b", "main"])?;
        run_git(&self.project, &["config", "core.autocrlf", "false"])?;
        run_git(&self.project, &["add", "source.txt"])?;
        run_git(
            &self.project,
            &[
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.invalid",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-m",
                "Initialize",
            ],
        )?;
        let guard_event = json!({"type":"item.started", "item":{
            "type":"command_execution", "id":"guard-fixture", "command":"git reset --hard"
        }});
        let result = include_str!("fixtures/orch_scripts/codex.jsonl");
        fs::write(
            self.script.join("codex.1.jsonl"),
            format!("{guard_event}\n{result}"),
        )?;
        fs::write(self.script.join("codex.2.jsonl"), result)?;
        fs::write(self.script.join("updated.txt"), "updated\n")?;
        fs::write(
            self.script.join("codex.2.ops"),
            "write\tsource.txt\tupdated.txt\n",
        )?;
        Ok(())
    }

    fn request(&self, workflow_id: &str) -> OrchStartReq {
        OrchStartReq {
            budget: None,
            confirm: None,
            workflow_id: Some(workflow_id.into()),
            session_id: self.session.clone(),
            prompt: "Implement the requested updates.".into(),
            refs: vec![],
            review: None,
            mode: RouteMode::Auto,
            pins: RoutePins::default(),
            execution: ExecutionMode::Sandbox,
            write_isolation: None,
            isolation: None,
        }
    }

    async fn until(
        &self,
        run: &str,
        predicate: impl Fn(&OrchestrationRunView) -> bool,
    ) -> TestResult<OrchestrationRunView> {
        self.wait_for(run, "workflow state", || async {
            let view = self.db.get_run_view(run).await?;
            Ok(predicate(&view).then_some(view))
        })
        .await
    }

    async fn wait_for<T>(
        &self,
        run: &str,
        checkpoint: &str,
        poll: impl AsyncFn() -> Result<Option<T>, AppError>,
    ) -> TestResult<T> {
        match timeout(CHECKPOINT_TIMEOUT, async {
            loop {
                if let Some(value) = poll().await? {
                    return Ok::<_, AppError>(value);
                }
                sleep(Duration::from_millis(15)).await;
            }
        })
        .await
        {
            Ok(view) => Ok(view?),
            Err(error) => {
                Err(format!("{checkpoint}: {error}: {}", self.diagnostics(run).await).into())
            }
        }
    }

    async fn diagnostics(&self, run: &str) -> Value {
        match timeout(DIAGNOSTICS_TIMEOUT, self.read_diagnostics(run)).await {
            Ok(Ok(value)) => value,
            Ok(Err(error)) => json!({"diagnosticsError": error.to_string()}),
            Err(_) => json!({"diagnosticsError": "timed out"}),
        }
    }

    async fn read_diagnostics(&self, run: &str) -> TestResult<Value> {
        let view = self.db.get_run_view(run).await?;
        let mut findings = Vec::new();
        let rows = self.db.card_worktrees(run).await?;
        for row in &rows {
            for finding in self.db.harvest_findings(&row.id).await? {
                findings.push(json!({
                    "card_worktree_id": row.id,
                    "check_id": finding.check_id,
                    "path": finding.path,
                    "detail_json": finding.detail,
                    "resolution": finding.resolution,
                }));
            }
        }
        let cards: Vec<_> = rows
            .iter()
            .map(|row| json!({"id": row.id, "state": format!("{:?}", row.state), "attempt": row.attempt}))
            .collect();
        Ok(json!({"view": view, "card_worktrees": cards, "harvest_findings": findings}))
    }

    #[cfg(feature = "mod-isolation")]
    async fn completed(&self, run: &str) -> TestResult<OrchestrationRunView> {
        let view = self
            .until(run, |v| {
                matches!(
                    v.state,
                    OrchestrationState::Completed
                        | OrchestrationState::AwaitingDecision
                        | OrchestrationState::Failed
                        | OrchestrationState::Cancelled
                )
            })
            .await?;
        if view.state != OrchestrationState::Completed {
            return Err(format!("Expected completion: {}", self.diagnostics(run).await).into());
        }
        Ok(view)
    }

    #[cfg(all(feature = "mod-isolation", feature = "mod-gates"))]
    async fn accept_added_file(
        &self,
        engine: &OrchestratorEngine,
        run: &str,
        path: &str,
    ) -> TestResult {
        let view = self
            .until(run, |v| v.state == OrchestrationState::AwaitingDecision)
            .await?;
        let pending = require(
            view.decisions
                .iter()
                .find(|d| d.state == DecisionState::Pending),
        )?;
        assert_eq!(
            pending.kind,
            DecisionKind::HarvestFindings,
            "{}",
            self.diagnostics(run).await
        );
        let row = require(
            self.db
                .card_worktrees(run)
                .await?
                .into_iter()
                .find(|row| pending.task_card_id.as_ref() == Some(&row.task_card_id)),
        )?;
        let findings = self.db.harvest_findings(&row.id).await?;
        assert_eq!(findings.len(), 1, "{findings:?}");
        let finding = &findings[0];
        assert_eq!(finding.check_id, "write_scope");
        assert_eq!(finding.path.as_deref(), Some(path));
        assert_eq!(finding.class, "risk");
        assert_eq!(finding.resolution, "open");

        let config = self.config()?;
        let mut req = decision(&view, DecisionChoiceKind::AcceptFindings)?;
        let challenge = require(
            engine
                .decide_as(desktop_owner(), Some(config.clone()), req.clone())
                .await
                .err(),
        )?;
        assert_eq!(challenge.code, ErrorCode::ConfirmationRequired);
        let detail = require(challenge.detail)?;
        assert_eq!(detail["reason"], "harvest_findings");
        assert_eq!(detail["harvest"]["approvedOutOfScopePaths"], json!([path]));
        req.confirm = Some(serde_json::from_value(detail)?);
        engine.decide_as(desktop_owner(), Some(config), req).await?;
        assert_eq!(
            self.db.harvest_findings(&row.id).await?[0].resolution,
            "accepted"
        );
        Ok(())
    }
}

#[cfg(feature = "mod-isolation")]
#[tokio::test]
async fn card_worktrees_inherit_and_archive_full_diff_then_reconcile_orphans() -> TestResult {
    use arr_kernel::storage::repo::card_worktrees::State;

    let mut lab = Lab::new().await?;
    lab.codex()?;
    let first = "a".repeat(96 * 1024) + "\n";
    let events = include_str!("fixtures/orch_scripts/codex.jsonl");
    fs::write(lab.script.join("codex.1.jsonl"), events)?;
    fs::write(lab.script.join("large.txt"), &first)?;
    fs::write(
        lab.script.join("codex.1.ops"),
        "write\tsource.txt\tlarge.txt\n",
    )?;
    fs::write(
        lab.script.join("codex.2.ops"),
        "expect\tsource.txt\tlarge.txt\nwrite\tsource.txt\tupdated.txt\n",
    )?;
    let mut a = node("a", WorkflowNodeKind::Execute, Some("codex"));
    a.write_permission = WriteScope::SandboxWrite;
    let mut b = node("b", WorkflowNodeKind::Execute, Some("codex"));
    b.write_permission = WriteScope::SandboxWrite;
    let spec = lab
        .db
        .save_workflow_template(template("inherit", vec![a, b], vec![edge("a", "b", None)]))
        .await?;
    let engine = lab.engine()?;
    let mut req = lab.request(&spec.id);
    req.refs = vec!["source.txt".into()];
    let run = engine.start(lab.config()?, req).await?;
    let done = lab
        .until(&run.run_id, |view| {
            matches!(
                view.state,
                OrchestrationState::Completed | OrchestrationState::AwaitingDecision
            )
        })
        .await?;
    assert_eq!(
        done.state,
        OrchestrationState::Completed,
        "{:?}",
        done.error_message
    );
    assert_eq!(
        done.isolation,
        Some(json!({"mode": "worktree", "repoKind": "git"}))
    );
    assert_eq!(done.task_cards[1].depends_on, ["TC-01"]);
    let rows = lab.db.card_worktrees(&run.run_id).await?;
    assert_eq!(rows.len(), 2);
    for (i, row) in rows.iter().enumerate() {
        let key = format!("TC-{:02}", i + 1);
        assert_eq!(row.state, State::MergedToRun);
        assert!(row.discarded_at.is_some());
        assert_eq!(
            Path::new(&row.path),
            lab.paths
                .data_dir
                .join("wt")
                .join(&run.run_id[..8])
                .join(format!("{key}-a1"))
        );
        assert!(!Path::new(&row.path).exists());
        assert_eq!(
            row.harvest_ref.as_deref(),
            Some(format!("refs/kordox/cards/{}/{key}/a1", run.run_id).as_str())
        );
        assert!(row.integrity["git"]["refs"].is_object());
    }
    let patch = lab
        .paths
        .data_dir
        .join("sandboxes")
        .join(&run.run_id)
        .join("TC-01/a1/diff.patch");
    let patch = fs::read_to_string(patch)?;
    assert!(patch.len() > 96 * 1024 && patch.contains(&first));
    let integration = lab.paths.data_dir.join("worktrees").join(&run.run_id);
    assert_eq!(
        fs::read_to_string(integration.join("source.txt"))?,
        "updated\n"
    );
    assert_eq!(
        fs::read_to_string(lab.project.join("source.txt"))?,
        "seed\n"
    );
    engine.shutdown().await;

    let orphan_parent = lab.paths.data_dir.join("wt/deadbeef");
    fs::create_dir(&orphan_parent)?;
    let orphan = orphan_parent.join("TC-77-a1");
    run_git(
        &lab.project,
        &[
            "worktree",
            "add",
            "--detach",
            "--lock",
            require(orphan.to_str())?,
            "HEAD",
        ],
    )?;
    let external = lab._dir.path().join("unmanaged");
    run_git(
        &lab.project,
        &[
            "worktree",
            "add",
            "--detach",
            "--lock",
            require(external.to_str())?,
            "HEAD",
        ],
    )?;
    let kernel = lab.kernel()?;
    RunService::new(&lab.paths, |_| {})
        .with_kernel(&kernel)
        .reconcile_card_worktrees(&lab.db)
        .await?;
    assert!(!orphan.exists());
    assert!(external.is_dir() && integration.is_dir());
    let manager = WorktreeManager::new(&lab.paths.data_dir).with_exec(exec::services());
    let mut discard = ProjectWorktreeDiscardReq {
        worktree_id: run.run_id,
        confirm: None,
    };
    let challenge = require(manager.discard(&lab.db, discard.clone()).await.err())?;
    assert_eq!(challenge.code, ErrorCode::ConfirmationRequired);
    let challenge = require(challenge.detail)?;
    discard.confirm = Some(serde_json::from_value(json!({
        "reason": challenge["reason"], "digest": challenge["digest"],
    }))?);
    manager.discard(&lab.db, discard).await?;
    assert!(!integration.exists() && external.is_dir());
    Ok(())
}

#[cfg(feature = "mod-isolation")]
#[tokio::test]
async fn conflict_stop_retains_card_worktree_until_24h() -> TestResult {
    conflict_fixture(false).await
}

#[cfg(feature = "mod-isolation")]
#[tokio::test]
async fn resume_replays_conflict_recorded_before_step_failure_checkpoint() -> TestResult {
    conflict_fixture(true).await
}

#[cfg(feature = "mod-isolation")]
async fn conflict_fixture(interrupt_checkpoint: bool) -> TestResult {
    use arr_kernel::storage::repo::card_worktrees::State;
    let mut lab = Lab::new().await?;
    lab.codex()?;
    let events = include_str!("fixtures/orch_scripts/codex.jsonl");
    fs::write(lab.script.join("codex.1.jsonl"), events)?;
    fs::write(lab.script.join("first.txt"), "first\n")?;
    for (n, file) in [(1, "first.txt"), (2, "updated.txt")] {
        fs::write(
            lab.script.join(format!("codex.{n}.ops")),
            format!("wait\trelease\nwrite\tsource.txt\t{file}\n"),
        )?;
    }
    let mut a = node("a", WorkflowNodeKind::Execute, Some("codex"));
    a.write_permission = WriteScope::SandboxWrite;
    let mut b = node("b", WorkflowNodeKind::Execute, Some("codex"));
    b.write_permission = WriteScope::SandboxWrite;
    let spec = lab
        .db
        .save_workflow_template(template("conflict", vec![a, b], vec![]))
        .await?;
    let mut engine = lab.engine()?;
    let mut req = lab.request(&spec.id);
    req.refs = vec!["source.txt".into()];
    let sql = rusqlite::Connection::open(&lab.paths.db_path)?;
    if interrupt_checkpoint {
        sql.execute_batch(
            "CREATE TRIGGER interrupt_conflict_checkpoint BEFORE UPDATE ON orchestration_steps
             WHEN OLD.kind='execution' AND NEW.state='failed'
             BEGIN SELECT RAISE(ABORT, 'interrupt before step failure checkpoint'); END;",
        )?;
    }
    let run = engine.start(lab.config()?, req).await?;
    lab.wait_for(&run.run_id, "both conflict drivers started", || async {
        Ok(fs::read_to_string(lab.script.join("calls.log"))
            .is_ok_and(|calls| calls.lines().count() == 2)
            .then_some(()))
    })
    .await?;
    fs::write(lab.script.join("release"), "")?;
    if interrupt_checkpoint {
        let conflict = lab
            .wait_for(&run.run_id, "persisted integration conflict", || async {
                let rows = lab.db.card_worktrees(&run.run_id).await?;
                Ok(rows.into_iter().find(|row| row.state == State::Failed))
            })
            .await?;
        assert!(conflict.integrity["integrationConflict"].is_string());
        engine.shutdown().await;
        let uncheckpointed = lab.db.get_run_view(&run.run_id).await?;
        assert_eq!(uncheckpointed.state, OrchestrationState::Execution);
        assert!(uncheckpointed
            .steps
            .iter()
            .any(
                |step| step.task_card_id.as_ref() == Some(&conflict.task_card_id)
                    && step.state == StepState::Done
            ));
        sql.execute_batch("DROP TRIGGER interrupt_conflict_checkpoint")?;
        lab.db = Storage::init(&lab.paths)?;
        engine = lab.engine()?;
        let interrupted = lab.db.get_run_view(&run.run_id).await?;
        assert_eq!(
            interrupted.decisions.last().map(|d| d.kind),
            Some(DecisionKind::AppRestarted)
        );
        engine
            .decide_as(
                desktop_owner(),
                Some(lab.config()?),
                decision(&interrupted, DecisionChoiceKind::Resume)?,
            )
            .await?;
    }
    let paused = lab
        .until(&run.run_id, |view| {
            matches!(
                view.state,
                OrchestrationState::Completed | OrchestrationState::AwaitingDecision
            )
        })
        .await?;
    assert_eq!(paused.state, OrchestrationState::AwaitingDecision);
    assert_eq!(paused.error_code.as_deref(), Some("MERGE_CONFLICT"));
    assert!(paused
        .decisions
        .iter()
        .any(|decision| decision.state == DecisionState::Pending
            && decision.kind == DecisionKind::StepFailure));
    let integration = lab.paths.data_dir.join("worktrees").join(&run.run_id);
    assert!(git_stdout(&integration, &["status", "--porcelain"])?.is_empty());
    assert_eq!(
        fs::read_to_string(lab.project.join("source.txt"))?,
        "seed\n"
    );
    let row = require(
        lab.db
            .card_worktrees(&run.run_id)
            .await?
            .into_iter()
            .find(|row| row.state == State::Failed),
    )?;
    let worktree = Path::new(&row.path);
    assert!(worktree.is_dir());
    let stopped = engine
        .decide_as(
            desktop_owner(),
            Some(lab.config()?),
            decision(&paused, DecisionChoiceKind::Stop)?,
        )
        .await?;
    assert_eq!(stopped.state, OrchestrationState::Cancelled);
    engine.shutdown().await;
    assert!(worktree.is_dir());

    let service = RunService::new(&lab.paths, |_| {}).with_kernel(&lab.kernel()?);
    let day = 24 * 60 * 60 * 1000;
    let now = i64::try_from(std::time::UNIX_EPOCH.elapsed()?.as_millis())?;
    for (timestamp, retained) in [(now - day + 60_000, true), (now - day - 60_000, false)] {
        sql.execute(
            "UPDATE card_worktrees SET updated_at=?2 WHERE id=?1",
            rusqlite::params![row.id, timestamp],
        )?;
        service.reconcile_card_worktrees(&lab.db).await?;
        assert_eq!(worktree.is_dir(), retained);
        let current = require(
            lab.db
                .card_worktrees(&run.run_id)
                .await?
                .into_iter()
                .find(|r| r.id == row.id),
        )?;
        assert_eq!(
            current.state,
            if retained {
                State::Failed
            } else {
                State::Discarded
            }
        );
        assert_eq!(current.discarded_at.is_none(), retained);
    }
    Ok(())
}

#[cfg(feature = "mod-isolation")]
#[tokio::test]
async fn startup_prunes_only_managed_orphan_registrations() -> TestResult {
    let mut lab = Lab::new().await?;
    lab.codex()?;
    let managed = lab.paths.data_dir.join("wt/deadbeef");
    fs::create_dir_all(&managed)?;
    let orphan = managed.join("TC-77-a1");
    let stale_orphan = managed.join("TC-78-a1");
    let external = lab._dir.path().join("external");
    let managed_before_repair = managed.join("TC-79-a1");
    let mut admins = Vec::new();
    for checkout in [&orphan, &stale_orphan, &external, &managed_before_repair] {
        run_git(
            &lab.project,
            &[
                "worktree",
                "add",
                "--detach",
                require(checkout.to_str())?,
                "HEAD",
            ],
        )?;
        let admin = git_stdout(checkout, &["rev-parse", "--absolute-git-dir"])?;
        let admin = PathBuf::from(std::str::from_utf8(&admin)?.trim());
        fs::OpenOptions::new()
            .write(true)
            .open(admin.join("gitdir"))?
            .set_times(
                fs::FileTimes::new().set_modified(std::time::UNIX_EPOCH + Duration::from_secs(1)),
            )?;
        admins.push(admin);
    }
    fs::rename(&stale_orphan, lab._dir.path().join("moved-managed"))?;
    fs::rename(&external, lab._dir.path().join("moved-external"))?;
    let repaired = lab._dir.path().join("repaired-external");
    fs::rename(&managed_before_repair, &repaired)?;
    run_git(
        &lab.project,
        &["worktree", "repair", require(repaired.to_str())?],
    )?;
    let repaired_pointer = fs::read(admins[3].join("gitdir"))?;
    let repaired_head = git_stdout(&repaired, &["rev-parse", "HEAD"])?;
    let pointer = fs::read(admins[2].join("gitdir"))?;
    RunService::new(&lab.paths, |_| {})
        .with_kernel(&lab.kernel()?)
        .reconcile_card_worktrees(&lab.db)
        .await?;
    assert!(!orphan.exists());
    assert!(!admins[0].exists() && !admins[1].exists());
    assert_eq!(fs::read(admins[2].join("gitdir"))?, pointer);
    assert!(admins[2].join("HEAD").is_file());
    assert_eq!(fs::read(admins[3].join("gitdir"))?, repaired_pointer);
    assert_eq!(
        git_stdout(&repaired, &["rev-parse", "HEAD"])?,
        repaired_head
    );
    Ok(())
}

#[cfg(feature = "mod-isolation")]
#[tokio::test]
async fn startup_preserves_failed_card_of_linked_project() -> TestResult {
    use arr_kernel::storage::repo::card_worktrees::State;
    let mut lab = Lab::new().await?;
    lab.codex()?;
    let primary = lab.project.clone();
    let linked = lab._dir.path().join("linked");
    run_git(
        &primary,
        &[
            "worktree",
            "add",
            "--detach",
            require(linked.to_str())?,
            "HEAD",
        ],
    )?;
    let project_b = lab
        .db
        .create_project("Linked B".into(), require(linked.to_str())?.into())
        .await?;
    rusqlite::Connection::open(&lab.paths.db_path)?.execute(
        "INSERT INTO verify_detected_preferences(project_id, skip) VALUES (?1,1)",
        [&project_b.id],
    )?;
    assert_ne!(lab.project_id, project_b.id);
    lab.project = linked;
    lab.session = lab
        .db
        .create_session(&project_b.id, "Linked run".into())
        .await?
        .id;
    let mut writer = node("write", WorkflowNodeKind::Execute, Some("codex"));
    writer.write_permission = WriteScope::SandboxWrite;
    let spec = lab
        .db
        .save_workflow_template(template("linked", vec![writer], vec![]))
        .await?;
    let engine = lab.engine()?;
    let run = engine.start(lab.config()?, lab.request(&spec.id)).await?;
    let paused = lab
        .until(&run.run_id, |v| {
            v.state == OrchestrationState::AwaitingDecision
        })
        .await?;
    assert_eq!(paused.project_id, project_b.id);
    let row = require(lab.db.card_worktrees(&run.run_id).await?.into_iter().next())?;
    assert_eq!(row.state, State::Failed);
    engine
        .decide_as(
            desktop_owner(),
            Some(lab.config()?),
            decision(&paused, DecisionChoiceKind::Stop)?,
        )
        .await?;
    engine.shutdown().await;
    assert!(Path::new(&row.path).is_dir());
    assert!(
        String::from_utf8(git_stdout(&primary, &["worktree", "list", "--porcelain"])?)?.contains(
            require(
                Path::new(&row.path)
                    .file_name()
                    .and_then(|name| name.to_str())
            )?
        )
    );
    RunService::new(&lab.paths, |_| {})
        .with_kernel(&lab.kernel()?)
        .reconcile_card_worktrees(&lab.db)
        .await?;
    assert!(Path::new(&row.path).is_dir());
    let row = require(lab.db.card_worktrees(&run.run_id).await?.into_iter().next())?;
    assert_eq!(row.state, State::Failed);
    assert!(row.discarded_at.is_none());
    Ok(())
}

#[tokio::test]
async fn git_writes_cannot_silently_use_the_seed_sandbox_without_isolation_module() -> TestResult {
    let mut lab = Lab::new().await?;
    lab.codex()?;
    let mut writer = node("write", WorkflowNodeKind::Execute, Some("codex"));
    writer.write_permission = WriteScope::SandboxWrite;
    let spec = lab
        .db
        .save_workflow_template(template("requires-isolation", vec![writer], vec![]))
        .await?;
    let engine = lab.engine_without_isolation(lab.db.clone());
    let error = require(
        engine
            .start(lab.config()?, lab.request(&spec.id))
            .await
            .err(),
    )?;
    assert_eq!(error.code, ErrorCode::ExecutionModeForbidden);
    assert!(lab.db.active_runs().await?.is_empty());
    assert!(!lab.script.join("calls.log").exists());
    engine.shutdown().await;
    Ok(())
}

#[cfg(feature = "mod-isolation")]
#[tokio::test]
async fn git_run_interrupted_before_provisioning_cannot_resume_as_non_git() -> TestResult {
    let mut lab = Lab::new().await?;
    lab.codex()?;
    let mut writer = node("write", WorkflowNodeKind::Execute, Some("codex"));
    writer.write_permission = WriteScope::SandboxWrite;
    let spec = lab
        .db
        .save_workflow_template(template("unprovisioned", vec![writer], vec![]))
        .await?;
    let sql = rusqlite::Connection::open(&lab.paths.db_path)?;
    sql.execute_batch(
        "CREATE TRIGGER interrupt_before_provision BEFORE INSERT ON orchestration_steps
         BEGIN SELECT RAISE(ABORT, 'interrupted before provisioning'); END;",
    )?;
    let engine = lab.engine()?;
    let run = engine.start(lab.config()?, lab.request(&spec.id)).await?;
    engine.shutdown().await;
    sql.execute_batch("DROP TRIGGER interrupt_before_provision")?;
    let before = lab.db.get_run_view(&run.run_id).await?;
    assert_eq!(
        before.isolation,
        Some(json!({"mode":"worktree", "repoKind":"git"}))
    );
    assert!(before.steps.is_empty());
    assert!(lab.db.card_worktrees(&run.run_id).await?.is_empty());
    assert!(WorktreeManager::new(&lab.paths.data_dir)
        .list(&lab.db, lab.project_id.clone())
        .await?
        .is_empty());
    fs::rename(lab.project.join(".git"), lab.project.join(".saved-git"))?;
    lab.db = Storage::init(&lab.paths)?;
    let paused = lab.db.get_run_view(&run.run_id).await?;
    let engine = lab.engine()?;
    let error = require(
        engine
            .decide_as(
                desktop_owner(),
                Some(lab.config()?),
                decision(&paused, DecisionChoiceKind::Resume)?,
            )
            .await
            .err(),
    )?;
    assert_eq!(error.code, ErrorCode::WorktreeProvisionFailed);
    let after = lab.db.get_run_view(&run.run_id).await?;
    assert_eq!(after.state, OrchestrationState::AwaitingDecision);
    assert!(after.steps.is_empty());
    assert!(!lab.script.join("calls.log").exists());
    engine.shutdown().await;
    Ok(())
}

#[cfg(feature = "mod-isolation")]
#[tokio::test]
async fn untagged_worktree_run_with_no_checkouts_cannot_resume_after_git_loss() -> TestResult {
    let mut lab = Lab::new().await?;
    lab.codex()?;
    let mut writer = node("write", WorkflowNodeKind::Execute, Some("codex"));
    writer.write_permission = WriteScope::SandboxWrite;
    let spec = lab
        .db
        .save_workflow_template(template("old-worktree", vec![writer], vec![]))
        .await?;
    let config = lab.config()?;
    let run = arr_kernel::ids::new_id();
    let turn = lab
        .db
        .append_turn(
            &lab.session,
            "Interrupted writer".into(),
            vec!["source.txt".into()],
        )
        .await?;
    let sql = rusqlite::Connection::open(&lab.paths.db_path)?;
    sql.execute(
        "INSERT INTO orchestration_runs
         (id, project_id, session_id, turn_id, state, route_mode, execution_mode, pins_json,
          review_json, aliases_revision, created_at, updated_at, isolation_json)
         VALUES (?1, ?2, ?3, ?4, 'planning', 'auto', 'sandbox', ?5, ?6, ?7, 0, 0, '{\"mode\":\"worktree\"}')",
        rusqlite::params![
            run, lab.project_id, lab.session, turn.id,
            json!({"workflowId": spec.id, "workflow": spec}).to_string(),
            serde_json::to_string(&ReviewConfig::default())?, config.revision,
        ],
    )?;
    drop(sql);
    fs::rename(lab.project.join(".git"), lab.project.join(".saved-git"))?;
    lab.db = Storage::init(&lab.paths)?;
    let paused = lab.db.get_run_view(&run).await?;
    assert_eq!(paused.isolation, Some(json!({"mode":"worktree"})));
    assert!(paused.steps.is_empty());
    assert_eq!(
        rusqlite::Connection::open(&lab.paths.db_path)?.query_row(
            "SELECT COUNT(*) FROM project_worktrees WHERE run_id=?1",
            [&run],
            |row| row.get::<_, u32>(0),
        )?,
        0
    );
    assert!(lab.db.card_worktrees(&run).await?.is_empty());
    let engine = lab.engine()?;
    let result = engine
        .decide_as(
            desktop_owner(),
            Some(config),
            decision(&paused, DecisionChoiceKind::Resume)?,
        )
        .await;
    engine.shutdown().await;
    assert_eq!(
        require(result.err())?.code,
        ErrorCode::WorktreeProvisionFailed
    );
    let after = lab.db.get_run_view(&run).await?;
    assert_eq!(after.state, OrchestrationState::AwaitingDecision);
    assert!(after.steps.is_empty());
    assert!(!lab.script.join("calls.log").exists());
    Ok(())
}

#[cfg(feature = "mod-isolation")]
fn builtin_fixture(lab: &mut Lab, summary: &str) -> TestResult {
    lab.codex()?;
    let mut caps = ExeCaps::default();
    caps.sandbox.declared = Some(serde_json::from_value(json!({"kind": "wrappable"}))?);
    caps.sandbox.verified = Some(serde_json::from_value(json!({
        "via": "probe:local", "at": 1, "probeVersion": ExeCaps::PROBE_VERSION
    }))?);
    rusqlite::Connection::open(&lab.paths.db_path)?.execute(
        "INSERT INTO exe_caps(executable_id,device_id,caps_json,probe_version,verified_via,verified_at)
         VALUES ('agy','local',?1,?2,'probe:local',1)",
        rusqlite::params![serde_json::to_string(&caps)?, ExeCaps::PROBE_VERSION],
    )?;
    let agy = &mut lab.base["executables"]["agy"];
    agy["enabled"] = json!(true);
    agy["command"] = json!(fake_cli()?);
    agy["supportsProviders"] = json!(["google", "anthropic"]);
    agy["env"] = json!({"inherit":true,"set":{"ARR_FAKE_SCENARIO":lab.script}});
    lab.base["aliases"]["opus"]["executable"] = json!("agy");
    lab.base["aliases"]["opus"]["efforts"]["high"] =
        json!({"cliModel":"claude","verified":"live","verifiedVia":"node:local"});
    lab.base["roles"]["claude"]["nodes"] = json!(["local"]);
    lab.base["roles"]["claude"]["default"]["node"] = json!("local");
    lab.base["nodes"]["local"]["providers"] = json!(["google", "openai", "anthropic"]);
    for (name, response) in [
        (
            "claude.1",
            include_str!("fixtures/orch_scripts/proposal.md"),
        ),
        (
            "gemini.1",
            include_str!("fixtures/orch_scripts/proposal.md"),
        ),
        (
            "claude.2",
            include_str!("fixtures/orch_scripts/synthesis.md"),
        ),
        ("controller.1", summary),
    ] {
        let result = json!({"event":"result","result":{"status":"SUCCESS","response":response}});
        fs::write(
            lab.script.join(format!("{name}.jsonl")),
            format!("{result}\n"),
        )?;
    }
    fs::copy(
        lab.script.join("codex.2.jsonl"),
        lab.script.join("codex.1.jsonl"),
    )?;
    fs::copy(
        lab.script.join("codex.2.ops"),
        lab.script.join("codex.1.ops"),
    )?;
    Ok(())
}

#[cfg(all(feature = "mod-isolation", feature = "mod-gates"))]
#[tokio::test]
async fn builtin_harvest_pauses_for_all_real_gate_findings_and_accepts_with_redacted_audit(
) -> TestResult {
    use arr_kernel::storage::repo::card_worktrees::State;
    let mut lab = Lab::new().await?;
    builtin_fixture(&mut lab, "Reviewed fixture summary.")?;
    let filename_token = ["gh", "o_", "abcdef0123456789ABCDEFGHIJ"].concat();
    let content_token = ["AK", "IA", "ABCDEFGHIJKLMNOP"].concat();
    let filename = format!("{filename_token}.txt");
    fs::write(
        lab.script.join("credential.txt"),
        format!("{content_token}\n"),
    )?;
    fs::write(lab.script.join("link-target.txt"), "source.txt")?;
    fs::write(lab.script.join("codex.1.ops"), format!(
        "write\tsource.txt\tupdated.txt\nwrite\t{filename}\tcredential.txt\nwrite\tCargo.lock\tupdated.txt\nwrite\t.kordox/verify.toml\tupdated.txt\nwrite\tlocal-link\tlink-target.txt\n"
    ))?;
    let kernel = lab
        .kernel_builder()
        .with_module(Arc::new(harvest_modes::HarvestModes::Symlink))
        .build()?;
    let engine = lab.engine_with_kernel(&kernel);
    let mut request = lab.request("");
    request.workflow_id = None;
    request.refs = vec!["source.txt".into()];
    request.review = Some(ReviewConfig {
        master: false,
        ..ReviewConfig::default()
    });
    let run = engine.start(lab.config()?, request).await?;
    let paused = lab
        .until(&run.run_id, |v| {
            v.state == OrchestrationState::AwaitingDecision
        })
        .await?;
    assert_eq!(
        paused.decisions.last().map(|d| d.kind),
        Some(DecisionKind::HarvestFindings)
    );
    assert!(!paused
        .steps
        .iter()
        .any(|step| step.kind == StepKind::Summary || step.kind == StepKind::R3Review));
    let rows = lab.db.card_worktrees(&run.run_id).await?;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].state, State::Harvested);
    let findings = lab.db.harvest_findings(&rows[0].id).await?;
    assert!(findings.iter().any(|f| f.check_id == "ci_lockfile"
        && f.path.as_deref() == Some(".kordox/verify.toml")
        && f.resolution == "open"));
    for check in ["secret", "ci_lockfile", "symlink", "write_scope"] {
        assert!(findings
            .iter()
            .any(|f| f.check_id == check && f.class == "risk" && f.resolution == "open"));
    }
    assert!(findings.iter().any(|f| f.check_id == "secret"
        && f.detail["location"] == "<redacted path>"
        && f.path.as_deref() == Some("<redacted path>")));
    assert!(!lab.script.join("controller.counter").exists());
    let cfg = lab.config()?;
    let mut req = decision(&paused, DecisionChoiceKind::AcceptFindings)?;
    let challenge = require(
        engine
            .decide_as(desktop_owner(), Some(cfg.clone()), req.clone())
            .await
            .err(),
    )?;
    assert_eq!(challenge.code, ErrorCode::ConfirmationRequired);
    let gate = require(challenge.detail)?;
    assert_eq!(gate["reason"], "harvest_findings");
    assert_eq!(gate["tier"], "t3");
    req.confirm = Some(serde_json::from_value(gate)?);
    engine.decide_as(desktop_owner(), Some(cfg), req).await?;
    let done = lab.completed(&run.run_id).await?;
    assert!(done.summary_span_id.is_some());
    assert_eq!(
        lab.db.card_worktrees(&run.run_id).await?[0].state,
        State::MergedToRun
    );
    assert!(lab
        .db
        .harvest_findings(&rows[0].id)
        .await?
        .iter()
        .all(|f| f.resolution == "accepted"));
    let sql = rusqlite::Connection::open(&lab.paths.db_path)?;
    for (table, columns) in [
        ("harvest_findings", "path || detail_json"),
        ("approval_audit", "detail_json"),
    ] {
        let contains: bool = sql.query_row(
            &format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE instr({columns}, ?1)>0 OR instr({columns}, ?2)>0)"),
            [&filename_token, &content_token],
            |row| row.get(0),
        )?;
        assert!(!contains, "plaintext leaked into {table}");
    }
    let accepted: u32 = sql.query_row(
        "SELECT COUNT(*) FROM approval_audit WHERE action='harvest.findings_accepted' AND outcome='succeeded'",
        [], |row| row.get(0),
    )?;
    assert_eq!(accepted, 1);
    engine.shutdown().await;
    Ok(())
}

#[cfg(feature = "mod-isolation")]
#[tokio::test]
async fn builtin_resume_without_isolation_never_reports_a_harvested_card_complete() -> TestResult {
    use arr_kernel::storage::repo::card_worktrees::State;
    let mut lab = Lab::new().await?;
    builtin_fixture(&mut lab, "This summary must not be published.")?;
    let sql = rusqlite::Connection::open(&lab.paths.db_path)?;
    sql.execute_batch(
        "CREATE TRIGGER interrupt_before_summary BEFORE INSERT ON orchestration_steps WHEN NEW.kind='summary'
         BEGIN SELECT RAISE(ABORT, 'interrupted after harvest, before summary'); END;"
    )?;
    let engine = lab.engine()?;
    let mut request = lab.request("");
    request.workflow_id = None;
    request.refs = vec!["source.txt".into()];
    request.review = Some(ReviewConfig {
        master: false,
        ..ReviewConfig::default()
    });
    let run = engine.start(lab.config()?, request).await?;
    lab.wait_for(
        &run.run_id,
        "builtin card harvested before summary",
        || async {
            let view = lab.db.get_run_view(&run.run_id).await?;
            assert_ne!(
                view.state,
                OrchestrationState::AwaitingDecision,
                "{:?}",
                view.error_message
            );
            Ok(lab
                .db
                .card_worktrees(&run.run_id)
                .await?
                .iter()
                .any(|row| row.state == State::Harvested)
                .then_some(()))
        },
    )
    .await?;
    engine.shutdown().await;
    sql.execute_batch("DROP TRIGGER interrupt_before_summary")?;
    let checkout = lab.paths.data_dir.join("worktrees").join(&run.run_id);
    assert_eq!(
        git_stdout(&checkout, &["rev-parse", "HEAD"])?,
        git_stdout(&lab.project, &["rev-parse", "HEAD"])?
    );
    lab.db = Storage::init(&lab.paths)?;
    let paused = lab.db.get_run_view(&run.run_id).await?;
    assert_eq!(
        paused.decisions.last().map(|d| d.kind),
        Some(DecisionKind::AppRestarted)
    );
    let engine = lab.engine_without_isolation(lab.db.clone());
    let error = require(
        engine
            .decide_as(
                desktop_owner(),
                Some(lab.config()?),
                decision(&paused, DecisionChoiceKind::Resume)?,
            )
            .await
            .err(),
    )?;
    assert_eq!(error.code, ErrorCode::ExecutionModeForbidden);
    let blocked = lab.db.get_run_view(&run.run_id).await?;
    assert_eq!(blocked.state, OrchestrationState::AwaitingDecision);
    assert!(blocked.summary_span_id.is_none());
    assert!(require(lab.db.get_turn(&blocked.turn_id).await?)?
        .reply_text
        .is_none());
    assert!(!lab.script.join("controller.counter").exists());
    engine.shutdown().await;
    Ok(())
}

#[cfg(feature = "mod-isolation")]
#[tokio::test]
async fn restarted_git_write_cannot_complete_without_card_integration() -> TestResult {
    let mut lab = Lab::new().await?;
    lab.codex()?;
    fs::copy(
        lab.script.join("codex.2.jsonl"),
        lab.script.join("codex.1.jsonl"),
    )?;
    fs::copy(
        lab.script.join("codex.2.ops"),
        lab.script.join("codex.1.ops"),
    )?;
    let mut writer = node("write", WorkflowNodeKind::Execute, Some("codex"));
    writer.write_permission = WriteScope::SandboxWrite;
    let spec = lab
        .db
        .save_workflow_template(template("restart-write", vec![writer], vec![]))
        .await?;
    let engine = lab.engine()?;
    let mut request = lab.request(&spec.id);
    request.refs = vec!["source.txt".into()];
    let run = engine.start(lab.config()?, request).await?;
    lab.completed(&run.run_id).await?;
    engine.shutdown().await;

    // Recreate the durable checkpoint just after the last pass was committed,
    // before integration or the completion transaction.
    let sql = rusqlite::Connection::open(&lab.paths.db_path)?;
    sql.execute("UPDATE orchestration_runs SET state='execution', ended_at=NULL, summary_span_id=NULL WHERE id=?1", [&run.run_id])?;
    sql.execute(
        "UPDATE card_worktrees SET state='harvested', discarded_at=NULL WHERE run_id=?1",
        [&run.run_id],
    )?;
    let reopened = Storage::init(&lab.paths)?;
    let paused = reopened.get_run_view(&run.run_id).await?;
    assert_eq!(
        paused.decisions.last().map(|d| d.kind),
        Some(DecisionKind::AppRestarted)
    );
    let engine = lab.engine_without_isolation(reopened.clone());
    let error = require(
        engine
            .decide_as(
                desktop_owner(),
                Some(lab.config()?),
                decision(&paused, DecisionChoiceKind::Resume)?,
            )
            .await
            .err(),
    )?;
    assert_eq!(error.code, ErrorCode::ExecutionModeForbidden);
    assert_eq!(
        reopened.get_run_view(&run.run_id).await?.state,
        OrchestrationState::AwaitingDecision
    );
    assert_eq!(
        require(
            reopened
                .card_worktrees(&run.run_id)
                .await?
                .into_iter()
                .next()
        )?
        .state,
        arr_kernel::storage::repo::card_worktrees::State::Harvested
    );
    engine.shutdown().await;

    sql.execute(
        "UPDATE card_worktrees SET state='merged_to_run' WHERE run_id=?1",
        [&run.run_id],
    )?;
    sql.execute("UPDATE orchestration_runs SET event_authority='none', engine=NULL, events_schema=0, pins_json=json_set(pins_json,'$.workflowProgress.latest[0]',NULL) WHERE id=?1", [&run.run_id])?;
    let reopened = Storage::init(&lab.paths)?;
    let engine = lab.engine_without_isolation(reopened.clone());
    let pending = reopened.get_run_view(&run.run_id).await?;
    let error = require(
        engine
            .decide_as(
                desktop_owner(),
                Some(lab.config()?),
                decision(&pending, DecisionChoiceKind::Resume)?,
            )
            .await
            .err(),
    )?;
    assert_eq!(error.code, ErrorCode::ExecutionModeForbidden);
    assert_eq!(
        reopened.get_run_view(&run.run_id).await?.state,
        OrchestrationState::AwaitingDecision
    );
    engine.shutdown().await;
    Ok(())
}

#[cfg(feature = "mod-isolation")]
#[tokio::test]
async fn replan_resets_integration_and_does_not_inherit_invalidated_card_files() -> TestResult {
    interrupted_replan_fixture(false).await
}

#[cfg(feature = "mod-isolation")]
#[tokio::test]
async fn stop_after_interrupted_replan_resets_branch_and_invalidates_outputs() -> TestResult {
    interrupted_replan_fixture(true).await
}

#[cfg(feature = "mod-isolation")]
async fn interrupted_replan_fixture(stop: bool) -> TestResult {
    use arr_kernel::storage::repo::card_worktrees::State;
    use WorkflowNodeKind::{Execute, Proposal, Review};
    let mut lab = Lab::new().await?;
    lab.codex()?;
    lab.driver("custom-plan", "Implementation plan\n", false)
        .await?;
    lab.driver(
        "custom-review",
        include_str!("fixtures/orch_scripts/r3-return.md"),
        false,
    )
    .await?;
    for n in 1..=4 {
        fs::write(
            lab.script.join(format!("codex.{n}.jsonl")),
            include_str!("fixtures/orch_scripts/codex.jsonl"),
        )?;
    }
    for (n, ops) in [
        (1, "write\tobsolete.txt\tupdated.txt\n"),
        (2, "expect\tobsolete.txt\tupdated.txt\n"),
        (3, "write\tsource.txt\tupdated.txt\n"),
        (4, "expect\tsource.txt\tupdated.txt\nwait\trelease-b\n"),
    ] {
        fs::write(lab.script.join(format!("codex.{n}.ops")), ops)?;
    }
    let writer = |id| {
        let mut n = node(id, Execute, Some("codex"));
        n.write_permission = WriteScope::SandboxWrite;
        n
    };
    let mut spec = template(
        "replan-write",
        vec![
            node("plan", Proposal, Some("custom-plan")),
            writer("a"),
            writer("b"),
            node("review", Review, Some("custom-review")),
        ],
        vec![
            edge("plan", "a", None),
            edge("a", "b", None),
            edge("b", "review", None),
        ],
    );
    spec.gates.push(ReviewGateSpec {
        id: "r3".into(),
        label: "Review B".into(),
        review_node_id: "review".into(),
        target_node_id: "b".into(),
        max_rounds: 1,
        on_exhausted: ReviewGateExhaustion::HaltForUser,
        gate_kind: None,
        risk_ack: None,
    });
    let spec = lab.db.save_workflow_template(spec).await?;
    let config = lab.config()?;
    let engine = lab.engine()?;
    let mut request = lab.request(&spec.id);
    request.refs = vec!["source.txt".into()];
    let run = engine.start(config.clone(), request).await?;
    #[cfg(feature = "mod-gates")]
    lab.accept_added_file(&engine, &run.run_id, "obsolete.txt")
        .await?;
    let paused = lab
        .until(&run.run_id, |v| {
            v.state == OrchestrationState::AwaitingDecision
        })
        .await?;
    assert_eq!(paused.task_cards[0].exec_state, CardExecState::Passed);
    assert_eq!(
        paused.decisions.last().map(|d| d.kind),
        Some(DecisionKind::D4PlanDispute)
    );
    let checkout = lab.paths.data_dir.join("worktrees").join(&run.run_id);
    let base = git_stdout(&lab.project, &["rev-parse", "HEAD"])?;
    assert!(checkout.join("obsolete.txt").is_file());
    assert!(paused.task_cards[0]
        .outputs
        .iter()
        .any(|o| o.rel_path == "obsolete.txt"));
    fs::write(
        lab.script.join("custom-review.txt"),
        include_str!("fixtures/orch_scripts/pass.md"),
    )?;
    // Interrupt between the committed Replan and the cleanup checkpoint.
    let sql = rusqlite::Connection::open(&lab.paths.db_path)?;
    sql.execute_batch(
        "CREATE TRIGGER interrupt_replan_reset BEFORE DELETE ON sandbox_outputs
         BEGIN SELECT RAISE(ABORT, 'interrupted reset fixture'); END;",
    )?;
    engine
        .decide_as(
            desktop_owner(),
            Some(config.clone()),
            decision(&paused, DecisionChoiceKind::Replan)?,
        )
        .await?;
    engine.shutdown().await;
    let reset_pending: bool = sql.query_row(
        "SELECT json_extract(pins_json,'$.workflowProgress.integration_reset_pending')
         FROM orchestration_runs WHERE id=?1",
        [&run.run_id],
        |row| row.get(0),
    )?;
    assert!(reset_pending);
    assert_ne!(git_stdout(&checkout, &["rev-parse", "HEAD"])?, base);
    assert!(checkout.join("obsolete.txt").is_file());
    assert!(lab
        .db
        .card_worktrees(&run.run_id)
        .await?
        .iter()
        .all(|row| row.attempt == 1));
    sql.execute_batch("DROP TRIGGER interrupt_replan_reset")?;

    lab.db = Storage::init(&lab.paths)?;
    let engine = lab.engine()?;
    let interrupted = lab.db.get_run_view(&run.run_id).await?;
    if stop {
        let stopped = engine
            .decide_as(
                desktop_owner(),
                None,
                decision(&interrupted, DecisionChoiceKind::Stop)?,
            )
            .await?;
        assert_eq!(stopped.state, OrchestrationState::Cancelled);
        assert_eq!(git_stdout(&checkout, &["rev-parse", "HEAD"])?, base);
        assert!(!checkout.join("obsolete.txt").exists());
        assert!(stopped
            .task_cards
            .iter()
            .all(|card| card.outputs.is_empty()));
        let selection = SandboxMergePreviewReq {
            run_id: run.run_id.clone(),
            task_card_id: paused.task_cards[0].id.clone(),
            attempt: Some(1),
            target_worktree_id: None,
        };
        let store = || {
            arrangement_studio::sandbox::FilesystemSandboxStore::new(&lab.paths)
                .with_exec(exec::services())
        };
        let preview_error = require(
            store()
                .merge_preview(&lab.db, selection.clone())
                .await
                .err(),
        )?;
        assert_eq!(preview_error.code, ErrorCode::NotFound);
        let dummy_digest = "0".repeat(64);
        let merge = SandboxMergeReq {
            run_id: selection.run_id,
            task_card_id: selection.task_card_id,
            attempt: selection.attempt,
            target_worktree_id: selection.target_worktree_id,
            expected_outputs_digest: dummy_digest.clone(),
            expected_target_head: std::str::from_utf8(&base)?.trim().into(),
            expected_target_state: dummy_digest.clone(),
            idempotency_key: arr_kernel::ids::new_id(),
            confirm: serde_json::from_value(json!({
                "reason": ConfirmReason::SandboxMerge,
                "digest": dummy_digest,
            }))?,
            approved_out_of_scope_paths: vec![],
            allow_remerge: false,
        };
        let merge_error = require(
            store()
                .merge_outputs(&lab.db, &lab.locks, merge)
                .await
                .err(),
        )?;
        assert_eq!(merge_error.code, ErrorCode::NotFound);
        assert!(!lab.project.join("obsolete.txt").exists());
        engine.shutdown().await;
        return Ok(());
    }
    engine
        .decide_as(
            desktop_owner(),
            Some(config),
            decision(&interrupted, DecisionChoiceKind::Resume)?,
        )
        .await?;

    let b = lab
        .wait_for(&run.run_id, "replanned second card executing", || async {
            let rows = lab.db.card_worktrees(&run.run_id).await?;
            Ok(rows.into_iter().find(|row| {
                row.task_card_id == paused.task_cards[1].id
                    && row.attempt == 2
                    && row.state == State::Executing
            }))
        })
        .await?;
    assert!(!Path::new(&b.path).join("obsolete.txt").exists());
    assert!(!checkout.join("obsolete.txt").exists());
    assert_eq!(git_stdout(&checkout, &["rev-parse", "HEAD^"])?, base);
    fs::write(lab.script.join("release-b"), "")?;
    let done = lab.completed(&run.run_id).await?;
    assert_eq!(done.replan_count, 1);
    assert!(!checkout.join("obsolete.txt").exists());
    assert!(!done
        .task_cards
        .iter()
        .flat_map(|c| &c.outputs)
        .any(|o| o.rel_path == "obsolete.txt"));
    let rows = lab.db.card_worktrees(&run.run_id).await?;
    assert_eq!(
        rows.iter()
            .filter(|row| row.attempt == 1
                && row.state == State::Discarded
                && row.discarded_at.is_some())
            .count(),
        2
    );
    engine.shutdown().await;
    Ok(())
}

#[cfg(feature = "mod-isolation")]
#[tokio::test]
async fn git_harvest_merge_preserves_new_and_mode_only_executables_and_rejects_drift() -> TestResult
{
    use arr_kernel::sandbox::FilesystemSandboxStore;

    let mut lab = Lab::new().await?;
    lab.codex()?;
    run_git(&lab.project, &["config", "core.filemode", "false"])?;
    run_git(&lab.project, &["config", "core.splitIndex", "true"])?;
    fs::copy(
        lab.script.join("codex.2.jsonl"),
        lab.script.join("codex.1.jsonl"),
    )?;
    fs::write(
        lab.script.join("codex.1.ops"),
        "write\tnew.sh\tupdated.txt\n",
    )?;
    let mut writer = node("write", WorkflowNodeKind::Execute, Some("codex"));
    writer.write_permission = WriteScope::SandboxWrite;
    let spec = lab
        .db
        .save_workflow_template(template("modes", vec![writer], vec![]))
        .await?;
    let kernel = lab
        .kernel_builder()
        .with_module(Arc::new(harvest_modes::HarvestModes::Executable))
        .build()?;
    let engine = lab.engine_with_kernel(&kernel);
    let mut req = lab.request(&spec.id);
    req.refs = vec!["source.txt".into()];
    let run = engine.start(lab.config()?, req).await?;
    #[cfg(feature = "mod-gates")]
    lab.accept_added_file(&engine, &run.run_id, "new.sh")
        .await?;
    let done = lab.completed(&run.run_id).await?;
    engine.shutdown().await;
    let card = require(done.task_cards.first())?;
    let manifest_path = lab
        .paths
        .data_dir
        .join("sandboxes")
        .join(&run.run_id)
        .join("TC-01/a1/seed_manifest.json");
    let manifest_bytes = fs::read(&manifest_path)?;
    let mut manifest: Value = serde_json::from_slice(&manifest_bytes)?;
    assert_eq!(
        manifest["git_modes"]["new.sh"],
        json!({"before": null, "after": "100755"})
    );
    assert_eq!(
        manifest["git_modes"]["source.txt"],
        json!({"before": "100644", "after": "100755"})
    );

    let selection = SandboxMergePreviewReq {
        run_id: run.run_id,
        task_card_id: card.id.clone(),
        attempt: Some(1),
        target_worktree_id: None,
    };
    let store = || FilesystemSandboxStore::new(&lab.paths).with_exec(exec::services());
    let preview = store().merge_preview(&lab.db, selection.clone()).await?;
    let mut req = SandboxMergeReq {
        run_id: selection.run_id,
        task_card_id: selection.task_card_id,
        attempt: selection.attempt,
        target_worktree_id: None,
        expected_outputs_digest: preview.outputs_digest,
        expected_target_head: preview.target_head,
        expected_target_state: preview.target_state,
        idempotency_key: arr_kernel::ids::new_id(),
        confirm: preview.confirm,
        approved_out_of_scope_paths: preview.out_of_scope_paths,
        allow_remerge: false,
    };
    let challenge = require(
        store()
            .merge_outputs(&lab.db, &lab.locks, req.clone())
            .await
            .err(),
    )?;
    assert_eq!(challenge.code, ErrorCode::ConfirmationRequired);
    let gate: ConfirmGate = serde_json::from_value(require(challenge.detail)?)?;
    assert_eq!(gate.reason, ConfirmReason::OutOfScopeMerge);
    assert_ne!(gate.digest, req.confirm.digest);
    req.confirm = gate;
    manifest["git_modes"]["new.sh"]["after"] = json!("100644");
    fs::write(&manifest_path, serde_json::to_vec(&manifest)?)?;
    let error = require(
        store()
            .merge_outputs(&lab.db, &lab.locks, req.clone())
            .await
            .err(),
    )?;
    assert_eq!(error.code, ErrorCode::SandboxViolation);
    assert!(!lab.project.join("new.sh").exists());
    fs::write(&manifest_path, manifest_bytes)?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let file = lab.project.join("source.txt");
        fs::set_permissions(&file, fs::Permissions::from_mode(0o755))?;
        let error = require(
            store()
                .merge_outputs(&lab.db, &lab.locks, req.clone())
                .await
                .err(),
        )?;
        assert_eq!(error.code, ErrorCode::SandboxMergeStale);
        assert_eq!(require(error.detail)?["reason"], "target_state");
        fs::set_permissions(&file, fs::Permissions::from_mode(0o644))?;
    }
    store().merge_outputs(&lab.db, &lab.locks, req).await?;
    assert_eq!(fs::read(lab.project.join("source.txt"))?, b"seed\n");
    assert_eq!(fs::read(lab.project.join("new.sh"))?, b"updated\n");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for rel in ["source.txt", "new.sh"] {
            assert_ne!(
                fs::metadata(lab.project.join(rel))?.permissions().mode() & 0o100,
                0
            );
        }
    }
    Ok(())
}

#[cfg(feature = "mod-isolation")]
#[tokio::test]
async fn card_worktrees_direct_requires_confirmation_and_locks_shadow_snapshot() -> TestResult {
    use arr_kernel::storage::repo::card_worktrees::State;
    let mut lab = Lab::new().await?;
    lab.codex()?;
    fs::write(lab.project.join("source.txt"), "dirty before direct\n")?;
    run_git(&lab.project, &["add", "source.txt"])?;
    let staged = git_stdout(&lab.project, &["diff", "--cached", "--binary"])?;
    fs::write(
        lab.script.join("codex.1.jsonl"),
        include_str!("fixtures/orch_scripts/codex.jsonl"),
    )?;
    fs::write(
        lab.script.join("codex.1.ops"),
        "expect\tsource.txt\tdirty.txt\nwrite\tsource.txt\tupdated.txt\n",
    )?;
    fs::write(lab.script.join("dirty.txt"), "dirty before direct\n")?;
    let mut writer = node("direct", WorkflowNodeKind::Execute, Some("codex"));
    writer.write_permission = WriteScope::SandboxWrite;
    let spec = lab
        .db
        .save_workflow_template(template("direct", vec![writer], vec![]))
        .await?;
    let mut req = lab.request(&spec.id);
    req.refs = vec!["source.txt".into()];
    req.isolation = Some(serde_json::from_value(json!({"mode":"direct"}))?);
    let engine = lab.engine()?;
    let config = lab.config()?;
    let challenge = require(engine.start(config.clone(), req.clone()).await.err())?;
    assert_eq!(challenge.code, ErrorCode::ConfirmationRequired);
    let challenge = require(challenge.detail)?;
    assert_eq!(challenge["reason"], "unsandboxed_write");
    let old_gate = serde_json::from_value(json!({
        "reason": challenge["reason"], "digest": challenge["digest"],
    }))?;
    let mut both = req.clone();
    both.isolation = Some(serde_json::from_value(
        json!({"mode":"direct", "allowRepoHooks":true}),
    )?);
    let combined = require(engine.start(config.clone(), both.clone()).await.err())?;
    assert_eq!(combined.code, ErrorCode::ConfirmationRequired);
    let detail = require(combined.detail)?;
    for text in [
        combined.message.as_str(),
        require(detail["summary"].as_str())?,
    ] {
        assert!(
            text.contains("direct writes")
                && text.contains("without isolation")
                && text.contains("repository Git hooks")
        );
    }
    assert_ne!(challenge["digest"], detail["digest"]);
    require(both.isolation.as_mut())?.confirm = Some(old_gate);
    let changed = require(engine.start(config.clone(), both).await.err())?;
    assert_eq!(changed.code, ErrorCode::ConfirmDigestMismatch);
    assert_eq!(
        fs::read_to_string(lab.project.join("source.txt"))?,
        "dirty before direct\n"
    );
    require(req.isolation.as_mut())?.confirm = Some(serde_json::from_value(json!({
        "reason": challenge["reason"], "digest": challenge["digest"],
    }))?);
    let run = engine.start(config, req).await?;
    let done = lab
        .until(&run.run_id, |view| {
            matches!(
                view.state,
                OrchestrationState::Completed | OrchestrationState::AwaitingDecision
            )
        })
        .await?;
    assert_eq!(
        done.state,
        OrchestrationState::Completed,
        "{:?}",
        done.error_message
    );
    assert_eq!(
        done.isolation,
        Some(json!({"mode":"direct","repoKind":"git"}))
    );
    let rows = lab.db.card_worktrees(&run.run_id).await?;
    let row = require(rows.first())?;
    assert_eq!(row.state, State::MergedToRun);
    let shadow = require(row.integrity["shadowSnapshot"].as_str())?;
    assert!(shadow.starts_with("refs/kordox/shadows/"));
    assert_eq!(
        git_stdout(&lab.project, &["show", &format!("{shadow}:source.txt")])?,
        b"dirty before direct\n"
    );
    assert_eq!(
        staged,
        git_stdout(&lab.project, &["diff", "--cached", "--binary"])?
    );
    assert_eq!(
        fs::read_to_string(lab.project.join("source.txt"))?,
        "updated\n"
    );
    engine.shutdown().await;

    // Direct writes have already landed in the project, not in a run branch.
    // A restart without the provider must still complete a committed final pass.
    let sql = rusqlite::Connection::open(&lab.paths.db_path)?;
    sql.execute("UPDATE orchestration_runs SET state='execution', ended_at=NULL, summary_span_id=NULL WHERE id=?1", [&done.id])?;
    sql.execute(
        "UPDATE card_worktrees SET state='harvested', discarded_at=NULL WHERE run_id=?1",
        [&done.id],
    )?;
    let reopened = Storage::init(&lab.paths)?;
    let paused = reopened.get_run_view(&done.id).await?;
    let engine = lab.engine_without_isolation(reopened);
    engine
        .decide_as(
            desktop_owner(),
            Some(lab.config()?),
            decision(&paused, DecisionChoiceKind::Resume)?,
        )
        .await?;
    lab.until(&done.id, |v| v.state == OrchestrationState::Completed)
        .await?;
    engine.shutdown().await;
    Ok(())
}

async fn restart_seed_run_without_provider(legacy: bool) -> TestResult {
    let mut lab = Lab::new().await?;
    lab.codex()?;
    fs::rename(lab.project.join(".git"), lab.project.join(".legacy-git"))?;
    let mut writer = node("legacy", WorkflowNodeKind::Execute, Some("codex"));
    writer.write_permission = WriteScope::SandboxWrite;
    let spec = lab
        .db
        .save_workflow_template(template("legacy", vec![writer], vec![]))
        .await?;
    let mut req = lab.request(&spec.id);
    req.refs = vec!["source.txt".into()];
    let engine = lab.engine()?;
    let config = lab.config()?;
    let run = engine.start(config.clone(), req).await?;
    let pause = lab
        .until(&run.run_id, |view| {
            view.state == OrchestrationState::AwaitingDecision
        })
        .await?;
    assert!(pause.route.iter().any(|entry| entry
        .adjustment
        .as_deref()
        .is_some_and(|note| note.contains("Non-Git project"))));
    assert!(lab.db.card_worktrees(&run.run_id).await?.is_empty());

    engine.shutdown().await;
    if legacy {
        fs::rename(lab.project.join(".legacy-git"), lab.project.join(".git"))?;
        let sql = rusqlite::Connection::open(&lab.paths.db_path)?;
        sql.execute(
            "UPDATE orchestration_runs SET isolation_json=?2 WHERE id=?1",
            rusqlite::params![
                run.run_id,
                json!({"mode":"worktree","legacySeed":true}).to_string(),
            ],
        )?;
    }
    let engine = lab.engine_without_isolation(Storage::init(&lab.paths)?);
    engine
        .decide_as(
            desktop_owner(),
            Some(config),
            decision(&pause, DecisionChoiceKind::RetryStep)?,
        )
        .await?;
    let done = lab
        .until(&run.run_id, |view| {
            view.state == OrchestrationState::Completed
        })
        .await?;
    assert_eq!(
        done.isolation,
        Some(if legacy {
            json!({"mode":"worktree","legacySeed":true})
        } else {
            json!({"mode":"worktree","repoKind":"non_git"})
        })
    );
    assert!(lab.db.card_worktrees(&run.run_id).await?.is_empty());
    assert_eq!(
        fs::read_to_string(lab.project.join("source.txt"))?,
        "seed\n"
    );
    engine.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn legacy_seed_restart_without_provider_keeps_seed_semantics() -> TestResult {
    restart_seed_run_without_provider(true).await
}

#[tokio::test]
async fn non_git_restart_without_provider_keeps_seed_semantics() -> TestResult {
    restart_seed_run_without_provider(false).await
}

fn node(id: &str, kind: WorkflowNodeKind, driver: Option<&str>) -> WorkflowNode {
    WorkflowNode {
        id: id.into(),
        label: id.into(),
        kind,
        role_slot: None,
        write_permission: WriteScope::ReadOnly,
        prompt_template: format!("Perform {id}."),
        binding: driver.map(|driver| NodeBinding {
            driver_id: Some(driver.into()),
            ..NodeBinding::default()
        }),
        x: 0.,
        y: 0.,
    }
}

fn edge(from: &str, to: &str, condition: Option<WorkflowEdgeCondition>) -> WorkflowEdge {
    WorkflowEdge {
        id: format!("{from}-{to}"),
        from: from.into(),
        to: to.into(),
        condition,
        label: None,
    }
}

fn template(id: &str, nodes: Vec<WorkflowNode>, edges: Vec<WorkflowEdge>) -> WorkflowTemplateSpec {
    WorkflowTemplateSpec {
        id: id.into(),
        name: id.into(),
        description: String::new(),
        builtin: false,
        dispatcher: DispatcherPolicy {
            enabled: true,
            summary_model: None,
            effort: None,
        },
        nodes,
        edges,
        gates: vec![],
        isolation: IsolationDefaults {
            execution: ExecutionMode::Sandbox,
            write_isolation: WriteIsolationMode::WriteLock,
        },
        updated_at: 0,
    }
}

fn step<'a>(view: &'a OrchestrationRunView, node_id: &str) -> TestResult<&'a StepView> {
    require(
        view.steps
            .iter()
            .find(|s| s.workflow_node_id.as_deref() == Some(node_id)),
    )
}

fn decision(view: &OrchestrationRunView, choice: DecisionChoiceKind) -> TestResult<OrchDecideReq> {
    let decision = require(
        view.decisions
            .iter()
            .find(|d| d.state == DecisionState::Pending),
    )?;
    Ok(OrchDecideReq {
        request_id: arr_kernel::ids::new_id(),
        confirm: None,
        run_id: view.id.clone(),
        decision_id: decision.id.clone(),
        rev: decision.rev,
        choice,
        options: None,
        note: None,
    })
}

#[cfg(all(feature = "mod-gates", feature = "mod-isolation"))]
async fn confirmed_decision(
    lab: &Lab,
    engine: &OrchestratorEngine,
    view: &OrchestrationRunView,
    choice: DecisionChoiceKind,
) -> TestResult<OrchestrationRunView> {
    let mut request = decision(view, choice)?;
    let error = engine
        .decide_as(desktop_owner(), Some(lab.config()?), request.clone())
        .await
        .err()
        .ok_or("Expected confirmation challenge")?;
    assert_eq!(error.code, ErrorCode::ConfirmationRequired, "{error:?}");
    let detail = require(error.detail)?;
    request.confirm = Some(serde_json::from_value(json!({
        "reason": detail["reason"], "digest": detail["digest"],
    }))?);
    Ok(engine
        .decide_as(desktop_owner(), Some(lab.config()?), request)
        .await?)
}

#[cfg(all(feature = "mod-gates", feature = "mod-isolation"))]
fn trust_phone(lab: &Lab, request: &str) -> TestResult<arr_kernel_api::ActorContext> {
    use arr_kernel_api::{
        companion::PathTag, ActorContext, CompanionFactors, SessionEvidence, VerifiedCompanion,
        WebAuthnEvidence,
    };
    rusqlite::Connection::open(&lab.paths.db_path)?.execute(
        "INSERT INTO companion_devices(id,display_name,pubkey,fingerprint,created_at,scopes_json,
            grants_json,tier_max,webauthn_cred)
         VALUES ('phone','test','key','fp',1,json_array(?1),json_array('command_approval'),'t2','phone')",
        [&lab.project_id],
    )?;
    Ok(ActorContext::companion_for_test(VerifiedCompanion {
        device_id: "phone".into(),
        request_id: request.into(),
        sig: "sig".into(),
        session: SessionEvidence {
            session_id: [1; 16],
            path: PathTag::Lan,
        },
        webauthn: Some(WebAuthnEvidence {
            challenge: [2; 32],
            cred_id_sha256: [3; 32],
            sign_count: 1,
        }),
    })
    .with_test_factors(CompanionFactors {
        webauthn_challenge: [2; 32],
        confirm_code: None,
    }))
}

#[cfg(all(feature = "mod-gates", feature = "mod-isolation"))]
async fn verify_fixture(profile: &str) -> TestResult<(Lab, WorkflowTemplateSpec)> {
    let mut lab = Lab::new().await?;
    lab.codex()?;
    fs::create_dir(lab.project.join(".kordox"))?;
    fs::write(lab.project.join(".kordox/verify.toml"), profile)?;
    run_git(&lab.project, &["add", ".kordox/verify.toml"])?;
    run_git(
        &lab.project,
        &[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-m",
            "Verification baseline",
        ],
    )?;
    let completed = include_str!("fixtures/orch_scripts/codex.jsonl");
    fs::write(lab.script.join("codex.1.jsonl"), completed)?;
    fs::write(lab.script.join("codex.3.jsonl"), completed)?;
    fs::remove_file(lab.script.join("codex.2.ops"))?;
    let mut writer = node("write", WorkflowNodeKind::Execute, Some("codex"));
    writer.write_permission = WriteScope::SandboxWrite;
    let workflow = lab
        .db
        .save_workflow_template(template("verify-workflow", vec![writer], vec![]))
        .await?;
    Ok((lab, workflow))
}

#[tokio::test]
#[cfg(all(feature = "mod-gates", feature = "mod-isolation"))]
async fn m1_verify_tofu_frozen_snapshot_and_live_projection_through_heal_and_rate_limit(
) -> TestResult {
    use arr_kernel_api::verify::VerifyCheckStatus;
    let native = fake_cli()?.to_string_lossy().replace('\\', "/");
    let profile = format!(
        r#"version = 1
[defaults]
self_heal_max = 0
[[check]]
id = "observe"
level = "custom"
run = ["{native}", "--sleep", "1.2"]
[[check]]
id = "clean"
level = "unit"
run = ["git", "grep", "--fixed-strings", "--word-regexp", "seed", "--", "source.txt"]
[[check]]
id = "conditional"
level = "custom"
run = ["{native}", "--exit-code", "15"]
when_changed = ["other/**"]
"#
    );
    let (lab, workflow) = verify_fixture(&profile).await?;
    let poisoned = "version = 1\n[defaults]\nmode = 'skip'\n";
    fs::write(lab.script.join("poison.toml"), poisoned)?;
    fs::write(lab.script.join("baseline.toml"), &profile)?;
    fs::write(lab.script.join("original.txt"), "seed\n")?;
    fs::write(
        lab.script.join("codex.1.ops"),
        "write\tsource.txt\tupdated.txt\nwrite\t.kordox/verify.toml\tpoison.toml\n",
    )?;
    fs::write(
        lab.script.join("codex.2.jsonl"),
        r#"{"type":"turn.failed","error":{"message":"Unexpected status 429 Too Many Requests; retry after 1ms."}}"#,
    )?;
    fs::write(lab.script.join("codex.2.exit"), "1")?;
    fs::write(
        lab.script.join("codex.3.ops"),
        "write\tsource.txt\toriginal.txt\nwrite\t.kordox/verify.toml\tbaseline.toml\n",
    )?;
    let projected = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let live = projected.clone();
    let engine = lab.engine()?.with_emitter(move |event| {
        if event
            .data
            .task_cards
            .iter()
            .any(|card| card.exec_state == CardExecState::Verifying)
        {
            live.store(true, std::sync::atomic::Ordering::Relaxed);
        }
    });
    let mut req = lab.request(&workflow.id);
    req.refs = vec!["source.txt".into(), ".kordox/verify.toml".into()];
    let run = engine.start(lab.config()?, req.clone()).await?;
    let trust = lab
        .until(&run.run_id, |v| {
            v.state == OrchestrationState::AwaitingDecision
        })
        .await?;
    assert!(trust.steps.is_empty());
    assert_eq!(trust.decisions[0].kind, DecisionKind::VerifyUntrusted);
    assert!(trust.decisions[0].context.contains("SHA-256"));
    assert!(trust.decisions[0].context.contains("have no round limit"));
    let mut trust_req = decision(&trust, DecisionChoiceKind::TrustAndRun)?;
    let external = trust_phone(&lab, &trust_req.request_id)?;
    let rejected = engine
        .decide_as(external.clone(), Some(lab.config()?), trust_req.clone())
        .await
        .err()
        .ok_or("Companion unexpectedly trusted a profile")?;
    assert_eq!(rejected.code, ErrorCode::GuardForbidden);
    let refusal = require(rejected.detail)?;
    assert_eq!(refusal["reason"], "DesktopOnly");
    assert!(refusal.get("digest").is_none());
    let challenge = engine
        .decide_as(desktop_owner(), Some(lab.config()?), trust_req.clone())
        .await
        .err()
        .ok_or("Unconfirmed desktop trust succeeded")?;
    assert_eq!(challenge.code, ErrorCode::ConfirmationRequired);
    let detail = require(challenge.detail)?;
    assert_eq!(detail["verification"]["channel"], "desktop");
    trust_req.confirm = Some(serde_json::from_value(
        json!({"reason":detail["reason"],"digest":detail["digest"]}),
    )?);
    let denied = engine
        .decide_as(external, Some(lab.config()?), trust_req.clone())
        .await
        .err()
        .ok_or("Companion used desktop challenge")?;
    assert_eq!(denied.code, ErrorCode::GuardForbidden);
    assert_eq!(require(denied.detail)?["reason"], "DesktopOnly");
    let mut legacy = detail["verification"].clone();
    require(legacy.as_object_mut())?.remove("channel");
    trust_req.confirm = Some(arr_kernel::approval::confirm::issue(
        arr_kernel_api::ConfirmReason::VerifyTrust,
        arr_kernel_api::Tier::T2,
        &legacy,
    )?);
    let mismatch = engine
        .decide_as(desktop_owner(), Some(lab.config()?), trust_req)
        .await
        .err()
        .ok_or("Legacy digest was accepted")?;
    assert_eq!(mismatch.code, ErrorCode::ConfirmDigestMismatch);
    assert!(lab.db.get_run_view(&run.run_id).await?.steps.is_empty());
    confirmed_decision(&lab, &engine, &trust, DecisionChoiceKind::TrustAndRun).await?;
    let findings = lab
        .until(&run.run_id, |v| {
            v.decisions.iter().any(|d| {
                d.kind == DecisionKind::HarvestFindings && d.state == DecisionState::Pending
            })
        })
        .await?;
    confirmed_decision(&lab, &engine, &findings, DecisionChoiceKind::AcceptFindings).await?;
    let checking = lab
        .until(&run.run_id, |v| {
            v.task_cards
                .iter()
                .any(|c| c.exec_state == CardExecState::Verifying)
        })
        .await?;
    assert_eq!(
        checking.task_cards[0].verify_state,
        Some(VerifyState::Running)
    );
    let board = arr_kernel::telemetry::workboard::snapshot(
        &lab.db,
        BoardSnapshotReq {
            project_id: Some(lab.project_id.clone()),
            session_id: None,
            since: None,
            limit: 20,
            only_waiting: false,
        },
    )
    .await?;
    assert_eq!(board.running_sessions, 1);
    assert!(board
        .groups
        .iter()
        .flat_map(|group| &group.lanes)
        .any(|lane| lane.state == BoardLaneState::Run
            && lane.events.iter().any(|event| event.title == "Verifying")));
    assert!(projected.load(std::sync::atomic::Ordering::Relaxed));
    // M3 parks the rate-limited seat. Authorize the retry without starting
    // another verification round or changing the frozen profile.
    let limited = lab
        .until(&run.run_id, |v| {
            v.decisions.iter().any(|d| {
                d.kind == DecisionKind::CapacityExhausted && d.state == DecisionState::Pending
            })
        })
        .await?;
    engine
        .decide_as(
            desktop_owner(),
            Some(lab.config()?),
            decision(&limited, DecisionChoiceKind::SwitchSeat)?,
        )
        .await?;
    let complete = lab.completed(&run.run_id).await?;
    assert!(complete.route.iter().any(|entry| entry
        .adjustment
        .as_deref()
        .is_some_and(|note| note.contains("rate limit"))));
    let card = &complete.task_cards[0];
    assert_eq!(card.exec_state, CardExecState::Passed);
    assert_eq!(card.verify_state, Some(VerifyState::Passed));
    assert_eq!(card.verify_round, Some(1));
    assert_eq!(
        complete.steps.iter().map(|s| s.round).collect::<Vec<_>>(),
        [0, 1, 1]
    );
    let results = lab.db.card_verifications_for_round(&card.id, 3, 1).await?;
    let history = lab.db.card_verifications_for_round(&card.id, 1, 0).await?;
    assert!(history
        .iter()
        .any(|r| r.check_id == "clean" && r.status == VerifyCheckStatus::Failed));
    assert!(results
        .iter()
        .any(|r| r.check_id == "clean" && r.status == VerifyCheckStatus::Passed));
    assert!(results
        .iter()
        .any(|r| r.check_id == "conditional" && r.status == VerifyCheckStatus::Skipped));
    assert!(results.iter().any(|r| r.full_artifact_id.is_some()));
    let calls = fs::read_to_string(lab.script.join("calls.log"))?;
    let lines: Vec<Value> = calls
        .lines()
        .map(serde_json::from_str)
        .collect::<Result<_, _>>()?;
    for call in &lines[1..] {
        let prompt = require(call["prompt"].as_str())?;
        assert!(prompt.contains("<verifier-log untrusted=\"true\">"));
        assert!(prompt.contains("Check clean"));
        assert!(!prompt.contains("Check conditional"));
    }
    assert_eq!(
        fs::read_to_string(lab.project.join(".kordox/verify.toml"))?,
        profile
    );
    fs::write(lab.project.join(".kordox/verify.toml"), poisoned)?;
    let rerun = engine.start(lab.config()?, req.clone()).await?;
    let changed = lab
        .until(&rerun.run_id, |v| {
            v.state == OrchestrationState::AwaitingDecision
        })
        .await?;
    assert_ne!(changed.verify_profile_id, trust.verify_profile_id);
    assert_eq!(changed.decisions[0].kind, DecisionKind::VerifyUntrusted);
    assert!(changed.decisions[0].context.contains("previous_sha256"));
    engine
        .decide_as(
            desktop_owner(),
            Some(lab.config()?),
            decision(&changed, DecisionChoiceKind::Stop)?,
        )
        .await?;
    Ok(())
}

#[tokio::test]
#[cfg(all(feature = "mod-gates", feature = "mod-isolation"))]
async fn m1_verify_advisory_and_skip_never_start_a_heal() -> TestResult {
    for (mode, state) in [
        ("advisory", VerifyState::AdvisoryFailed),
        ("skip", VerifyState::Skipped),
    ] {
        let native = fake_cli()?.to_string_lossy().replace('\\', "/");
        let profile = format!(
            r#"version = 1
[defaults]
mode = "{mode}"
[[check]]
id = "fails"
level = "unit"
run = ["{native}", "--exit-code", "1"]
"#
        );
        let (lab, workflow) = verify_fixture(&profile).await?;
        let engine = lab.engine()?;
        let run = engine
            .start(lab.config()?, lab.request(&workflow.id))
            .await?;
        let trust = lab
            .until(&run.run_id, |v| {
                v.state == OrchestrationState::AwaitingDecision
            })
            .await?;
        confirmed_decision(&lab, &engine, &trust, DecisionChoiceKind::TrustAndRun).await?;
        let complete = lab.completed(&run.run_id).await?;
        assert_eq!(complete.steps.len(), 1);
        let card = &complete.task_cards[0];
        assert_eq!(card.verify_state, Some(state));
        assert_eq!(
            card.risk_flags.iter().any(|r| r == "unverified"),
            mode == "skip"
        );
        let results = lab.db.card_verifications_for_round(&card.id, 1, 0).await?;
        assert_eq!(results.len(), usize::from(mode == "advisory"));
    }
    Ok(())
}

#[tokio::test]
#[cfg(all(feature = "mod-gates", feature = "mod-isolation"))]
async fn m1_verify_parallel_failures_queue_and_activate_one_at_a_time() -> TestResult {
    let native = fake_cli()?.to_string_lossy().replace('\\', "/");
    let profile = format!(
        r#"version = 1
[defaults]
self_heal_max = 1
[[check]]
id = "fails"
level = "unit"
run = ["{native}", "--exit-code", "1"]
"#
    );
    let (lab, mut workflow) = verify_fixture(&profile).await?;
    let mut second = workflow.nodes[0].clone();
    second.id = "second-writer".into();
    workflow.nodes.push(second);
    let workflow = lab.db.save_workflow_template(workflow).await?;
    fs::write(
        lab.script.join("codex.4.jsonl"),
        include_str!("fixtures/orch_scripts/codex.jsonl"),
    )?;
    let engine = lab.engine()?;
    let run = engine
        .start(lab.config()?, lab.request(&workflow.id))
        .await?;
    let trust = lab
        .until(&run.run_id, |v| {
            v.state == OrchestrationState::AwaitingDecision
        })
        .await?;
    confirmed_decision(&lab, &engine, &trust, DecisionChoiceKind::TrustAndRun).await?;
    let paused = lab
        .until(&run.run_id, |v| v.queued_decision_count == 1)
        .await?;
    let first = decision(&paused, DecisionChoiceKind::SkipVerify)?;
    let next = engine
        .decide_as(desktop_owner(), Some(lab.config()?), first.clone())
        .await?;
    assert_eq!(next.state, OrchestrationState::AwaitingDecision);
    assert_eq!(next.queued_decision_count, 0);
    let pending = decision(&next, DecisionChoiceKind::AcceptUnverified)?;
    assert_ne!(first.decision_id, pending.decision_id);
    confirmed_decision(&lab, &engine, &next, DecisionChoiceKind::AcceptUnverified).await?;
    let complete = lab.completed(&run.run_id).await?;
    assert_eq!(complete.task_cards.len(), 2);
    assert!(complete.task_cards.iter().all(|card| {
        card.verify_state == Some(VerifyState::Skipped)
            && card.verify_round == Some(1)
            && card.risk_flags.iter().any(|flag| flag == "unverified")
    }));
    Ok(())
}

#[tokio::test]
#[cfg(all(feature = "mod-gates", feature = "mod-isolation"))]
async fn m1_unconfirmed_startup_fences_the_last_model_despite_a_saved_failed_span() -> TestResult {
    let lab = Lab::new().await?;
    lab.driver("accepted-reader", "unused", false).await?;
    let spec = lab
        .db
        .save_workflow_template(template(
            "accepted",
            vec![node(
                "plan",
                WorkflowNodeKind::Synthesis,
                Some("accepted-reader"),
            )],
            vec![],
        ))
        .await?;
    let sql = rusqlite::Connection::open(&lab.paths.db_path)?;
    sql.execute_batch(
        "CREATE TRIGGER fail_first_model_fence BEFORE UPDATE OF pins_json ON orchestration_runs
        WHEN json_type(OLD.pins_json,'$.workflowProgress.cleanup_blocked') IS NULL
         AND json_extract(NEW.pins_json,'$.workflowProgress.cleanup_blocked.code')='DECISION_STALE'
        BEGIN SELECT RAISE(ABORT,'injected last model fence failure'); END;",
    )?;
    let engine = replan_cleanup::model_failure_engine(&lab)?;
    let run = engine.start(lab.config()?, lab.request(&spec.id)).await?;
    let view = lab
        .until(&run.run_id, |v| {
            v.error_code.as_deref() == Some("DECISION_STALE")
        })
        .await?;
    timeout(Duration::from_secs(30), engine.stop()).await?;
    let span = require(
        lab.db
            .get_span(require(view.steps[0].span_id.as_deref())?)
            .await?,
    )?;
    assert_eq!(span.view.state, SpanState::Failed);
    let blocked: String = sql.query_row(
        "SELECT json_extract(pins_json,'$.workflowProgress.cleanup_blocked') FROM orchestration_runs WHERE id=?1",
        [&run.run_id], |r| r.get(0),
    )?;
    let error: AppError = serde_json::from_str(&blocked)?;
    assert_eq!(error.code, ErrorCode::DecisionStale);
    assert!(arr_kernel_api::exec::tree_unconfirmed(&error));
    Ok(())
}

#[cfg(all(feature = "mod-gates", feature = "mod-isolation"))]
fn retained_checkout(lab: &Lab, detail: &Value) -> TestResult<PathBuf> {
    // AppError redacts home directories in persisted diagnostics. Match the
    // reported path against the fixture's own checkouts before reading files.
    let reported = require(detail["retainedCheckout"].as_str())?;
    let root = lab
        .paths
        .data_dir
        .join("verifier-worktrees")
        .join(&lab.project_id);
    let redactor = arr_cnp::redact::Redactor::diagnostics();
    for stage in fs::read_dir(root)? {
        let checkout = stage?.path().join("tree");
        if redactor.text(&checkout.to_string_lossy()) == reported {
            return Ok(checkout);
        }
    }
    Err("No verifier checkout matches the persisted cleanup error".into())
}

#[tokio::test]
#[cfg(all(feature = "mod-gates", feature = "mod-isolation"))]
async fn m1_verify_failed_provision_and_last_worker_write_survive_restart() -> TestResult {
    let (lab, spec) = verify_fixture(
        "version=1\n[[check]]\nid='fixture'\nlevel='unit'\nrun=['git', '--version']\n",
    )
    .await?;
    let kernel = lab
        .kernel_builder()
        .with_module(Arc::new(harvest_modes::HarvestModes::UnconfirmedProvision))
        .build()?;
    let engine = lab.engine_with_kernel(&kernel);
    let run = engine.start(lab.config()?, lab.request(&spec.id)).await?;
    let trust = lab
        .until(&run.run_id, |v| {
            v.state == OrchestrationState::AwaitingDecision
        })
        .await?;
    let sql = rusqlite::Connection::open(&lab.paths.db_path)?;
    // Even a silently ignored marker must roll back the failure checkpoint.
    // The only remaining worker must survive that failure into shutdown.
    sql.execute_batch("CREATE TRIGGER ignore_first_fence BEFORE UPDATE OF pins_json ON orchestration_runs
        WHEN json_type(OLD.pins_json,'$.workflowProgress.cleanup_blocked') IS NULL
         AND json_type(NEW.pins_json,'$.workflowProgress.cleanup_blocked.detail.retainedCheckout')='text'
        BEGIN SELECT RAISE(IGNORE); END;")?;
    confirmed_decision(&lab, &engine, &trust, DecisionChoiceKind::TrustAndRun).await?;
    lab.until(&run.run_id, |v| {
        v.error_code.as_deref() == Some("PROCESS_SPAWN_FAILED")
    })
    .await?;
    timeout(Duration::from_secs(30), engine.stop()).await?;
    let blocked: String = sql.query_row(
        "SELECT json_extract(pins_json,'$.workflowProgress.cleanup_blocked') FROM orchestration_runs WHERE id=?1",
        [&run.run_id], |r| r.get(0),
    )?;
    let error: AppError = serde_json::from_str(&blocked)?;
    assert!(arr_kernel_api::exec::tree_unconfirmed(&error));
    let detail = require(error.detail.as_ref())?;
    let path = retained_checkout(&lab, detail)?;
    let marker = require(path.parent())?.join("cleanup-pending.json");
    let owner: Value = serde_json::from_slice(&fs::read(&marker)?)?;
    assert_eq!(owner["runId"], run.run_id);
    assert_eq!(owner["checkId"], "fixture");
    assert_eq!(error.message, "Injected provision cleanup failure");
    RunService::new(&lab.paths, |_| {})
        .with_kernel(&kernel)
        .reconcile_card_worktrees(&lab.db)
        .await?;
    assert!(marker.is_file() && path.join(".git").is_file());
    Ok(())
}

#[tokio::test]
#[cfg(all(feature = "mod-gates", feature = "mod-isolation"))]
async fn m1_verify_replan_cancels_obsolete_process_trees_and_supersedes_queued_decisions(
) -> TestResult {
    replan_scenario(Scenario::InFlight).await?;
    replan_scenario(Scenario::Queued).await
}

#[cfg(all(feature = "mod-gates", feature = "mod-isolation"))]
#[derive(Clone, Copy, Debug, PartialEq)]
enum Scenario {
    InFlight,
    Queued,
    VerifierFailure,
    ModelFailure,
    ModelReceiptFailure,
    ModelShutdown,
    ShutdownFailure,
    LegacyCancellation,
}

#[cfg(all(feature = "mod-gates", feature = "mod-isolation"))]
mod replan_failures {
    use super::*;

    macro_rules! case {
        ($name:ident, $scenario:ident) => {
            #[tokio::test]
            async fn $name() -> TestResult {
                replan_scenario(Scenario::$scenario).await
            }
        };
    }
    case!(verifier_receipt, VerifierFailure);
    case!(model_persistence, ModelFailure);
    case!(model_receipt, ModelReceiptFailure);
    case!(shutdown_model, ModelShutdown);
    case!(shutdown_verifier_and_failed_reservation, ShutdownFailure);
    case!(legacy_cancellation, LegacyCancellation);
}

#[cfg(all(feature = "mod-gates", feature = "mod-isolation"))]
async fn replan_scenario(scenario: Scenario) -> TestResult {
    use replan_cleanup::{tree_pids, HeldTree};

    let in_flight = scenario != Scenario::Queued;
    let verifier_failure = matches!(
        scenario,
        Scenario::VerifierFailure | Scenario::ShutdownFailure | Scenario::LegacyCancellation
    );
    let model_receipt_failure = matches!(
        scenario,
        Scenario::ModelReceiptFailure | Scenario::ModelShutdown
    );
    let blocked_scenario =
        verifier_failure || model_receipt_failure || scenario == Scenario::ModelFailure;
    let (lab, _) = verify_fixture("version = 1\n").await?;
    let native = fake_cli()?.to_string_lossy().replace('\\', "/");
    let pass = lab.script.join("pass-after-replan");
    let waiting = lab.script.join("sibling-verifier-started");
    let model_waiting = lab.script.join("obsolete-model-started");
    let pass_path = pass.to_string_lossy().replace('\\', "/");
    let waiting_path = waiting.to_string_lossy().replace('\\', "/");
    fs::write(
        lab.project.join(".kordox/verify.toml"),
        format!(
            r#"version = 1
[defaults]
self_heal_max = 1
[[check]]
id = "block-sibling"
level = "custom"
run = ["{native}", "--hold-first", "{waiting_path}"]
when_changed = ["source.txt"]
[[check]]
id = "needs-replan"
level = "unit"
run = ["{native}", "--require-file", "{pass_path}"]
"#
        ),
    )?;
    for i in 1..=6 {
        fs::write(
            lab.script.join(format!("codex.{i}.jsonl")),
            include_str!("fixtures/orch_scripts/codex.jsonl"),
        )?;
    }
    if in_flight {
        fs::write(
            lab.script.join("codex.4.ops"),
            "write\tsource.txt\tupdated.txt\n",
        )?;
    }
    lab.driver("replan-proposal", "Implementation plan\n", false)
        .await?;
    let writer = |id| {
        let mut node = node(id, WorkflowNodeKind::Execute, Some("codex"));
        node.write_permission = WriteScope::SandboxWrite;
        node
    };
    let mut spec = template(
        "verify-replan",
        vec![
            node("plan", WorkflowNodeKind::Proposal, Some("replan-proposal")),
            writer("left"),
            writer("right"),
        ],
        vec![edge("plan", "left", None), edge("plan", "right", None)],
    );
    if in_flight {
        let output = lab.script.join("model-after-replan.txt");
        fs::write(&output, "Read-only step completed after replanning\n")?;
        let marker_arg = model_waiting.to_string_lossy().replace('\\', "/");
        let output_arg = output.to_string_lossy().replace('\\', "/");
        lab.db.upsert_custom_driver(serde_json::from_value(json!({
                "id": "replan-reader", "displayName": "Reader", "command": fake_cli()?, "defaultModel": "fixture",
                "invoke": {
                    "baseArgs": ["--hold-first", marker_arg, "--emit", output_arg],
                    "promptDelivery": {"mode": "stdin"}, "outputParser": "plain-text"
                },
                "profiles": {"readonly": {"extraArgs": []}},
                "maxConcurrent": 1
            }))?, true).await?;
        spec.nodes.push(node(
            "reader",
            WorkflowNodeKind::Proposal,
            Some("replan-reader"),
        ));
        spec.edges.push(edge("plan", "reader", None));
    }
    let spec = lab.db.save_workflow_template(spec).await?;
    let mut req = lab.request(&spec.id);
    req.refs = vec!["source.txt".into()];
    let gate = matches!(
        scenario,
        Scenario::VerifierFailure | Scenario::ShutdownFailure
    )
    .then(|| Arc::new(replan_cleanup::CleanupGate::default()));
    let engine = if model_receipt_failure {
        replan_cleanup::model_failure_engine(&lab)?
    } else if verifier_failure {
        replan_cleanup::verifier_failure_engine(
            &lab,
            gate.clone(),
            scenario == Scenario::LegacyCancellation,
        )?
    } else {
        lab.engine()?
    };
    replan_cleanup::with_teardown(lab, engine, move |lab, engine| async move {
    let mut run_id = None;
    // Trust, the obsolete wave and the replacement each do real Git work.
    // Bound stalls at each milestone, not their cumulative running time.
    let (checkpoint, stages) = tokio::sync::watch::channel("start");
    let result = replan_cleanup::watch_checkpoints(stages, async {
        let run = engine.start(lab.config()?, req).await?;
        run_id = Some(run.run_id.clone());
        checkpoint.send_replace("trust");
        let trust = lab
            .until(&run.run_id, |v| {
                v.state == OrchestrationState::AwaitingDecision
            })
            .await?;
        confirmed_decision(&lab, &engine, &trust, DecisionChoiceKind::TrustAndRun).await?;
        checkpoint.send_replace("obsolete workers or queued sibling");
        let paused = lab
            .until(&run.run_id, |v| {
                v.decisions.iter().any(|d| {
                    d.kind == DecisionKind::VerifyFailed && d.state == DecisionState::Pending
                }) && (if in_flight {
                    tree_pids(&waiting).is_some() && tree_pids(&model_waiting).is_some()
                } else {
                    v.queued_decision_count == 1
                })
            })
            .await?;
        let sql = rusqlite::Connection::open(&lab.paths.db_path)?;
        let old_jobs = if in_flight {
            Some([
                HeldTree::capture(require(tree_pids(&waiting))?)?,
                HeldTree::capture(require(tree_pids(&model_waiting))?)?,
            ])
        } else {
            None
        };
        let obsolete = if in_flight {
            assert_eq!(paused.queued_decision_count, 0);
            assert!(paused
                .task_cards
                .iter()
                .any(|c| c.exec_state == CardExecState::Verifying));
            None
        } else {
            Some(sql.query_row(
                "SELECT id FROM decisions WHERE run_id=?1 AND queued=1",
                [&run.run_id],
                |r| r.get::<_, String>(0),
            )?)
        };
        // Only the replacement checks read this file. The old verifier and
        // read-only model each have a live descendant and no release signal.
        fs::write(&pass, "new attempt may pass")?;
        let checkout = lab.paths.data_dir.join("worktrees").join(&run.run_id);
        if blocked_scenario {
            // The verifying cards need not have integrated any commits yet.
            // Make even a reset to the original base observable in this checkout.
            run_git(
                &checkout,
                &[
                    "-c",
                    "user.name=Fixture",
                    "-c",
                    "user.email=fixture@example.invalid",
                    "-c",
                    "commit.gpgsign=false",
                    "commit",
                    "--allow-empty",
                    "-m",
                    "Replan reset sentinel",
                ],
            )?;
        }
        let old_head = git_stdout(&checkout, &["rev-parse", "HEAD"])?;
        let output_count = || {
            sql.query_row(
                "SELECT COUNT(*) FROM sandbox_outputs WHERE run_id=?1",
                [&run.run_id],
                |r| r.get::<_, i64>(0),
            )
        };
        let old_outputs = output_count()?;
        if blocked_scenario {
            assert_ne!(old_head, git_stdout(&lab.project, &["rev-parse", "HEAD"])?);
            assert!(old_outputs > 0);
        }
        if scenario == Scenario::ModelFailure {
            let reader = require(
                paused
                    .steps
                    .iter()
                    .find(|step| step.workflow_node_id.as_deref() == Some("reader")),
            )?;
            sql.execute_batch("CREATE TABLE injected_stop(span TEXT NOT NULL)")?;
            sql.execute(
                "INSERT INTO injected_stop VALUES(?1)",
                [require(reader.span_id.as_deref())?],
            )?;
            sql.execute_batch(
                "CREATE TRIGGER fail_model_stop BEFORE UPDATE OF state ON execution_spans
                WHEN OLD.id IN (SELECT span FROM injected_stop)
                BEGIN SELECT RAISE(ABORT, 'injected model stop failure'); END;",
            )?;
        }
        let request = decision(&paused, DecisionChoiceKind::Replan)?;
        checkpoint.send_replace("cleanup receipt and decision");
        let replanned = if matches!(
            scenario,
            Scenario::ShutdownFailure | Scenario::ModelShutdown
        ) {
            // No Replan reservation exists when shutdown takes ownership of both workers.
            if scenario == Scenario::ModelShutdown {
                // An independent writer advanced the run after the actor's last projection.
                sql.execute(
                    "UPDATE orchestration_runs SET rev=rev+1 WHERE id=?1",
                    [&run.run_id],
                )?;
            }
            if scenario == Scenario::ShutdownFailure {
                let gate = require(gate.as_ref())?;
                // Refuse the initial reservation and every detailed fence until
                // a fallback reservation has actually committed. No sleeps:
                // only receipt of the stop signal unlocks the fallback.
                sql.execute_batch("CREATE TABLE fence_retry(allow_reservation INTEGER);
                    CREATE TRIGGER reject_cleanup BEFORE UPDATE OF pins_json ON orchestration_runs
                    WHEN json_type(OLD.pins_json,'$.workflowProgress.cleanup_blocked') IS NULL
                     AND json_type(NEW.pins_json,'$.workflowProgress.cleanup_blocked')='object'
                     AND (NOT EXISTS (SELECT 1 FROM fence_retry)
                          OR json_type(NEW.pins_json,'$.workflowProgress.cleanup_blocked.detail.retainedCheckout') IS NOT NULL)
                    BEGIN SELECT RAISE(ABORT,'injected cleanup write failure'); END;")?;
                let mut retry = replan_cleanup::FenceRetry::new(&sql, gate);
                timeout(Duration::from_secs(30), async {
                    // Drop the first stop future with the verifier still gated.
                    tokio::select! { biased;
                        _ = engine.stop() => return Err("stop skipped the pending verifier".into()),
                        _ = gate.entered.notified() => (),
                    }
                    let stop = engine.stop();
                    tokio::pin!(stop);
                    tokio::select! { biased;
                        _ = &mut stop => return Err("retry lost the actor handle".into()),
                        _ = std::future::ready(()) => (),
                    }
                    retry.release()?;
                    stop.await;
                    Ok::<(), Box<dyn std::error::Error>>(())
                }).await??;
            } else {
                timeout(Duration::from_secs(30), engine.stop()).await?;
            }
            lab.engine()?
                .decide_as(desktop_owner(), Some(lab.config()?), request)
                .await
        } else {
            let stale_request = request.clone();
            let storage_writer = async {
                if let Some(gate) = gate {
                    gate.entered.notified().await;
                    let resolved = lab
                        .db
                        .resolve_decision(
                            &stale_request.decision_id,
                            stale_request.rev,
                            DecisionChoiceKind::Replan,
                            None,
                            None,
                            arr_kernel::storage::repo::decisions::DecisionActor::User,
                        )
                        .await;
                    gate.release.notify_one();
                    assert_eq!(require(resolved.err())?.code, ErrorCode::DecisionStale);
                }
                Ok::<_, Box<dyn std::error::Error>>(())
            };
            let decide = engine.decide_as(desktop_owner(), Some(lab.config()?), request);
            let (result, checked) = timeout(Duration::from_secs(30), async {
                tokio::join!(decide, storage_writer)
            })
            .await?;
            checked?;
            result
        };
        if blocked_scenario {
            let error = require(replanned.err())?;
            if model_receipt_failure {
                assert_eq!(error.code, ErrorCode::ProcessSpawnFailed);
                assert_eq!(error.message, "Injected model tree wait failure");
                assert!(arr_kernel_api::exec::tree_unconfirmed(&error));
                if scenario == Scenario::ModelReceiptFailure {
                    let reader = require(
                        paused
                            .steps
                            .iter()
                            .find(|step| step.workflow_node_id.as_deref() == Some("reader")),
                    )?;
                    let span =
                        require(lab.db.get_span(require(reader.span_id.as_deref())?).await?)?;
                    assert_eq!(
                        span.view.state,
                        SpanState::Failed,
                        "persisted outcome must not authorize Replan"
                    );
                }
            }
            if verifier_failure {
                assert_eq!(error.code, ErrorCode::ProcessSpawnFailed);
                if scenario == Scenario::LegacyCancellation {
                    assert_eq!(
                        require(error.detail.as_ref())?["causeCode"],
                        "CANCELLED_BY_USER"
                    );
                } else {
                    assert_eq!(error.message, "Injected verifier tree wait failure");
                }
            }
            timeout(Duration::from_secs(30), engine.stop()).await?;
            let blocked = lab.db.get_run_view(&run.run_id).await?;
            assert_eq!(blocked.state, OrchestrationState::AwaitingDecision);
            assert_eq!(json!(blocked.error_code), json!(error.code));
            assert_eq!(blocked.replan_count, 0);
            assert_eq!(blocked.steps.len(), paused.steps.len());
            assert_eq!(git_stdout(&checkout, &["rev-parse", "HEAD"])?, old_head);
            let checkpoint: String = sql.query_row(
                "SELECT json_extract(pins_json,'$.workflowProgress') FROM orchestration_runs WHERE id=?1",
                [&run.run_id], |r| r.get(0),
            )?;
            let checkpoint: Value = serde_json::from_str(&checkpoint)?;
            assert!(checkpoint["cleanup_blocked"].is_object());
            assert_eq!(checkpoint["cleanup_blocked"]["code"], json!(error.code));
            if verifier_failure {
                let retained = retained_checkout(&lab, &checkpoint["cleanup_blocked"]["detail"])?;
                let marker = require(retained.parent())?.join("cleanup-pending.json");
                let owner: Value = serde_json::from_slice(&fs::read(marker)?)?;
                assert_eq!(owner["runId"], run.run_id);
                assert!(retained.join(".git").is_file());
                RunService::new(&lab.paths, |_| {})
                    .with_kernel(&lab.kernel()?)
                    .reconcile_card_worktrees(&lab.db)
                    .await?;
                assert!(
                    retained.join(".git").is_file(),
                    "recovery removed an unconfirmed checkout"
                );
                assert!(String::from_utf8(git_stdout(
                    &lab.project,
                    &["worktree", "list", "--porcelain"]
                )?)?
                .contains(&retained.to_string_lossy().replace('\\', "/")));
            }
            assert_eq!(checkpoint["integration_reset_pending"], false);
            let fresh = lab.engine()?;
            let retry = fresh
                .decide_as(
                    desktop_owner(),
                    Some(lab.config()?),
                    decision(&blocked, DecisionChoiceKind::Replan)?,
                )
                .await;
            assert_eq!(require(retry.err())?.code, error.code);
            assert_eq!(git_stdout(&checkout, &["rev-parse", "HEAD"])?, old_head);
            assert_eq!(output_count()?, old_outputs);
            for tree in require(old_jobs)? {
                tree.assert_stopped();
            }
            return Ok(());
        }
        let replanned = replanned?;
        checkpoint.send_replace("replacement plan");
        assert_eq!(replanned.replan_count, 1);
        assert_eq!(replanned.queued_decision_count, 0);
        assert!(!replanned
            .decisions
            .iter()
            .any(|d| d.state == DecisionState::Pending));
        if let Some(jobs) = old_jobs {
            assert!(replanned.steps.iter().any(|step| {
                step.workflow_node_id.as_deref() == Some("reader")
                    && step.state == StepState::Cancelled
            }));
            for tree in jobs {
                tree.assert_stopped();
            }
        }
        if let Some(id) = obsolete {
            assert_eq!(
                sql.query_row(
                    "SELECT state FROM decisions WHERE id=?1 AND queued=0",
                    [id],
                    |r| r.get::<_, String>(0)
                )?,
                "superseded"
            );
        }
        let complete = lab.completed(&run.run_id).await?;
        assert!(complete
            .task_cards
            .iter()
            .all(|c| c.verify_round == Some(0) && c.verify_state == Some(VerifyState::Passed)));
        assert_eq!(
            complete
                .steps
                .iter()
                .filter(|s| s.workflow_node_id.as_deref() == Some("plan"))
                .count(),
            2
        );
        assert!(!complete
            .decisions
            .iter()
            .any(|d| d.kind == DecisionKind::StepFailure));
        if in_flight {
            let reader: Vec<_> = complete
                .steps
                .iter()
                .filter(|step| step.workflow_node_id.as_deref() == Some("reader"))
                .map(|step| step.state)
                .collect();
            assert_eq!(reader, [StepState::Cancelled, StepState::Done]);
        }
        Ok::<(), Box<dyn std::error::Error>>(())
        }).await;
    if let Err(error) = result {
        let diagnostics = match run_id {
            Some(id) => lab.diagnostics(&id).await,
            None => Value::Null,
        };
        return Err(format!("{scenario:?} at {}: {error}; {diagnostics}", *checkpoint.borrow()).into());
    }
    Ok(())
    }).await
}

#[tokio::test]
#[cfg(all(feature = "mod-gates", feature = "mod-isolation"))]
async fn m1_verify_missing_config_only_suggests_and_remembers_skip() -> TestResult {
    let (lab, workflow) = verify_fixture("version = 1\n[defaults]\nmode = 'skip'\n").await?;
    fs::remove_file(lab.project.join(".kordox/verify.toml"))?;
    fs::write(lab.project.join("Cargo.toml"), "[workspace]\n")?;
    rusqlite::Connection::open(&lab.paths.db_path)?.execute(
        "DELETE FROM verify_detected_preferences WHERE project_id=?1",
        [&lab.project_id],
    )?;
    let engine = lab.engine()?;
    let req = lab.request(&workflow.id);
    let run = engine.start(lab.config()?, req.clone()).await?;
    let suggest = lab
        .until(&run.run_id, |v| {
            v.state == OrchestrationState::AwaitingDecision
        })
        .await?;
    assert!(suggest.steps.is_empty());
    assert!(suggest.decisions[0].context.contains("\"cargo\""));
    assert!(suggest.decisions[0].options.iter().any(|o| o.choice
        == DecisionChoiceKind::TrustAndRun
        && o.label == "采纳并运行"
        && o.requires_confirm
        && o.disabled_reason.is_none()));
    let detected = require(
        lab.db
            .verify_profile_by_id(require(suggest.verify_profile_id.as_deref())?)
            .await?,
    )?;
    engine
        .decide_as(
            desktop_owner(),
            Some(lab.config()?),
            decision(&suggest, DecisionChoiceKind::SkipVerify)?,
        )
        .await?;
    assert_eq!(
        lab.completed(&run.run_id).await?.task_cards[0].verify_state,
        Some(VerifyState::Skipped)
    );
    assert!(!lab.project.join(".kordox/verify.toml").exists());
    let rerun = engine.start(lab.config()?, req.clone()).await?;
    assert_eq!(
        lab.completed(&rerun.run_id).await?.task_cards[0].verify_state,
        Some(VerifyState::Skipped)
    );
    fs::write(
        lab.project.join(".kordox/verify.toml"),
        detected.config_toml.as_bytes(),
    )?;
    let actual = engine.start(lab.config()?, req).await?;
    let paused = lab
        .until(&actual.run_id, |v| {
            v.state == OrchestrationState::AwaitingDecision
        })
        .await?;
    let repo = require(
        lab.db
            .verify_profile_by_id(require(paused.verify_profile_id.as_deref())?)
            .await?,
    )?;
    assert_ne!(repo.id, detected.id);
    assert_eq!(repo.config_sha256, detected.config_sha256);
    assert!(paused.steps.is_empty());
    assert_eq!(paused.decisions[0].kind, DecisionKind::VerifyUntrusted);
    assert!(paused.decisions[0]
        .options
        .iter()
        .any(|o| o.choice == DecisionChoiceKind::TrustAndRun));
    engine
        .decide_as(
            desktop_owner(),
            None,
            decision(&paused, DecisionChoiceKind::Stop)?,
        )
        .await?;
    Ok(())
}

#[tokio::test]
#[cfg(all(feature = "mod-gates", feature = "mod-isolation"))]
async fn m1_verify_detected_adoption_is_confirmed_and_does_not_trust_a_repo_file() -> TestResult {
    use arr_kernel::storage::repo::verify_profiles::VerifyProfileSource;
    use arr_kernel_api::verify::VerifyCheckStatus;

    let (lab, workflow) = verify_fixture("version = 1\n").await?;
    let baseline = lab.project.join(".kordox/verify.toml");
    fs::remove_file(&baseline)?;
    rusqlite::Connection::open(&lab.paths.db_path)?.execute(
        "DELETE FROM verify_detected_preferences WHERE project_id=?1",
        [&lab.project_id],
    )?;
    fs::write(
        lab.project.join("Cargo.toml"),
        "[workspace]\n[package]\nname = 'verify-adoption-fixture'\nversion = '0.1.0'\nedition = '2021'\n[lib]\npath = 'fixture.rs'\n",
    )?;
    fs::write(lab.project.join("fixture.rs"), "pub fn fixture() {}\n")?;
    run_git(&lab.project, &["add", "-A"])?;
    run_git(
        &lab.project,
        &[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-m",
            "Detected Cargo test fixture",
        ],
    )?;

    let engine = lab.engine()?;
    let req = lab.request(&workflow.id);
    let run = engine.start(lab.config()?, req.clone()).await?;
    let paused = lab
        .until(&run.run_id, |v| {
            v.state == OrchestrationState::AwaitingDecision
        })
        .await?;
    assert!(paused.steps.is_empty());
    assert!(!lab.script.join("calls.log").exists());
    let choose = decision(&paused, DecisionChoiceKind::TrustAndRun)?;
    let external = trust_phone(&lab, &choose.request_id)?;
    let denied = require(
        engine
            .decide_as(external, Some(lab.config()?), choose)
            .await
            .err(),
    )?;
    assert_eq!(denied.code, ErrorCode::GuardForbidden);
    assert_eq!(require(denied.detail)?["reason"], "DesktopOnly");
    confirmed_decision(&lab, &engine, &paused, DecisionChoiceKind::TrustAndRun).await?;
    let first = lab
        .wait_for(&run.run_id, "detected Cargo check", || async {
            let view = lab.db.get_run_view(&run.run_id).await?;
            let Some(card) = view.task_cards.first() else {
                return Ok(None);
            };
            Ok(lab
                .db
                .card_verifications_for_round(&card.id, 1, 0)
                .await?
                .into_iter()
                .next())
        })
        .await?;
    assert_eq!(first.status, VerifyCheckStatus::Passed, "{first:?}");
    let completed = lab.completed(&run.run_id).await?;
    let card = &completed.task_cards[0];
    let checks = lab
        .db
        .card_verifications_for_round(&card.id, card.attempts, 0)
        .await?;
    assert_eq!(checks.len(), 1);
    assert_eq!(checks[0].check_id, "cargo");
    assert_eq!(checks[0].status, VerifyCheckStatus::Passed, "{checks:?}");
    assert!(!baseline.exists());
    let detected = require(
        lab.db
            .verify_profile_by_id(require(completed.verify_profile_id.as_deref())?)
            .await?,
    )?;
    assert_eq!(detected.source, VerifyProfileSource::Detected);
    assert!(detected.trusted_audit_seq.is_some());
    assert!(lab
        .db
        .latest_trusted_verify_profile(&lab.project_id)
        .await?
        .is_none());

    let again = engine.start(lab.config()?, req.clone()).await?;
    assert_eq!(
        lab.completed(&again.run_id).await?.verify_profile_id,
        Some(detected.id.clone())
    );
    fs::write(&baseline, &detected.config_toml)?;
    let repo = engine.start(lab.config()?, req).await?;
    let paused = lab
        .until(&repo.run_id, |v| {
            v.state == OrchestrationState::AwaitingDecision
        })
        .await?;
    assert!(paused.steps.is_empty());
    let profile = require(
        lab.db
            .verify_profile_by_id(require(paused.verify_profile_id.as_deref())?)
            .await?,
    )?;
    assert_eq!(profile.source, VerifyProfileSource::RepoFile);
    assert_eq!(profile.config_sha256, detected.config_sha256);
    assert_ne!(profile.id, detected.id);
    assert!(profile.trusted_at.is_none());
    engine
        .decide_as(
            desktop_owner(),
            None,
            decision(&paused, DecisionChoiceKind::Stop)?,
        )
        .await?;
    Ok(())
}

#[tokio::test]
#[cfg(all(feature = "mod-gates", feature = "mod-isolation"))]
async fn m1_verify_real_pipes_redact_interleaved_keys_and_multiline_json() -> TestResult {
    let native = fake_cli()?.to_string_lossy().replace('\\', "/");
    let (lab, workflow) = verify_fixture(&format!(
        "version = 1\n[[check]]\nid = 'mixed'\nlevel = 'custom'\nrun = ['{native}', '--mixed-verify-log']\n"
    )).await?;
    let engine = lab.engine()?;
    let run = engine
        .start(lab.config()?, lab.request(&workflow.id))
        .await?;
    let paused = lab
        .until(&run.run_id, |v| {
            v.state == OrchestrationState::AwaitingDecision
        })
        .await?;
    confirmed_decision(&lab, &engine, &paused, DecisionChoiceKind::TrustAndRun).await?;
    let completed = lab.completed(&run.run_id).await?;
    let card = &completed.task_cards[0];
    let checks = lab
        .db
        .card_verifications_for_round(&card.id, card.attempts, 0)
        .await?;
    assert_eq!(checks.len(), 1);
    let excerpt = require(checks[0].excerpt.as_deref())?;
    for hidden in [
        "stdout-key-fragment",
        "stderr-key-fragment",
        "stdout-json-fragment",
        "stderr-json-fragment",
    ] {
        assert!(!excerpt.contains(hidden), "{excerpt}");
    }
    assert!(
        excerpt.contains("stdout diagnostic") && excerpt.contains("stderr diagnostic"),
        "{excerpt}"
    );
    assert_eq!(excerpt.matches("&lt;redacted&gt;").count(), 8, "{excerpt}");
    Ok(())
}

#[tokio::test]
#[cfg(all(feature = "mod-gates", feature = "mod-isolation"))]
async fn m1_verify_write_modes_without_managed_git_fail_before_dispatch_or_run_off() -> TestResult {
    for direct in [false, true] {
        let (lab, workflow) = verify_fixture("version = 1\n").await?;
        if !direct {
            fs::rename(lab.project.join(".git"), lab._dir.path().join("saved-git"))?;
        }
        let mut request = lab.request(&workflow.id);
        if direct {
            request.isolation = Some(serde_json::from_value(json!({"mode":"direct"}))?);
        }
        let engine = lab.engine()?;
        let path = lab.project.join(".kordox/verify.toml");
        for mode in ["required", "advisory"] {
            fs::write(
                &path,
                format!(
                    r#"version = 1
[defaults]
mode = '{mode}'
[[check]]
id = 'version'
level = 'custom'
run = ['git', '--version']
"#
                ),
            )?;
            let error = require(engine.start(lab.config()?, request.clone()).await.err())?;
            assert_eq!(error.code, ErrorCode::ExecutionModeForbidden);
            assert!(error
                .message
                .contains("requires managed Git card worktrees"));
        }
        assert!(!lab.script.join("calls.log").exists());
        let sql = rusqlite::Connection::open(&lab.paths.db_path)?;
        assert_eq!(
            sql.query_row("SELECT count(*) FROM orchestration_runs", [], |r| r
                .get::<_, u32>(0))?,
            0
        );
        fs::remove_file(path)?;
        fs::write(lab.project.join("Cargo.toml"), "[workspace]\n")?;
        sql.execute(
            "DELETE FROM verify_detected_preferences WHERE project_id=?1",
            [&lab.project_id],
        )?;
        if direct {
            let challenge = require(engine.start(lab.config()?, request.clone()).await.err())?;
            assert_eq!(challenge.code, ErrorCode::ConfirmationRequired);
            let detail = require(challenge.detail)?;
            require(request.isolation.as_mut())?.confirm = Some(serde_json::from_value(
                json!({"reason":detail["reason"],"digest":detail["digest"]}),
            )?);
        }
        let run = engine.start(lab.config()?, request).await?;
        let complete = lab.completed(&run.run_id).await?;
        assert!(complete.verify_profile_id.is_none());
        assert!(complete.decisions.is_empty());
        assert_eq!(complete.task_cards[0].verify_state, None);
    }
    Ok(())
}

#[tokio::test]
#[cfg(all(feature = "mod-gates", feature = "mod-isolation"))]
async fn m1_verify_workboard_keeps_decisions_and_verifying_in_one_snapshot() -> TestResult {
    let (lab, workflow) = verify_fixture("version = 1\n[defaults]\nmode = 'skip'\n").await?;
    let engine = lab.engine()?;
    let run = engine
        .start(lab.config()?, lab.request(&workflow.id))
        .await?;
    let trust = lab
        .until(&run.run_id, |v| {
            v.state == OrchestrationState::AwaitingDecision
        })
        .await?;
    confirmed_decision(&lab, &engine, &trust, DecisionChoiceKind::TrustAndRun).await?;
    let complete = lab.completed(&run.run_id).await?;
    engine.shutdown().await;

    let db_path = lab.paths.db_path.clone();
    let card = complete.task_cards[0].id.clone();
    let run = complete.id.clone();
    let (ready, first_write) = tokio::sync::oneshot::channel();
    let writer = tokio::task::spawn_blocking(move || -> rusqlite::Result<()> {
        let mut conn = rusqlite::Connection::open(db_path)?;
        let mut ready = Some(ready);
        for i in 0..120 {
            let tx = conn.transaction()?;
            if i % 2 == 0 {
                tx.execute("UPDATE task_cards SET exec_state='running', verify_state='running' WHERE id=?1", [&card])?;
                tx.execute("INSERT INTO decisions(id,run_id,kind,state,title,context_json,options_json,created_at)
                    VALUES ('board-fixture',?1,'step_failure','pending','Snapshot marker','\"\"','[]',1)", [&run])?;
            } else {
                tx.execute(
                    "UPDATE task_cards SET exec_state='passed', verify_state='passed' WHERE id=?1",
                    [&card],
                )?;
                tx.execute("DELETE FROM decisions WHERE id='board-fixture'", [])?;
            }
            tx.commit()?;
            if let Some(ready) = ready.take() {
                let _ = ready.send(());
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        Ok(())
    });
    let read = async {
        first_write.await?;
        let mut states = [false; 2];
        for _ in 0..100 {
            let board = arr_kernel::telemetry::workboard::snapshot(
                &lab.db,
                BoardSnapshotReq {
                    project_id: Some(lab.project_id.clone()),
                    session_id: None,
                    since: None,
                    limit: 20,
                    only_waiting: false,
                },
            )
            .await?;
            let group = require(
                board
                    .groups
                    .iter()
                    .find(|g| g.run_id.as_ref() == Some(&complete.id)),
            )?;
            let verifying = group
                .lanes
                .iter()
                .flat_map(|lane| &lane.events)
                .any(|event| event.title == "Verifying");
            assert_eq!(group.waiting_count, u32::from(verifying));
            assert_eq!(board.running_sessions, u32::from(verifying));
            states[usize::from(verifying)] = true;
            sleep(Duration::from_millis(2)).await;
        }
        assert_eq!(states, [true, true]);
        Ok::<_, Box<dyn std::error::Error>>(())
    }
    .await;
    writer.await??;
    read
}

#[tokio::test]
#[cfg(all(feature = "mod-gates", feature = "mod-isolation"))]
async fn m1_verify_detached_checks_are_clean_and_resume_only_reuses_matching_results() -> TestResult
{
    use arr_kernel::storage::repo::card_worktrees::State;
    use arr_kernel_api::verify::VerifyCheckStatus;

    let native = fake_cli()?.to_string_lossy().replace('\\', "/");
    // The two external markers coordinate restart without relying on a delay.
    let profile = |started: &str, release: &str| {
        format!(
            r#"version = 1
[defaults]
mode = "advisory"
[[check]]
id = "writes"
level = "custom"
run = ["{native}", "--expect-absent", "ignored.txt", "--write-marker", "first-check.txt"]
[[check]]
id = "must-recheck"
level = "custom"
run = ["{native}", "--expect-absent", "first-check.txt"]
[[check]]
id = "blocks"
level = "custom"
run = ["{native}", "--expect-absent", "ignored.txt", "--expect-absent", "first-check.txt", "--write-marker", "{started}", "--wait-for-file", "{release}"]
"#
        )
    };
    let (lab, workflow) = verify_fixture("version = 1\n").await?;
    let started = lab.script.join("verify-started");
    let release = lab.script.join("verify-release");
    fs::write(
        lab.project.join(".kordox/verify.toml"),
        profile(
            &started.to_string_lossy().replace('\\', "/"),
            &release.to_string_lossy().replace('\\', "/"),
        ),
    )?;
    fs::write(lab.project.join(".gitignore"), "ignored.txt\n")?;
    run_git(&lab.project, &["add", ".gitignore", ".kordox/verify.toml"])?;
    run_git(
        &lab.project,
        &[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-m",
            "Verifier fixtures",
        ],
    )?;
    fs::write(
        lab.script.join("codex.1.ops"),
        "write\tignored.txt\tupdated.txt\n",
    )?;
    let engine = lab.engine()?;
    let run = engine
        .start(lab.config()?, lab.request(&workflow.id))
        .await?;
    let trust = lab
        .until(&run.run_id, |v| {
            v.state == OrchestrationState::AwaitingDecision
        })
        .await?;
    confirmed_decision(&lab, &engine, &trust, DecisionChoiceKind::TrustAndRun).await?;
    lab.wait_for(&run.run_id, "blocked verifier", || async {
        Ok(started.exists().then_some(()))
    })
    .await?;
    let raw_card = require(
        lab.db
            .card_worktrees(&run.run_id)
            .await?
            .into_iter()
            .find(|w| w.state == State::Harvested),
    )?;
    assert!(Path::new(&raw_card.path).join("ignored.txt").is_file());
    let first = lab
        .db
        .card_verifications_for_round(&raw_card.task_card_id, 1, 0)
        .await?;
    assert_eq!(first.len(), 2);
    assert!(first
        .iter()
        .all(|r| r.status == VerifyCheckStatus::Passed && r.harvest_sha == raw_card.harvest_sha));
    engine.shutdown().await;
    let stages = lab
        .paths
        .data_dir
        .join("verifier-worktrees")
        .join(&lab.project_id);
    lab.wait_for(&run.run_id, "shutdown checkout cleanup", || async {
        Ok(fs::read_dir(&stages)
            .is_ok_and(|mut dirs| dirs.next().is_none())
            .then_some(()))
    })
    .await?;

    let stale = stages.join(arr_kernel::ids::new_id());
    let partial = stages.join(arr_kernel::ids::new_id());
    fs::create_dir(&stale)?;
    fs::create_dir(&partial)?;
    let stale_tree = stale.join("tree");
    run_git(
        &lab.project,
        &[
            "worktree",
            "add",
            "--detach",
            "--lock",
            require(stale_tree.to_str())?,
            "HEAD",
        ],
    )?;
    let sql = rusqlite::Connection::open(&lab.paths.db_path)?;
    sql.execute("UPDATE card_verifications SET harvest_sha=?1 WHERE task_card_id=?2 AND check_id='must-recheck'", rusqlite::params!["f".repeat(40), raw_card.task_card_id])?;
    let db = Storage::init(&lab.paths)?;
    let kernel = lab.kernel()?;
    RunService::new(&lab.paths, |_| {})
        .with_kernel(&kernel)
        .reconcile_card_worktrees(&db)
        .await?;
    assert!(fs::read_dir(&stages)?.next().is_none());
    let registered = String::from_utf8(git_stdout(
        &lab.project,
        &["worktree", "list", "--porcelain"],
    )?)?;
    assert!(!registered.contains("verifier-worktrees"));
    fs::write(&release, "resume")?;
    let engine = lab.engine_with_kernel(&kernel);
    let paused = db.get_run_view(&run.run_id).await?;
    engine
        .decide_as(
            desktop_owner(),
            Some(lab.config()?),
            decision(&paused, DecisionChoiceKind::Resume)?,
        )
        .await?;
    let complete = lab.completed(&run.run_id).await?;
    assert_eq!(
        complete.task_cards[0].verify_state,
        Some(VerifyState::Passed)
    );
    let results = db
        .card_verifications_for_round(&raw_card.task_card_id, 1, 0)
        .await?;
    assert_eq!(results.len(), 3);
    for previous in first {
        let result = require(results.iter().find(|r| r.check_id == previous.check_id))?;
        assert_eq!(result.id == previous.id, previous.check_id == "writes");
        assert_eq!(result.harvest_sha, raw_card.harvest_sha);
    }
    assert!(fs::read_dir(&stages)?.next().is_none());
    Ok(())
}

#[tokio::test]
async fn builtin_is_seeded_once_protected_cloneable_and_audited() -> TestResult {
    let lab = Lab::new().await?;
    let (left, right) = tokio::join!(
        lab.db.list_workflow_templates(),
        lab.db.list_workflow_templates()
    );
    let builtin = require(left?.into_iter().next())?;
    assert_eq!(right?.as_slice(), std::slice::from_ref(&builtin));
    assert_eq!(builtin.id, BUILTIN_LAYOUT_DESIGN);
    assert!(builtin.builtin);
    assert_eq!(builtin.nodes.len(), 9);
    validate_workflow_template(&builtin)?;
    let mut attempted = builtin.clone();
    attempted.builtin = false;
    assert_eq!(
        lab.db
            .save_workflow_template(attempted)
            .await
            .err()
            .map(|e| e.code),
        Some(ErrorCode::InvalidArgument)
    );
    assert_eq!(
        lab.db
            .delete_workflow_template(BUILTIN_LAYOUT_DESIGN)
            .await
            .err()
            .map(|e| e.code),
        Some(ErrorCode::InvalidArgument)
    );
    let mut copy = lab
        .db
        .clone_workflow_template(&builtin.id, "Editable workflow".into())
        .await?;
    assert!(!copy.builtin);
    assert_ne!(copy.id, builtin.id);
    assert_eq!(copy.edges, builtin.edges);
    copy.nodes[0].prompt_template = "New prompt".into();
    let copy = lab.db.save_workflow_template(copy).await?;
    assert_eq!(
        lab.db.get_workflow_template(&copy.id).await?,
        Some(copy.clone())
    );
    lab.db.delete_workflow_template(&copy.id).await?;
    let audits = lab.db.list_audit_logs(Some(&copy.id), 10).await?;
    let actions: Vec<_> = audits.iter().map(|a| a.entry.action.as_str()).collect();
    assert_eq!(
        actions,
        ["workflow_deleted", "workflow_saved", "workflow_cloned"]
    );
    assert_eq!(lab.db.list_workflow_templates().await?, [builtin]);
    Ok(())
}

#[test]
fn rejects_invalid_graphs_and_accepts_only_bounded_review_loops() -> TestResult {
    use WorkflowNodeKind::{Execute, Review, Summarize};
    let mut spec = template(
        "validate",
        vec![
            node("work", Execute, None),
            node("review", Review, None),
            node("report", Summarize, None),
        ],
        vec![
            edge("work", "review", None),
            edge("review", "work", Some(WorkflowEdgeCondition::OnReject)),
            edge("review", "report", None),
        ],
    );
    assert!(validate_workflow_template(&spec).is_err());
    spec.gates.push(ReviewGateSpec {
        id: "gate".into(),
        label: "Review".into(),
        review_node_id: "review".into(),
        target_node_id: "work".into(),
        max_rounds: 5,
        on_exhausted: ReviewGateExhaustion::HaltForUser,
        gate_kind: None,
        risk_ack: None,
    });
    validate_workflow_template(&spec)?;
    spec.gates[0].max_rounds = 0;
    validate_workflow_template(&spec)?;
    for (field, value) in [
        ("/gates/0/maxRounds", json!(6)),
        ("/gates/0/targetNodeId", json!("missing")),
        ("/edges/1/condition", json!("always")),
        ("/edges/2/to", json!("review")),
        ("/edges/0/from", json!("missing")),
        ("/nodes/1/id", json!("work")),
        ("/nodes/0/id", json!("bad/id")),
    ] {
        let mut raw = serde_json::to_value(&spec)?;
        *require(raw.pointer_mut(field))? = value;
        assert!(
            validate_workflow_template(&serde_json::from_value(raw)?).is_err(),
            "{field}"
        );
    }
    Ok(())
}

#[tokio::test]
async fn auto_slots_reuse_one_cli_and_run_a_parallel_fanout_fanin_with_replay() -> TestResult {
    use WorkflowNodeKind::{Execute, Proposal, Summarize};
    let lab = Lab::new().await?;
    lab.driver("custom-only", "workflow output\n", true).await?;
    let spec = lab
        .db
        .save_workflow_template(template(
            "parallel",
            vec![
                node("design", Proposal, None),
                node("implement", Execute, None),
                node("docs", Execute, None),
                node("sum", Summarize, None),
            ],
            vec![
                edge("design", "implement", None),
                edge("design", "docs", None),
                edge("implement", "sum", None),
                edge("docs", "sum", None),
            ],
        ))
        .await?;
    let config = lab.config()?;
    let report = preflight::check(
        &lab.db,
        &config,
        &lab.locks,
        PreflightReq {
            confirm: None,
            project_id: lab.project_id.clone(),
            workflow_id: Some(spec.id.clone()),
            targets: vec![],
            execution_mode: None,
            write_isolation: None,
        },
    )
    .await?;
    assert!(report.ready, "{}", serde_json::to_string(&report)?);
    assert_eq!(report.targets.len(), 1);
    assert_eq!(report.targets[0].driver_id, "custom-only");
    let engine = lab.engine()?;
    let run = engine.start(config.clone(), lab.request(&spec.id)).await?;
    let view = lab
        .until(&run.run_id, |view| {
            view.state == OrchestrationState::Completed
        })
        .await?;
    assert_eq!(view.workflow_id.as_deref(), Some(spec.id.as_str()));
    assert_eq!(view.steps.len(), 4);
    for entry in &view.route {
        assert_eq!(entry.alias, "custom-only");
        assert!(require(entry.adjustment.as_deref())?.contains("同工具复用"));
    }
    let first = step(&view, "design")?;
    let implement = step(&view, "implement")?;
    let docs = step(&view, "docs")?;
    let summary = step(&view, "sum")?;
    assert!(first.ended_at <= implement.started_at && first.ended_at <= docs.started_at);
    assert!(implement.started_at < docs.ended_at && docs.started_at < implement.ended_at);
    assert!(implement.ended_at <= summary.started_at && docs.ended_at <= summary.started_at);
    assert_eq!(view.summary_span_id, summary.span_id);
    let turn = require(lab.db.get_turn(&run.turn_id).await?)?;
    assert!(require(turn.reply_text)?.contains("workflow output"));
    lab.db.delete_workflow_template(&spec.id).await?;
    assert_eq!(
        lab.db.get_run_view(&run.run_id).await?.workflow_template,
        Some(spec)
    );
    let bundle = lab.script.join("workflow.zip");
    export::bundle(
        &lab.db,
        lab.paths.data_dir.clone(),
        config.policies.env_strip.clone(),
        OrchExportReq {
            run_id: run.run_id,
            output_path: bundle.to_string_lossy().into_owned(),
        },
    )
    .await?;
    let contents = fs::read(bundle)?;
    assert!(contents
        .windows(b"workflow.json".len())
        .any(|w| w == b"workflow.json"));
    assert!(contents
        .windows(b"workflowNodeId".len())
        .any(|w| w == b"workflowNodeId"));
    engine.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn review_rewinds_then_fuses_and_can_resume_after_reopening_the_database() -> TestResult {
    use WorkflowEdgeCondition::{OnApprove, OnReject};
    use WorkflowNodeKind::{Proposal, Review, Summarize};
    let lab = Lab::new().await?;
    lab.driver("custom-plan", "revised proposal\n", false)
        .await?;
    lab.driver(
        "custom-review",
        include_str!("fixtures/orch_scripts/r3-return.md"),
        false,
    )
    .await?;
    let mut spec = template(
        "reviewed",
        vec![
            node("plan", Proposal, Some("custom-plan")),
            node("review", Review, Some("custom-review")),
            node("report", Summarize, Some("custom-plan")),
        ],
        vec![
            edge("plan", "review", None),
            edge("review", "plan", Some(OnReject)),
            edge("review", "report", Some(OnApprove)),
        ],
    );
    spec.gates.push(ReviewGateSpec {
        id: "r".into(),
        label: "Delivery review".into(),
        review_node_id: "review".into(),
        target_node_id: "plan".into(),
        max_rounds: 2,
        on_exhausted: ReviewGateExhaustion::HaltForUser,
        gate_kind: None,
        risk_ack: None,
    });
    let spec = lab.db.save_workflow_template(spec).await?;
    let config = lab.config()?;
    let engine = lab.engine()?;
    let run = engine.start(config.clone(), lab.request(&spec.id)).await?;
    let paused = lab
        .until(&run.run_id, |v| {
            v.state == OrchestrationState::AwaitingDecision
        })
        .await?;
    assert_eq!(paused.steps.len(), 4);
    assert_eq!(paused.reviews.len(), 2);
    assert!(paused
        .reviews
        .iter()
        .all(|r| r.verdict == Some(ReviewVerdict::ChangesRequested)));
    assert_eq!(paused.steps[2].workflow_node_id.as_deref(), Some("plan"));
    assert_eq!(paused.steps[2].attempt, 2);
    engine.shutdown().await;
    let reopened = Storage::init(&lab.paths)?;
    let exec = exec::services();
    let runs = RunService::new(&lab.paths, |_| {});
    #[cfg(feature = "mod-sandbox")]
    let runs = lab.sandboxed_runs(runs, &exec)?;
    let engine = OrchestratorEngine::new(reopened.clone(), runs, runner::local_with_exec(exec));
    let action = decision(&paused, DecisionChoiceKind::AcceptCurrent)?;
    let result = engine
        .decide_as(desktop_owner(), Some(config), action.clone())
        .await?;
    assert_ne!(result.state, OrchestrationState::AwaitingDecision);
    let replay = engine
        .decide_as(desktop_owner(), None, action.clone())
        .await?;
    assert_eq!(
        serde_json::to_value(&result)?,
        serde_json::to_value(replay)?
    );
    let fresh = OrchDecideReq {
        request_id: arr_kernel::ids::new_id(),
        ..action
    };
    assert_eq!(
        engine
            .decide_as(desktop_owner(), None, fresh)
            .await
            .err()
            .map(|e| e.code),
        Some(ErrorCode::DecisionStale)
    );
    let complete = lab
        .until(&run.run_id, |v| v.state == OrchestrationState::Completed)
        .await?;
    assert_eq!(step(&complete, "report")?.state, StepState::Done);
    assert_eq!(
        complete.decisions[0].choice,
        Some(DecisionChoiceKind::AcceptCurrent)
    );
    engine.shutdown().await;
    Ok(())
}

#[tokio::test]
#[cfg(feature = "mod-isolation")]
async fn write_nodes_share_existing_isolation_guard_and_merge_confirmation() -> TestResult {
    use WorkflowNodeKind::Execute;
    for isolation in [
        WriteIsolationMode::WriteLock,
        WriteIsolationMode::GitWorktree,
    ] {
        let mut lab = Lab::new().await?;
        lab.codex()?;
        let mut writer = node("write", Execute, Some("codex"));
        writer.write_permission = WriteScope::SandboxWrite;
        let mut spec = template("protected", vec![writer], vec![]);
        spec.isolation.write_isolation = isolation;
        let spec = lab.db.save_workflow_template(spec).await?;
        let engine = lab.engine()?;
        let config = lab.config()?;
        let mut req = lab.request(&spec.id);
        req.refs = vec!["source.txt".into()];
        let run = engine.start(config.clone(), req.clone()).await?;
        let paused = lab
            .until(&run.run_id, |v| {
                v.state == OrchestrationState::AwaitingDecision
            })
            .await?;
        assert_eq!(paused.write_isolation, isolation);
        assert_eq!(
            paused.error_code.as_deref(),
            Some("INTERRUPT_GUARD_TRIGGERED")
        );
        let span = require(step(&paused, "write")?.span_id.as_deref())?;
        let record = require(lab.db.get_span(span).await?)?;
        assert_eq!(
            record.view.error_code.as_deref(),
            Some("INTERRUPT_GUARD_TRIGGERED")
        );
        assert!(lab
            .db
            .list_audit_logs(Some(span), 20)
            .await?
            .iter()
            .any(|entry| entry.entry.action == "interrupt_guard_triggered"));
        if isolation == WriteIsolationMode::WriteLock {
            assert_eq!(
                lab.locks
                    .status(lab.project_id.clone())
                    .active_run_id
                    .as_ref(),
                Some(&run.run_id)
            );
            req.session_id = lab
                .db
                .create_session(&lab.project_id, "Competing writer".into())
                .await?
                .id;
            assert_eq!(
                engine
                    .start(config.clone(), req)
                    .await
                    .err()
                    .map(|e| e.code),
                Some(ErrorCode::ProjectWriteLocked)
            );
        } else {
            let worktrees = WorktreeManager::new(&lab.paths.data_dir)
                .with_exec(exec::services())
                .list(&lab.db, lab.project_id.clone())
                .await?;
            assert_eq!(worktrees.len(), 1);
            assert_eq!(worktrees[0].run_id, run.run_id);
        }
        assert_eq!(
            fs::read_to_string(lab.project.join("source.txt"))?,
            "seed\n"
        );
        engine
            .decide_as(
                desktop_owner(),
                Some(config),
                decision(&paused, DecisionChoiceKind::RetryStep)?,
            )
            .await?;
        let complete = lab
            .until(&run.run_id, |v| v.state == OrchestrationState::Completed)
            .await?;
        assert_eq!(complete.steps.len(), 2);
        assert!(complete.task_cards[0]
            .outputs
            .iter()
            .any(|o| o.attempt == 2 && o.rel_path == "source.txt" && o.in_scope));
        let runs = RunService::new(&lab.paths, |_| {}).with_kernel(&lab.kernel()?);
        let rows = lab.db.card_worktrees(&run.run_id).await?;
        use arr_kernel::storage::repo::card_worktrees::State;
        let failed = rows
            .iter()
            .find(|row| row.attempt == 1)
            .ok_or("missing failed attempt")?;
        assert_eq!(failed.state, State::Failed);
        assert!(Path::new(&failed.path).is_dir());
        runs.reconcile_card_worktrees(&lab.db).await?;
        assert!(Path::new(&failed.path).is_dir());
        let sql = rusqlite::Connection::open(&lab.paths.db_path)?;
        sql.execute(
            "UPDATE card_worktrees SET updated_at=0 WHERE id=?1",
            [&failed.id],
        )?;
        runs.reconcile_card_worktrees(&lab.db).await?;
        assert!(!Path::new(&failed.path).exists());
        assert!(lab
            .db
            .card_worktrees(&run.run_id)
            .await?
            .iter()
            .any(|row| row.id == failed.id
                && row.state == State::Discarded
                && row.discarded_at.is_some()));
        assert!(lab
            .locks
            .status(lab.project_id.clone())
            .active_run_id
            .is_none());
        let store = || {
            arrangement_studio::sandbox::FilesystemSandboxStore::new(&lab.paths)
                .with_exec(exec::services())
        };
        let preview = store()
            .merge_preview(
                &lab.db,
                SandboxMergePreviewReq {
                    run_id: run.run_id.clone(),
                    task_card_id: complete.task_cards[0].id.clone(),
                    attempt: Some(2),
                    target_worktree_id: None,
                },
            )
            .await?;
        let mut merge = SandboxMergeReq {
            run_id: run.run_id,
            task_card_id: complete.task_cards[0].id.clone(),
            attempt: Some(2),
            target_worktree_id: None,
            expected_outputs_digest: preview.outputs_digest,
            expected_target_state: preview.target_state,
            expected_target_head: preview.target_head,
            confirm: preview.confirm.clone(),
            idempotency_key: arr_kernel::ids::new_id(),
            approved_out_of_scope_paths: vec![],
            allow_remerge: false,
        };
        merge.confirm.digest = "0".repeat(64);
        assert_eq!(
            store()
                .merge_outputs(&lab.db, &lab.locks, merge.clone())
                .await
                .err()
                .map(|e| e.code),
            Some(ErrorCode::ConfirmDigestMismatch)
        );
        assert_eq!(
            fs::read_to_string(lab.project.join("source.txt"))?,
            "seed\n"
        );
        store()
            .merge_outputs(
                &lab.db,
                &lab.locks,
                SandboxMergeReq {
                    confirm: preview.confirm,
                    ..merge
                },
            )
            .await?;
        assert_eq!(
            fs::read_to_string(lab.project.join("source.txt"))?,
            "updated\n"
        );
        engine.shutdown().await;
    }
    Ok(())
}

#[cfg(all(feature = "mod-context", feature = "mod-isolation"))]
#[tokio::test]
async fn r3_dispatch_reads_complete_harvest_without_polluting_writable_review() -> TestResult {
    use arr_kernel::runner::contract::{
        AbortReason, AgentEventStream, AgentInvokeRequest, ExecutionHandle, ExitInfo, RawLine,
        RunProfile, RunnerEvent, RunnerSet, Transport,
    };
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::mpsc;

    #[derive(Default)]
    struct Replay {
        writes: AtomicUsize,
        reviewed: AtomicUsize,
    }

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
            let missing = || AppError::new(ErrorCode::InvalidArgument, "Missing review fixture");
            let body = if req.profile == RunProfile::SandboxWrite {
                assert!(!req.cwd.join(".kordox/ctx").exists());
                fs::create_dir_all(req.cwd.join(".kordox")).map_err(|_| missing())?;
                let first = self.writes.fetch_add(1, Ordering::SeqCst) == 0;
                fs::write(
                    req.cwd.join(".kordox/user-note.txt"),
                    if first {
                        "ordinary user change\n"
                    } else {
                        "second ordinary change\n"
                    },
                )
                .map_err(|_| missing())?;
                if first {
                    let mut text = Vec::new();
                    for _ in 0..100_000 {
                        text.extend_from_slice(
                            b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789\n",
                        );
                    }
                    // Non-UTF-8 in a Git text hunk is kept verbatim, not replaced.
                    text.extend_from_slice(b"non-utf8: \xff\n");
                    for i in 0..24 {
                        use std::io::Write as _;
                        writeln!(text, "unchanged {i}").map_err(|_| missing())?;
                    }
                    text.extend_from_slice(b"last patch hunk verified\n");
                    fs::write(req.cwd.join("pkg/source.txt"), text).map_err(|_| missing())?;
                }
                "PRIVATE_UPSTREAM_CONVERSATION"
            } else {
                let prompt = fs::read_to_string(&req.prompt_file).map_err(|_| missing())?;
                assert!(
                    prompt.contains("\n\n## pkg/CLAUDE.md\nLEAF_RULE\n\n## CLAUDE.md\nROOT_RULE")
                );
                assert!(!prompt.contains("NATIVE_AGENTS_RULE"));
                assert!(!prompt.contains("PRIVATE_UPSTREAM_CONVERSATION"));
                assert!(!prompt.contains("PRIVATE_AUTHOR_LABEL"));
                assert!(!prompt.contains("sha256="));
                let manifest = prompt
                    .lines()
                    .find_map(|line| line.strip_prefix("Full context: "))
                    .ok_or_else(missing)?;
                let dir = req
                    .cwd
                    .join(manifest)
                    .parent()
                    .ok_or_else(missing)?
                    .to_owned();
                let mut patch = None;
                for entry in fs::read_dir(dir).map_err(|_| missing())? {
                    let path = entry.map_err(|_| missing())?.path();
                    if path.extension().is_some_and(|ext| ext == "patch") {
                        patch = Some(fs::read(path).map_err(|_| missing())?);
                    }
                }
                let patch = patch.ok_or_else(missing)?;
                assert!(patch.len() >= 4 * 1024 * 1024);
                assert!(patch.ends_with(b"+last patch hunk verified\n"));
                assert!(patch
                    .windows(b"+non-utf8: \xff\n".len())
                    .any(|part| part == b"+non-utf8: \xff\n"));
                assert!(!patch.windows(7).any(|part| part == b"sha256="));
                self.reviewed.fetch_add(1, Ordering::SeqCst);
                "reviewed complete evidence"
            };
            let review = format!("{body}\n\n```json arrangement-review/v1\n{{\"verdict\":\"pass\",\"points\":[]}}\n```");
            let line = json!({"type":"item.completed","item":{"id":"answer","type":"agent_message","text":review}});
            let (tx, events) = mpsc::channel(2);
            tx.try_send(Ok(RunnerEvent::RawLine(RawLine {
                stream: TranscriptStream::Stdout,
                bytes: format!("{line}\n").into_bytes(),
                received_at: 0,
            })))
            .map_err(|_| missing())?;
            tx.try_send(Ok(RunnerEvent::Exited(ExitInfo { code: Some(0) })))
                .map_err(|_| missing())?;
            Ok(AgentEventStream {
                handle: ExecutionHandle {
                    span_id: req.span_id,
                },
                events,
                cleanup: None,
            })
        }
    }

    let mut lab = Lab::new().await?;
    lab.codex()?;
    lab.base["executables"]["codex"]["readsAgentsMd"] = json!("live");
    fs::create_dir(lab.project.join("pkg"))?;
    let mut initial = String::from("first line\n");
    for i in 0..24 {
        use std::fmt::Write as _;
        writeln!(initial, "unchanged {i}")?;
    }
    initial.push_str("last original line\n");
    fs::write(lab.project.join("pkg/source.txt"), initial)?;
    fs::write(lab.project.join("CLAUDE.md"), "ROOT_RULE")?;
    fs::write(lab.project.join("pkg/CLAUDE.md"), "LEAF_RULE")?;
    fs::write(lab.project.join("pkg/AGENTS.md"), "NATIVE_AGENTS_RULE")?;
    run_git(&lab.project, &["add", "."])?;
    run_git(
        &lab.project,
        &[
            "-c",
            "user.name=fixture",
            "-c",
            "user.email=f@localhost",
            "commit",
            "-qm",
            "review base",
        ],
    )?;
    let mut write = node("write", WorkflowNodeKind::Execute, Some("codex"));
    write.label = "PRIVATE_AUTHOR_LABEL".into();
    write.write_permission = WriteScope::SandboxWrite;
    let mut writable_review = node("writable-review", WorkflowNodeKind::Review, Some("codex"));
    writable_review.write_permission = WriteScope::SandboxWrite;
    let mut spec = template(
        "context-r3",
        vec![
            write,
            node("r3", WorkflowNodeKind::Review, Some("codex")),
            writable_review,
        ],
        vec![
            edge("write", "r3", None),
            edge("r3", "writable-review", None),
        ],
    );
    for node in &mut spec.nodes {
        node.role_slot = Some("codex".into());
    }
    spec.gates.push(ReviewGateSpec {
        id: "r3".into(),
        label: "Review harvested patch".into(),
        review_node_id: "r3".into(),
        target_node_id: "write".into(),
        max_rounds: 1,
        on_exhausted: ReviewGateExhaustion::HaltForUser,
        gate_kind: Some(ReviewGate::R3),
        risk_ack: None,
    });
    let spec = lab.db.save_workflow_template(spec).await?;
    let mut kernel = arr_kernel::kernel::KernelBuilder::new(lab.db.clone())
        .with_module(Arc::new(arr_drivers::DriversModule))
        .with_module(Arc::new(arr_mod_isolation::IsolationModule))
        .with_module(Arc::new(arr_mod_context::ContextModule::new(
            &lab.paths.data_dir,
        )))
        .build()?;
    kernel.start().await?;
    let replay = Arc::new(Replay::default());
    let exec = exec::services();
    let runs = RunService::new(&lab.paths, |_| {}).with_kernel(&kernel);
    #[cfg(feature = "mod-sandbox")]
    let runs = lab.sandboxed_runs(runs, &exec)?;
    let engine = OrchestratorEngine::new(
        lab.db.clone(),
        runs,
        RunnerSet::with_local(replay.clone()).with_exec(exec),
    )
    .with_context(Some(require(kernel.context())?));
    let mut request = lab.request(&spec.id);
    request.refs = vec!["pkg/source.txt".into()];
    let run = engine.start(lab.config()?, request).await?;
    let view = lab
        .until(&run.run_id, |view| {
            matches!(
                view.state,
                OrchestrationState::Completed
                    | OrchestrationState::AwaitingDecision
                    | OrchestrationState::Failed,
            )
        })
        .await?;
    assert_eq!(
        view.state,
        OrchestrationState::Completed,
        "{}",
        serde_json::to_string(&view)?
    );
    assert!(view
        .reviews
        .iter()
        .any(|review| review.gate == ReviewGate::R3));
    assert_eq!(replay.reviewed.load(Ordering::SeqCst), 1);
    assert_eq!(replay.writes.load(Ordering::SeqCst), 2);
    let outputs: Vec<_> = view
        .task_cards
        .iter()
        .flat_map(|card| &card.outputs)
        .collect();
    assert_eq!(
        outputs
            .iter()
            .filter(|out| out.rel_path == ".kordox/user-note.txt")
            .count(),
        2
    );
    assert!(outputs
        .iter()
        .all(|out| !out.rel_path.starts_with(".kordox/ctx/")));
    engine.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn interrupt_and_whole_run_cancel_stop_inflight_custom_spans() -> TestResult {
    use WorkflowNodeKind::{Execute, Summarize};
    let lab = Lab::new().await?;
    lab.driver("custom-slow", &"progress\n".repeat(16), true)
        .await?;
    let spec = lab
        .db
        .save_workflow_template(template(
            "interruptible",
            vec![
                node("worker", Execute, None),
                node("summary", Summarize, None),
            ],
            vec![edge("worker", "summary", None)],
        ))
        .await?;
    let config = lab.config()?;
    let engine = lab.engine()?;
    let run = engine.start(config.clone(), lab.request(&spec.id)).await?;
    let wait_running = || async {
        Ok::<_, Box<dyn std::error::Error>>(
            timeout(Duration::from_secs(10), async {
                loop {
                    let view = lab.db.get_run_view(&run.run_id).await?;
                    let id = view.steps.last().and_then(|s| s.span_id.as_deref());
                    if let Some(id) = id {
                        if lab
                            .db
                            .get_span(id)
                            .await?
                            .is_some_and(|s| s.view.state == SpanState::Running)
                        {
                            return Ok::<_, AppError>(id.to_owned());
                        }
                    }
                    sleep(Duration::from_millis(15)).await;
                }
            })
            .await??,
        )
    };
    let first = wait_running().await?;
    engine
        .interrupt(OrchInterruptReq {
            run_id: run.run_id.clone(),
            scope: InterruptScope::SubordinatesOnly,
        })
        .await?;
    let paused = lab
        .until(&run.run_id, |v| {
            v.state == OrchestrationState::AwaitingDecision
        })
        .await?;
    assert_eq!(step(&paused, "worker")?.state, StepState::Cancelled);
    assert_eq!(
        require(lab.db.get_span(&first).await?)?.view.state,
        SpanState::Interrupted
    );
    engine
        .decide_as(
            desktop_owner(),
            Some(config),
            decision(&paused, DecisionChoiceKind::RetryStep)?,
        )
        .await?;
    let second = wait_running().await?;
    assert_ne!(first, second);
    engine
        .cancel(OrchCancelReq {
            run_id: run.run_id.clone(),
            reason: Some("fixture complete".into()),
        })
        .await?;
    let ended = lab.db.get_run_view(&run.run_id).await?;
    assert_eq!(ended.state, OrchestrationState::Cancelled);
    assert_eq!(ended.steps.len(), 2);
    assert_eq!(
        require(lab.db.get_span(&second).await?)?.view.state,
        SpanState::Interrupted
    );
    engine.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn binding_requires_confirmation_to_change_vendor_and_respects_policy() -> TestResult {
    let lab = Lab::new().await?;
    lab.driver("custom-fallback", "ready\n", false).await?;
    let engine = lab.engine()?;
    let config = lab.config()?;
    let mut spec = template(
        "bound",
        vec![node(
            "run",
            WorkflowNodeKind::Summarize,
            Some("missing-driver"),
        )],
        vec![],
    );
    lab.db.save_workflow_template(spec.clone()).await?;
    assert_eq!(
        engine
            .start(config.clone(), lab.request(&spec.id))
            .await
            .err()
            .map(|e| e.code),
        Some(ErrorCode::NodeUnavailable)
    );
    let binding = require(spec.nodes[0].binding.as_mut())?;
    binding.allow_cross_vendor_fallback = true;
    lab.db.save_workflow_template(spec.clone()).await?;
    let run = engine.start(config.clone(), lab.request(&spec.id)).await?;
    let view = lab
        .until(&run.run_id, |v| v.state == OrchestrationState::Completed)
        .await?;
    assert!(require(view.route[0].adjustment.as_deref())?
        .contains("已按用户确认回落到 custom-fallback"));
    lab.driver("custom-spare", "ready\n", false).await?;
    lab.db
        .confirm_policy(PolicyUpdateReq {
            confirm: None,
            id: PolicyPresetId::Custom,
            rules: Some(serde_json::from_value(json!({"placementRules":[{
                "id":"block-workflow-device", "enabled":true,
                "selector":{"executable":"custom-fallback","deviceScope":"local"},
                "effect":"deny", "origin":"user"
            }]}))?),
            passthrough_allowlist: None,
        })
        .await?;
    let binding = require(spec.nodes[0].binding.as_mut())?;
    binding.driver_id = Some("custom-fallback".into());
    binding.device_id = Some("local".into());
    lab.db.save_workflow_template(spec.clone()).await?;
    let denied = require(engine.start(config, lab.request(&spec.id)).await.err())?;
    assert_eq!(denied.code, ErrorCode::PlacementRuleDenied);
    assert_eq!(
        denied.detail,
        Some(json!({"ruleId": "block-workflow-device"}))
    );
    engine.shutdown().await;
    Ok(())
}
