//! V3-04: shut down a live local writer, reopen the journal and rerun at the step boundary.
#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

use std::{
    collections::HashSet,
    env, fs,
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
    time::Duration,
};

use arr_kernel::{
    aliases::model::AliasConfig,
    approval::guard::desktop_owner,
    ipc::dto::*,
    kernel::KernelBuilder,
    orchestrator::{events::fold, workflow::*, OrchestratorEngine},
    paths::AppPaths,
    projects::write_lock::ProjectWriteLock,
    runner::{local_with_exec, ExecServices},
    runs::RunService,
    storage::{
        repo::{card_worktrees::State, run_event_blobs},
        Storage,
    },
};
use arr_sandbox::SandboxedLauncher;
use serde_json::{json, Value};
use sysinfo::{Pid, ProcessRefreshKind, ProcessStatus, ProcessesToUpdate, System};
use tokio::time::{sleep, timeout};

const KILL_ITERATIONS: usize = 50;
const CHECKPOINT: Duration = Duration::from_secs(30);
const POLL: Duration = Duration::from_millis(10);
type Result<T = ()> = std::result::Result<T, Box<dyn std::error::Error>>;

fn git(project: &Path, args: &[&str]) -> Result {
    let output = Command::new("git")
        .current_dir(project)
        .args([
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .output()?;
    assert!(
        output.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(())
}

struct Fixture {
    paths: AppPaths,
    script: PathBuf,
    config: Arc<AliasConfig>,
    locks: ProjectWriteLock,
    session: String,
    workflow: String,
}

fn compile_cli(root: &Path) -> Result<PathBuf> {
    let binary = root.join(format!("fake-cli{}", env::consts::EXE_SUFFIX));
    let status = Command::new(env::var_os("RUSTC").unwrap_or_else(|| "rustc".into()))
        .args(["--edition=2021", "--crate-name", "fake_cli", "-o"])
        .arg(&binary)
        .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("../tools/fake-cli/src/main.rs"))
        .status()?;
    assert!(status.success(), "compiling fake-cli: {status}");
    Ok(binary)
}

impl Fixture {
    async fn new(root: &Path, binary: &Path) -> Result<(Self, Storage)> {
        fs::create_dir(root)?;
        let project = root.join("p");
        let script = root.join("s");
        fs::create_dir(&project)?;
        fs::create_dir(&script)?;
        git(&project, &["init", "-b", "main"])?;
        git(&project, &["config", "core.autocrlf", "false"])?;
        fs::write(project.join("source.txt"), "seed\n")?;
        git(&project, &["add", "source.txt"])?;
        git(&project, &["commit", "-m", "Seed"])?;

        let paths = AppPaths {
            data_dir: root.join("d"),
            db_path: root.join("d/test.db"),
            log_dir: root.join("log"),
            config_dir: root.join("config"),
            aliases_path: root.join("aliases.json"),
            temp_dir: root.join("tmp"),
            sandbox_work_dir: root.join("d/sandbox-work"),
        };
        let db = Storage::init(&paths)?;
        let project = db
            .create_project("V3-04".into(), project.to_string_lossy().into_owned())
            .await?;
        let session = db.create_session(&project.id, "Real kill".into()).await?.id;
        let sql = rusqlite::Connection::open(&paths.db_path)?;
        sql.execute(
            "INSERT INTO verify_detected_preferences(project_id,skip) VALUES (?1,1)",
            [&project.id],
        )?;

        // Use the native Codex fixture profile, not a claim of OS sandbox availability.
        let mut config: Value =
            serde_json::from_str(include_str!("../../config/model-aliases.e2e.json"))?;
        let codex = &mut config["executables"]["codex"];
        codex["command"] = json!(binary);
        codex["env"] =
            json!({"inherit":true, "set":{"ARR_FAKE_SCENARIO":script,"ARR_FAKE_WORK_ROOT":root}});
        let mut caps = ExeCaps::default();
        caps.headless_edit.declared = Some(true);
        caps.headless_edit.verified = Some(serde_json::from_value(json!({
            "via":"probe:local","at":1,"probeVersion":ExeCaps::PROBE_VERSION
        }))?);
        caps.sandbox.declared = Some(serde_json::from_value(json!({
            "kind":"native","name":"workspace-write","flags":codex["profiles"]["sandbox-write"]["extraArgs"]
        }))?);
        caps.sandbox.verified = caps.headless_edit.verified.clone();
        sql.execute("INSERT INTO exe_caps(executable_id,device_id,caps_json,probe_version,verified_via,verified_at)
            VALUES ('codex','local',?1,?2,'probe:local',1)",
            rusqlite::params![serde_json::to_string(&caps)?, ExeCaps::PROBE_VERSION])?;

        let workflow = db
            .save_workflow_template(WorkflowTemplateSpec {
                id: "real-kill".into(),
                name: "Real kill".into(),
                description: String::new(),
                builtin: false,
                dispatcher: DispatcherPolicy {
                    enabled: true,
                    summary_model: None,
                    effort: None,
                },
                nodes: vec![WorkflowNode {
                    id: "write".into(),
                    label: "Write".into(),
                    kind: WorkflowNodeKind::Execute,
                    role_slot: None,
                    write_permission: WriteScope::SandboxWrite,
                    prompt_template: "Update source.txt".into(),
                    binding: Some(NodeBinding {
                        driver_id: Some("codex".into()),
                        ..Default::default()
                    }),
                    x: 0.,
                    y: 0.,
                }],
                edges: vec![],
                gates: vec![],
                isolation: IsolationDefaults {
                    execution: ExecutionMode::Sandbox,
                    write_isolation: WriteIsolationMode::WriteLock,
                },
                updated_at: 0,
            })
            .await?
            .id;
        Ok((
            Self {
                paths,
                script,
                config: Arc::new(serde_json::from_value(config)?),
                locks: ProjectWriteLock::default(),
                session,
                workflow,
            },
            db,
        ))
    }

    fn engine(&self, db: &Storage) -> Result<OrchestratorEngine> {
        let kernel = KernelBuilder::new(db.clone())
            .with_module(Arc::new(arr_drivers::DriversModule))
            .with_module(Arc::new(arr_mod_isolation::IsolationModule))
            .build()?;
        let services = ExecServices::from_capabilities(kernel.capabilities());
        // DriversModule supplies the real ProcessSupervisor (job on Windows, group on Unix).
        let exec = ExecServices::new(
            Arc::new(SandboxedLauncher::new(services.process()?.clone())),
            services.drivers()?.clone(),
        );
        Ok(OrchestratorEngine::new(
            db.clone(),
            RunService::new(&self.paths, |_| {}).with_kernel(&kernel),
            local_with_exec(exec),
        )
        .with_write_locks(self.locks.clone()))
    }

    fn request(&self) -> OrchStartReq {
        OrchStartReq {
            session_id: self.session.clone(),
            workflow_id: Some(self.workflow.clone()),
            prompt: "Update source.txt".into(),
            refs: vec!["source.txt".into()],
            mode: RouteMode::Auto,
            pins: RoutePins::default(),
            execution: ExecutionMode::Sandbox,
            review: None,
            budget: None,
            confirm: None,
            write_isolation: None,
            isolation: None,
        }
    }

    fn script_attempt(&self, n: usize, interrupt: bool) -> Result {
        fs::write(
            self.script.join(format!("codex.{n}.jsonl")),
            include_str!("fixtures/orch_scripts/codex.jsonl"),
        )?;
        fs::write(self.script.join("marker"), format!("attempt {n}\n"))?;
        let children = if interrupt { "children\n" } else { "" };
        fs::write(
            self.script.join(format!("codex.{n}.ops")),
            format!("{children}write\tsource.txt\tmarker\n"),
        )?;
        Ok(())
    }

    async fn exercise(&self, mut db: Storage, kills: usize) -> Result<usize> {
        self.script_attempt(1, true)?;
        let mut engine = self.engine(&db)?;
        let run = engine
            .start(self.config.clone(), self.request())
            .await?
            .run_id;
        let mut attempts = Vec::new();
        for n in 1..=kills {
            let live = timeout(CHECKPOINT, self.live_tree(&db, &run, n)).await;
            // AppShutdown aborts the supervised CLI and drains its pipes, leaving
            // the span for Storage::init to classify on restart.
            timeout(CHECKPOINT, engine.shutdown())
                .await
                .map_err(|_| format!("shutting down writer {n}"))?;
            let (span, tree) = live.map_err(|_| format!("waiting for live tree {n}"))??;
            tree.assert_gone().await?;
            assert!(!self.paths.span_sandbox_dir(&span)?.exists());

            db = Storage::init(&self.paths)?;
            let stopped = db
                .get_span(&span)
                .await?
                .ok_or("lost interrupted span")?
                .view;
            assert_eq!(stopped.state, SpanState::Interrupted);
            assert_eq!(stopped.error_code.as_deref(), Some("APP_RESTARTED"));
            assert!(stopped.ended_at.is_some());
            let rows = db.card_worktrees(&run).await?;
            assert_eq!(rows.len(), n);
            for row in rows {
                assert_eq!(row.state, State::Failed);
                assert_eq!(row.integrity["treeUnconfirmed"], false);
                assert!(row.harvest_sha.is_none());
                assert_eq!(
                    fs::read_to_string(Path::new(&row.path).join("source.txt"))?,
                    format!("attempt {}\n", row.attempt)
                );
            }

            let view = db.get_run_view(&run).await?;
            let decision = view
                .decisions
                .iter()
                .find(|d| d.kind == DecisionKind::AppRestarted && d.state == DecisionState::Pending)
                .ok_or("missing restart decision")?;
            self.script_attempt(n + 1, n < kills)?;
            engine = self.engine(&db)?;
            engine
                .decide_as(
                    desktop_owner(),
                    Some(self.config.clone()),
                    OrchDecideReq {
                        request_id: arr_kernel::ids::new_id(),
                        run_id: run.clone(),
                        decision_id: decision.id.clone(),
                        rev: decision.rev,
                        choice: DecisionChoiceKind::Resume,
                        confirm: None,
                        options: None,
                        note: None,
                    },
                )
                .await?;
            attempts.push((span, decision.id.clone()));
        }

        // Let the final boundary rerun publish a real harvest and merge it into
        // the same run worktree, with all interrupted checkouts still retained.
        let result = timeout(CHECKPOINT, async {
            loop {
                let view = db.get_run_view(&run).await?;
                if view.ended_at.is_some() || view.state == OrchestrationState::AwaitingDecision {
                    return Ok::<_, arr_kernel::error::AppError>(view);
                }
                sleep(Duration::from_millis(100)).await;
            }
        })
        .await;
        timeout(CHECKPOINT, engine.shutdown())
            .await
            .map_err(|_| "shutting down final rerun")?;
        let done = result.map_err(|_| "waiting for final harvest and merge")??;
        assert_eq!(done.state, OrchestrationState::Completed, "{}", json!(done));
        let (retry, cancelled) = done.steps.split_last().ok_or("missing boundary rerun")?;
        assert_eq!(cancelled.len(), attempts.len());
        for (step, (span, _)) in cancelled.iter().zip(&attempts) {
            assert_eq!(step.span_id.as_ref(), Some(span));
            assert_eq!(step.state, StepState::Cancelled);
        }
        assert_eq!(retry.state, StepState::Done);
        let fresh = retry.span_id.as_deref().ok_or("missing rerun span")?;
        assert_eq!(
            db.get_span(fresh).await?.ok_or("lost rerun")?.view.state,
            SpanState::Done
        );
        let rows = db.card_worktrees(&run).await?;
        let merged = rows
            .iter()
            .find(|r| r.attempt == retry.attempt)
            .ok_or("missing retry checkout")?;
        assert_eq!(merged.state, State::MergedToRun);
        assert!(merged.discarded_at.is_some());
        let sha = merged.harvest_sha.as_deref().ok_or("missing harvest SHA")?;
        assert_eq!(
            fs::read_to_string(
                self.paths
                    .data_dir
                    .join("worktrees")
                    .join(&run)
                    .join("source.txt")
            )?,
            format!("attempt {}\n", kills + 1)
        );
        check_journal(&db, &self.paths.db_path, &run, &attempts, fresh, sha).await?;
        Ok(attempts.len())
    }

    async fn live_tree(&self, db: &Storage, run: &str, n: usize) -> Result<(String, Tree)> {
        #[derive(serde::Deserialize)]
        struct Invocation {
            n: usize,
            pid: u32,
            cwd: PathBuf,
        }

        // Wait for a complete invocation record, then the write following
        // "children". No SQLite polling while Git is provisioning the checkout.
        let log = self.script.join("calls.log");
        let call: Invocation = loop {
            if let Ok(text) = fs::read_to_string(&log) {
                if let Some(line) = text.strip_suffix('\n').and_then(|s| s.lines().nth(n - 1)) {
                    break serde_json::from_str(line)?;
                }
            }
            sleep(POLL).await;
        };
        assert_eq!(call.n, n);
        let marker = format!("attempt {n}\n");
        let file = call.cwd.join("source.txt");
        let tree = loop {
            if fs::read_to_string(&file).ok().as_ref() == Some(&marker) {
                if let Some(tree) = Tree::capture(Pid::from_u32(call.pid)) {
                    break tree;
                }
            }
            sleep(POLL).await;
        };
        let view = db.get_run_view(run).await?;
        let span = view
            .steps
            .get(n - 1)
            .and_then(|s| s.span_id.as_ref())
            .ok_or("missing writer step")?;
        let row = db
            .card_worktrees(run)
            .await?
            .into_iter()
            .find(|r| r.attempt as usize == n)
            .ok_or("missing writer checkout")?;
        assert_eq!(row.state, State::Executing);
        assert_eq!(
            dunce::canonicalize(call.cwd)?,
            dunce::canonicalize(row.path)?
        );
        assert_eq!(
            db.get_span(span).await?.ok_or("missing writer")?.view.state,
            SpanState::Running
        );
        Ok((span.clone(), tree))
    }
}

// The script's "children" op starts a --spawn-children 1 process of depth 3.
// Observe all five live processes before requesting shutdown, not just the marker.
struct Tree(Vec<(Pid, u64)>);

impl Tree {
    fn capture(root: Pid) -> Option<Self> {
        let mut system = System::new();
        system.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing().without_tasks(),
        );
        let mut members = Vec::new();
        let mut pid = root;
        // All descendants re-exec the same binary. In particular, don't walk a
        // console host or an unrelated process with a stale Windows parent PID.
        let name = system.process(root)?.name();
        loop {
            let process = system.process(pid)?;
            if process.status() == ProcessStatus::Zombie {
                return None;
            }
            members.push((pid, process.start_time()));
            let mut children = system
                .processes()
                .values()
                .filter(|p| p.parent() == Some(pid) && p.name() == name);
            let Some(child) = children.next() else { break };
            if children.next().is_some() {
                return None;
            }
            pid = child.pid();
        }
        (members.len() == 5).then_some(Self(members))
    }

    async fn assert_gone(&self) -> Result {
        let pids: Vec<_> = self.0.iter().map(|&(pid, _)| pid).collect();
        timeout(Duration::from_secs(5), async {
            loop {
                // Reparenting cannot hide a survivor. Allow init to reap transient zombies.
                let mut system = System::new();
                system.refresh_processes_specifics(
                    ProcessesToUpdate::Some(&pids),
                    true,
                    ProcessRefreshKind::nothing(),
                );
                if self.0.iter().all(|&(pid, start)| {
                    system.process(pid).is_none_or(|p| p.start_time() != start)
                }) {
                    break;
                }
                sleep(POLL).await;
            }
        })
        .await
        .map_err(|_| format!("process tree not reaped: {pids:?}"))?;
        Ok(())
    }
}

async fn check_journal(
    db: &Storage,
    db_path: &Path,
    run: &str,
    attempts: &[(String, String)],
    fresh: &str,
    sha: &str,
) -> Result {
    let mut events = db.events_since(run, 0, 10_000).await?;
    let sql =
        rusqlite::Connection::open_with_flags(db_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let mut keys = HashSet::new();
    for (i, event) in events.iter_mut().enumerate() {
        assert_eq!(event.seq, i as i64 + 1);
        if let Some(key) = &event.idempotency_key {
            assert!(keys.insert(key), "replayed event key {key}");
        }
        // Longer restart histories can spill payloads to blobs. Replay the
        // verified JSON, not the storage reference returned by events_since.
        if let Some(blob) = event.payload["blob"].as_str() {
            let body = run_event_blobs::get(&sql, run, blob)?.ok_or("missing journal blob")?;
            assert_eq!(event.payload["bytes"], body.len());
            event.payload = serde_json::from_slice(&body)?;
        }
    }
    drop(sql);
    let replay = fold(None, &events).map_err(|e| format!("journal replay failed: {e:?}"))?;
    assert_eq!(replay.state, OrchestrationState::Completed);
    let by_kind = |kind: &str| events.iter().filter(|e| e.kind == kind).collect::<Vec<_>>();
    let dispatches = by_kind("step.dispatched");
    let interruptions = by_kind("run.interrupted");
    let resolutions = by_kind("decision.resolved");
    assert_eq!(dispatches.len(), attempts.len() + 1);
    assert_eq!(interruptions.len(), attempts.len());
    assert_eq!(resolutions.len(), attempts.len());

    let audit = db.list_audit_logs(Some(run), 500).await?;
    let approvals = db
        .list_approval_audit(Default::default(), None, 500)
        .await?;
    assert_eq!(
        db.verify_approval_audit_chain().await?.first_broken_seq,
        None
    );
    for (i, (span, decision)) in attempts.iter().enumerate() {
        assert_eq!(dispatches[i].payload["span"], *span);
        assert!(
            dispatches[i].seq < interruptions[i].seq
                && interruptions[i].seq < resolutions[i].seq
                && resolutions[i].seq < dispatches[i + 1].seq
        );
        assert_eq!(interruptions[i].payload["spans"], json!([span]));
        assert_eq!(resolutions[i].payload["decision"], *decision);
        assert_eq!(resolutions[i].payload["choice"], "resume");
        let mut resumes = audit
            .iter()
            .filter(|a| a.entry.action == "workflow_decision_resolved")
            .filter_map(|a| a.entry.payload.as_ref())
            .filter(|p| p["decisionId"] == *decision);
        let payload = resumes.next().ok_or("missing resume audit")?;
        assert!(resumes.next().is_none());
        assert_eq!(payload["choice"], "resume");
        assert!(approvals
            .iter()
            .any(|a| payload["approvalAuditSeq"] == a.seq
                && a.entry.target_id == *decision
                && a.entry.action == "decision.resolve"));
    }
    let last = dispatches[attempts.len()];
    assert_eq!(last.payload["span"], fresh);
    assert!(by_kind("harvest.recorded")
        .iter()
        .any(|e| e.payload["harvestSha"] == sha && e.seq > last.seq));
    Ok(())
}

#[tokio::test]
async fn v3_04_50_real_process_tree_kills_and_recovery() -> Result {
    let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("target");
    fs::create_dir_all(&scratch)?;
    let dir = tempfile::tempdir_in(scratch)?;
    let root = dunce::canonicalize(dir.path())?;
    let cli = compile_cli(&root)?;
    // Keep enough restarts per journal to exercise blob replay, without
    // launching five concurrent Git harvests on Windows.
    let workers = std::thread::available_parallelism()?.get().clamp(2, 3);
    let local = tokio::task::LocalSet::new();
    let mut jobs = Vec::new();
    for worker in 0..workers {
        let base = root.join(worker.to_string());
        let cli = cli.clone();
        jobs.push(local.spawn_local(async move {
            let (fixture, db) = Fixture::new(&base, &cli).await?;
            let kills = (worker..KILL_ITERATIONS).step_by(workers).count();
            fixture.exercise(db, kills).await
        }));
    }
    local.await;
    let mut verified = 0;
    for job in jobs {
        verified += job.await??;
    }
    assert_eq!(verified, KILL_ITERATIONS);
    assert!(verified >= 50);
    println!("V3-04: {verified} real process trees killed and recovered; 0 survivors");
    Ok(())
}
