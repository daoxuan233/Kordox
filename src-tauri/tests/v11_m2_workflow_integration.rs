#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, OnceLock},
    time::Duration,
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

fn require<T>(value: Option<T>) -> TestResult<T> {
    value.ok_or_else(|| "Missing expected workflow fixture data".into())
}

fn fake_cli() -> TestResult<PathBuf> {
    static BINARY: OnceLock<(tempfile::TempDir, PathBuf)> = OnceLock::new();
    if let Some((_, path)) = BINARY.get() {
        return Ok(path.clone());
    }
    let dir = tempfile::tempdir()?;
    let path = dir
        .path()
        .join(format!("fake-cli{}", env::consts::EXE_SUFFIX));
    let status = Command::new(env::var_os("RUSTC").unwrap_or_else(|| "rustc".into()))
        .args(["--edition=2021", "--crate-name", "fake_cli", "-o"])
        .arg(&path)
        .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("../tools/fake-cli/src/main.rs"))
        .status()?;
    assert!(status.success());
    Ok(BINARY.get_or_init(|| (dir, path)).1.clone())
}

fn run_git(root: &Path, args: &[&str]) -> TestResult {
    let result = Command::new("git").args(args).current_dir(root).output()?;
    assert!(
        result.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    Ok(())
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
        let mut base: Value =
            serde_json::from_str(include_str!("../../config/model-aliases.e2e.json"))?;
        let executables = require(base["executables"].as_object_mut())?;
        for exe in executables.values_mut() {
            exe["enabled"] = json!(false);
        }
        base["runners"]["mac-bridge"]["enabled"] = json!(false);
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

    fn engine(&self) -> OrchestratorEngine {
        OrchestratorEngine::new(
            self.db.clone(),
            RunService::new(&self.paths, |_| {}),
            runner::local_only(),
        )
        .with_write_locks(self.locks.clone())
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
        self.base["executables"]["codex"]["enabled"] = json!(true);
        self.base["executables"]["codex"]["localEnabled"] = json!(true);
        self.base["executables"]["codex"]["command"] = json!(fake_cli()?);
        self.base["executables"]["codex"]["env"] = json!({
            "inherit": true, "set": {"ARR_FAKE_SCENARIO": self.script}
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
            workflow_id: Some(workflow_id.into()),
            session_id: self.session.clone(),
            prompt: "Implement the requested updates.".into(),
            refs: vec![],
            review: None,
            mode: RouteMode::Auto,
            pins: RoutePins::default(),
            execution: ExecutionMode::Sandbox,
            write_isolation: None,
        }
    }

    async fn until(
        &self,
        run: &str,
        predicate: impl Fn(&OrchestrationRunView) -> bool,
    ) -> TestResult<OrchestrationRunView> {
        match timeout(Duration::from_secs(15), async {
            loop {
                let view = self.db.get_run_view(run).await?;
                if predicate(&view) {
                    return Ok::<_, AppError>(view);
                }
                sleep(Duration::from_millis(15)).await;
            }
        })
        .await
        {
            Ok(view) => Ok(view?),
            Err(error) => {
                let view = self.db.get_run_view(run).await?;
                Err(format!("{error}: {}", serde_json::to_string(&view)?).into())
            }
        }
    }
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
        run_id: view.id.clone(),
        decision_id: decision.id.clone(),
        rev: decision.rev,
        choice,
        options: None,
        note: None,
    })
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
    });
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
    let engine = lab.engine();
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
    });
    let spec = lab.db.save_workflow_template(spec).await?;
    let config = lab.config()?;
    let engine = lab.engine();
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
    let engine = OrchestratorEngine::new(
        reopened.clone(),
        RunService::new(&lab.paths, |_| {}),
        runner::local_only(),
    );
    let action = decision(&paused, DecisionChoiceKind::AcceptCurrent)?;
    let result = engine.decide(Some(config), action.clone()).await?;
    assert_ne!(result.state, OrchestrationState::AwaitingDecision);
    assert_eq!(
        engine.decide(None, action).await.err().map(|e| e.code),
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
        let engine = lab.engine();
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
            .decide(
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
        assert!(lab
            .locks
            .status(lab.project_id.clone())
            .active_run_id
            .is_none());
        let merge = SandboxMergeReq {
            run_id: run.run_id,
            task_card_id: complete.task_cards[0].id.clone(),
            attempt: Some(2),
            target_worktree_id: None,
            confirmed: false,
        };
        let store = || arrangement_studio::sandbox::FilesystemSandboxStore::new(&lab.paths);
        assert_eq!(
            store()
                .merge_outputs(&lab.db, &lab.locks, merge.clone())
                .await
                .err()
                .map(|e| e.code),
            Some(ErrorCode::BridgeConfirmRequired)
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
                    confirmed: true,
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
    let engine = lab.engine();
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
        .decide(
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
    let engine = lab.engine();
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
    lab.db
        .update_policy(PolicyUpdateReq {
            id: PolicyPresetId::Strict,
            rules: None,
            passthrough_allowlist: None,
        })
        .await?;
    let binding = require(spec.nodes[0].binding.as_mut())?;
    binding.driver_id = Some("claude".into());
    binding.device_id = Some("local".into());
    lab.db.save_workflow_template(spec.clone()).await?;
    assert_eq!(
        engine
            .start(config, lab.request(&spec.id))
            .await
            .err()
            .map(|e| e.code),
        Some(ErrorCode::LocalAnthropicForbidden)
    );
    engine.shutdown().await;
    Ok(())
}
