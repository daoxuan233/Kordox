#![forbid(unsafe_code)]

#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;

use std::{env, fs, path::Path, sync::Arc, time::Duration};

use arr_kernel::{
    aliases::model::AliasConfig,
    approval::guard::desktop_owner,
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ipc::dto::*,
    orchestrator::{workflow::*, OrchestratorEngine},
    paths::AppPaths,
    projects::write_lock::ProjectWriteLock,
    runner::contract::{
        AbortReason, AgentEventStream, AgentInvokeRequest, ExecutionHandle, ExitInfo, RawLine,
        RunnerEvent, RunnerSet, Transport,
    },
    runs::RunService,
    storage::Storage,
};
use async_trait::async_trait;
use serde_json::{json, Value};
use tokio::sync::mpsc;

type Result<T = ()> = std::result::Result<T, Box<dyn std::error::Error>>;

fn template(limit: u32) -> WorkflowTemplateSpec {
    let mut spec = builtin_layout_design_template();
    spec.id = "fail-closed".into();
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

fn ack(user: bool, blocking: bool) -> ReviewRiskAck {
    ReviewRiskAck {
        acknowledged_by_user: user,
        include_blocking: blocking,
        template_version: Some(17),
    }
}

fn waiver(spec: &mut WorkflowTemplateSpec, user: bool, blocking: bool) {
    spec.gates[0].on_exhausted = ReviewGateExhaustion::AcceptWithRisk;
    spec.gates[0].risk_ack = Some(ack(user, blocking));
}

// Only the driver is scripted. The scheduler, span pump, checkpoints and both ledgers are real.
struct Replay(ReviewVerdict, ReviewSeverity);

#[async_trait]
impl Transport for Replay {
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
        let body = if self.0 == ReviewVerdict::Unparsed {
            "not a review".into()
        } else {
            let review = json!({"verdict": self.0, "points": [{"severity": self.1, "text": "fixture point"}]});
            format!("```json arrangement-review/v1\n{review}\n```")
        };
        let (tx, events) = mpsc::channel(2);
        let line = json!({"type":"item.completed", "item":{"id":"answer", "type":"agent_message", "text": body}});
        let result = RunnerEvent::RawLine(RawLine {
            stream: TranscriptStream::Stdout,
            bytes: format!("{line}\n").into_bytes(),
            received_at: now_utc_ms(),
        });
        for event in [result, RunnerEvent::Exited(ExitInfo { code: Some(0) })] {
            tx.try_send(Ok(event))
                .map_err(|e| AppError::new(ErrorCode::InvalidArgument, e.to_string()))?;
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

struct Lab {
    engine: OrchestratorEngine,
    db: Storage,
    config: Arc<AliasConfig>,
    events: mpsc::UnboundedReceiver<OrchestrationRunView>,
    session: String,
    paths: AppPaths,
    _dir: tempfile::TempDir,
}

impl Lab {
    fn scheduler(
        db: &Storage,
        paths: &AppPaths,
        replay: Replay,
    ) -> (
        OrchestratorEngine,
        mpsc::UnboundedReceiver<OrchestrationRunView>,
    ) {
        let (tx, events) = mpsc::unbounded_channel();
        let engine = OrchestratorEngine::new(
            db.clone(),
            RunService::new(paths, |_| {}),
            RunnerSet::with_local(Arc::new(replay)).with_exec(fake_exec::fake()),
        )
        .with_emitter(move |event| {
            let _ = tx.send(event.data);
        });
        (engine, events)
    }

    async fn new(verdict: ReviewVerdict, severity: ReviewSeverity) -> Result<Self> {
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
        let (engine, events) = Self::scheduler(&db, &paths, Replay(verdict, severity));
        Ok(Self {
            engine,
            db,
            config: Arc::new(serde_json::from_value(config)?),
            session,
            paths,
            events,
            _dir: dir,
        })
    }

    async fn start(&self, spec: &WorkflowTemplateSpec) -> Result<String> {
        let run = self
            .engine
            .start(
                self.config.clone(),
                OrchStartReq {
                    budget: None,
                    confirm: None,
                    session_id: self.session.clone(),
                    workflow_id: Some(spec.id.clone()),
                    prompt: "Review this work.".into(),
                    refs: vec!["source.txt".into()],
                    review: None,
                    mode: RouteMode::Auto,
                    pins: Default::default(),
                    execution: ExecutionMode::Sandbox,
                    write_isolation: None,
                    isolation: None,
                },
            )
            .await?;
        Ok(run.run_id)
    }

    async fn run(spec: WorkflowTemplateSpec, verdict: ReviewVerdict) -> Result<Self> {
        let lab = Self::new(verdict, ReviewSeverity::Major).await?;
        lab.db.save_workflow_template(spec.clone()).await?;
        lab.start(&spec).await?;
        Ok(lab)
    }

    async fn until(
        &mut self,
        predicate: impl Fn(&OrchestrationRunView) -> bool,
    ) -> Result<OrchestrationRunView> {
        tokio::time::timeout(Duration::from_secs(45), async {
            while let Some(view) = self.events.recv().await {
                if view.error_code.is_some() {
                    return Err(format!(
                        "Unexpected scheduler error: {:?} {:?}",
                        view.error_code, view.error_message
                    )
                    .into());
                }
                if predicate(&view) {
                    return Ok(view);
                }
                if matches!(
                    view.state,
                    OrchestrationState::Completed
                        | OrchestrationState::AwaitingDecision
                        | OrchestrationState::Failed
                ) {
                    return Err(format!(
                        "Unexpected state {:?} after {} reviews",
                        view.state,
                        view.reviews.len()
                    )
                    .into());
                }
            }
            Err("Scheduler stopped".into())
        })
        .await?
    }

    async fn paused(&mut self) -> Result<OrchestrationRunView> {
        let view = self
            .until(|v| v.state == OrchestrationState::AwaitingDecision)
            .await?;
        assert_eq!(pending(&view)?.kind, DecisionKind::D4PlanDispute);
        Ok(view)
    }

    async fn complete(&mut self) -> Result<OrchestrationRunView> {
        self.until(|v| v.state == OrchestrationState::Completed)
            .await
    }

    fn historical(&self, spec: &WorkflowTemplateSpec) -> Result {
        rusqlite::Connection::open(&self.paths.db_path)?.execute(
            "INSERT INTO workflow_templates (id, name, builtin, schema_json, updated_at) VALUES (?1, ?2, 0, ?3, 0)",
            rusqlite::params![spec.id, spec.name, serde_json::to_string(spec)?])?;
        Ok(())
    }
}

fn pending(view: &OrchestrationRunView) -> Result<&DecisionView> {
    view.decisions
        .iter()
        .find(|d| d.state == DecisionState::Pending)
        .ok_or_else(|| "No pending decision".into())
}

fn choose(view: &OrchestrationRunView, choice: DecisionChoiceKind) -> Result<OrchDecideReq> {
    let d = pending(view)?;
    Ok(OrchDecideReq {
        request_id: arr_kernel::ids::new_id(),
        confirm: None,
        run_id: view.id.clone(),
        decision_id: d.id.clone(),
        rev: d.rev,
        choice,
        options: None,
        note: None,
    })
}

async fn halts(verdict: ReviewVerdict, spec: WorkflowTemplateSpec) -> Result {
    let mut lab = Lab::run(spec, verdict).await?;
    let view = lab.paused().await?;
    assert_eq!(view.reviews[0].verdict, Some(verdict));
    assert_eq!(view.task_cards[0].exec_state, CardExecState::Reviewing);
    assert!(view.task_cards[0].risk_flags.is_empty());
    assert!(view
        .steps
        .iter()
        .all(|s| s.workflow_node_id.as_deref() != Some("summarize")));
    lab.engine.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn exhausted_changes_requested_halts_by_default() -> Result {
    halts(ReviewVerdict::ChangesRequested, template(1)).await
}
#[tokio::test]
async fn exhausted_blocking_halts_by_default() -> Result {
    halts(ReviewVerdict::Blocking, template(1)).await
}
#[tokio::test]
async fn exhausted_unparsed_halts_by_default() -> Result {
    halts(ReviewVerdict::Unparsed, template(1)).await
}

#[tokio::test]
async fn legacy_continue_halts_and_save_rejected() -> Result {
    let mut raw = serde_json::to_value(template(1))?;
    raw["gates"][0]["onExhausted"] = json!("continue");
    let spec: WorkflowTemplateSpec = serde_json::from_value(raw)?;
    let mut lab = Lab::new(ReviewVerdict::ChangesRequested, ReviewSeverity::Major).await?;
    assert_eq!(
        lab.db
            .save_workflow_template(spec.clone())
            .await
            .err()
            .map(|e| e.code),
        Some(ErrorCode::InvalidArgument)
    );
    lab.historical(&spec)?;
    assert_eq!(
        lab.db
            .clone_workflow_template(&spec.id, "copy".into())
            .await
            .err()
            .map(|e| e.code),
        Some(ErrorCode::InvalidArgument)
    );
    let id = lab.start(&spec).await?;
    let paused = lab.paused().await?;
    lab.engine.stop().await;
    let sql = rusqlite::Connection::open(&lab.paths.db_path)?;
    assert_eq!(sql.execute("UPDATE orchestration_runs SET pins_json=json_set(pins_json, '$.workflowProgress.oldField', true)
        WHERE id=?1 AND json_extract(pins_json, '$.workflowProgress.version')=1", [&id])?, 1);
    (lab.engine, lab.events) = Lab::scheduler(
        &lab.db,
        &lab.paths,
        Replay(ReviewVerdict::ChangesRequested, ReviewSeverity::Major),
    );
    lab.engine
        .decide_as(
            desktop_owner(),
            Some(lab.config.clone()),
            choose(&paused, DecisionChoiceKind::AuthorizeExtraRound)?,
        )
        .await?;
    let again = lab.paused().await?;
    assert_eq!(again.reviews.len(), 2);
    assert_eq!(again.task_cards[0].exec_state, CardExecState::Reviewing);
    lab.engine.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn accept_with_risk_requires_ack() -> Result {
    let mut spec = template(1);
    spec.gates[0].on_exhausted = ReviewGateExhaustion::AcceptWithRisk;
    for ack in [None, Some(ack(false, true))] {
        spec.gates[0].risk_ack = ack;
        let mut lab = Lab::new(ReviewVerdict::ChangesRequested, ReviewSeverity::Major).await?;
        assert!(validate_workflow_template_for_save(&spec).is_err());
        lab.historical(&spec)?;
        lab.start(&spec).await?;
        lab.paused().await?;
        lab.engine.shutdown().await;
    }
    Ok(())
}

#[tokio::test]
async fn blocking_requires_include_blocking() -> Result {
    let mut spec = template(1);
    waiver(&mut spec, true, false);
    halts(ReviewVerdict::Blocking, spec).await
}

#[tokio::test]
async fn unparsed_never_auto_approves() -> Result {
    let mut spec = template(1);
    waiver(&mut spec, true, true);
    halts(ReviewVerdict::Unparsed, spec).await
}

#[tokio::test]
async fn risk_accept_marks_accepted_flag_and_audits() -> Result {
    for verdict in [ReviewVerdict::Blocking, ReviewVerdict::ChangesRequested] {
        let mut spec = template(1);
        waiver(&mut spec, true, verdict == ReviewVerdict::Blocking);
        let mut lab = Lab::run(spec.clone(), verdict).await?;
        let view = lab.complete().await?;
        let card = &lab.db.get_run_view(&view.id).await?.task_cards[0];
        assert_eq!(card.exec_state, CardExecState::Accepted);
        let expected_flags: &[_] = if verdict == ReviewVerdict::Blocking {
            &["review_risk_accepted", "blocking_ignored"]
        } else {
            &["review_risk_accepted"]
        };
        assert_eq!(card.risk_flags, expected_flags);
        let records = lab
            .db
            .list_approval_audit(Default::default(), None, 20)
            .await?;
        let entries: Vec<_> = records
            .iter()
            .filter(|r| r.entry.action == "workflow.review_risk_accepted")
            .collect();
        assert_eq!(entries.len(), 1);
        let audit = &entries[0].entry;
        assert_eq!(
            (
                &audit.target_id,
                audit.actor_kind.as_str(),
                audit.channel.as_str(),
                audit.outcome.as_str()
            ),
            (&card.id, "system", "system", "succeeded")
        );
        assert_eq!(audit.detail["verdict"], json!(verdict));
        assert_eq!(audit.detail["points"], json!(view.reviews[0].points));
        assert_eq!(audit.detail["templateVersion"], 17);
        assert_eq!(audit.detail["ack"], json!(spec.gates[0].risk_ack));
        assert_eq!(
            lab.db.verify_approval_audit_chain().await?.first_broken_seq,
            None
        );
        lab.engine.shutdown().await;
    }
    Ok(())
}

#[tokio::test]
async fn finish_sets_reviewing_when_gated() -> Result {
    let mut lab = Lab::run(template(1), ReviewVerdict::Pass).await?;
    let at_finish = lab
        .until(|v| v.steps.len() == 1 && v.steps[0].state == StepState::Done)
        .await?;
    assert_eq!(at_finish.task_cards[0].exec_state, CardExecState::Reviewing);
    let done = lab.complete().await?;
    assert_eq!(done.task_cards[0].exec_state, CardExecState::Passed);
    assert!(done.task_cards[0].risk_flags.is_empty());
    lab.engine.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn finish_passes_when_ungated() -> Result {
    let mut spec = template(1);
    spec.gates.clear();
    spec.nodes.truncate(1);
    spec.edges.clear();
    let mut lab = Lab::run(spec, ReviewVerdict::Unparsed).await?;
    let done = lab.complete().await?;
    assert_eq!(done.task_cards[0].exec_state, CardExecState::Passed);
    assert!(done.reviews.is_empty());
    lab.engine.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn review_round_records_actual_gate_role_card() -> Result {
    for (id, label, explicit, expected) in [
        ("r3-delivery", "Review", None, ReviewGate::R3),
        ("delivery", "Review R1", None, ReviewGate::R1),
        ("delivery", "Review", None, ReviewGate::R2),
        ("r1", "Review", Some(ReviewGate::R3), ReviewGate::R3),
    ] {
        let mut spec = template(1);
        spec.gates[0].id = id.into();
        spec.gates[0].label = label.into();
        spec.gates[0].gate_kind = explicit;
        let mut lab = Lab::run(spec, ReviewVerdict::Pass).await?;
        let done = lab.complete().await?;
        let round = &done.reviews[0];
        assert_eq!(
            (round.round, round.gate, round.reviewer_role),
            (1, expected, Role::Codex)
        );
        assert_eq!(round.subject_step_id, done.steps[1].subject_step_id);
        assert_eq!(round.task_card_id, done.steps[0].task_card_id);
        assert_eq!(round.task_card_id.as_ref(), Some(&done.task_cards[0].id));
        lab.engine.shutdown().await;
    }
    Ok(())
}

#[tokio::test]
async fn r3_limit_column_clamped_gate_authoritative() -> Result {
    for limit in [0, 1, 3] {
        let mut lab = Lab::run(template(limit), ReviewVerdict::ChangesRequested).await?;
        let view = if limit == 0 {
            lab.until(|v| v.reviews.len() == 3).await?
        } else {
            let v = lab.paused().await?;
            assert_eq!(v.reviews.len(), limit as usize);
            v
        };
        let sql = rusqlite::Connection::open(&lab.paths.db_path)?;
        let stored: u32 = sql.query_row(
            "SELECT r3_limit FROM task_cards WHERE run_id=?1",
            [&view.id],
            |r| r.get(0),
        )?;
        assert_eq!(stored, if limit == 1 { 1 } else { 2 });
        assert_eq!(
            view.workflow_template
                .as_ref()
                .ok_or("missing snapshot")?
                .gates[0]
                .max_rounds,
            limit
        );
        lab.engine.shutdown().await;
    }
    Ok(())
}

#[tokio::test]
async fn zero_rounds_is_unlimited() -> Result {
    let mut spec = template(0);
    spec.nodes[0].write_permission = WriteScope::ReadOnly;
    spec.gates[0].gate_kind = Some(ReviewGate::R2);
    waiver(&mut spec, true, true);
    let mut lab = Lab::run(spec, ReviewVerdict::Blocking).await?;
    let view = lab
        .until(|v| {
            v.steps
                .iter()
                .any(|s| s.workflow_node_id.as_deref() == Some("executor") && s.attempt == 51)
        })
        .await?;
    assert_eq!(view.reviews.len(), 50);
    assert!(view.decisions.is_empty());
    assert!(view
        .steps
        .iter()
        .all(|s| s.workflow_node_id.as_deref() != Some("summarize")));
    lab.engine
        .cancel(OrchCancelReq {
            run_id: view.id,
            reason: None,
        })
        .await?;
    lab.engine.shutdown().await;
    Ok(())
}

fn add_plan(spec: &mut WorkflowTemplateSpec, upstream: bool, kind: WorkflowNodeKind) {
    let mut plan = spec.nodes[0].clone();
    plan.id = "plan".into();
    plan.kind = kind;
    plan.write_permission = WriteScope::ReadOnly;
    spec.nodes.push(plan);
    if upstream {
        spec.edges.push(WorkflowEdge {
            id: "plan-work".into(),
            from: "plan".into(),
            to: "executor".into(),
            condition: None,
            label: None,
        });
    }
}

#[tokio::test]
async fn replan_only_with_upstream_and_quota() -> Result {
    use DecisionChoiceKind::*;
    for (upstream, kind) in [
        (false, WorkflowNodeKind::Proposal),
        (true, WorkflowNodeKind::Proposal),
        (true, WorkflowNodeKind::Synthesis),
    ] {
        let mut spec = template(1);
        add_plan(&mut spec, upstream, kind);
        let mut lab = Lab::run(spec, ReviewVerdict::ChangesRequested).await?;
        let paused = lab.paused().await?;
        let options = &pending(&paused)?.options;
        let choices: Vec<_> = options.iter().map(|o| o.choice).collect();
        if upstream {
            assert_eq!(
                choices,
                [AcceptCurrent, AuthorizeExtraRound, RetryStep, Replan, Stop]
            );
            assert_eq!(
                options.iter().map(|o| o.label.as_str()).collect::<Vec<_>>(),
                [
                    "采纳当前结果",
                    "授权追加一轮评审",
                    "清零轮次后重新评审",
                    "重新规划",
                    "停止编排",
                ]
            );
            lab.engine
                .decide_as(desktop_owner(), None, choose(&paused, Replan)?)
                .await?;
            let again = lab.paused().await?;
            assert_eq!(again.replan_count, 1);
            assert_eq!(
                again
                    .steps
                    .iter()
                    .filter(|s| s.workflow_node_id.as_deref() == Some("plan"))
                    .count(),
                2
            );
            let replan = pending(&again)?
                .options
                .iter()
                .find(|o| o.choice == Replan)
                .ok_or("missing disabled replan option")?;
            assert_eq!(
                replan.disabled_reason.as_deref(),
                Some("每次编排最多重新规划 1 次")
            );
            // The recovered scheduler starts without a write lease.
            lab.engine.stop().await;
            let locks = ProjectWriteLock::default();
            let (engine, events) = Lab::scheduler(
                &lab.db,
                &lab.paths,
                Replay(ReviewVerdict::ChangesRequested, ReviewSeverity::Major),
            );
            (lab.engine, lab.events) = (engine.with_write_locks(locks.clone()), events);
            let error = lab
                .engine
                .decide_as(
                    desktop_owner(),
                    Some(lab.config.clone()),
                    choose(&again, Replan)?,
                )
                .await
                .err()
                .ok_or("expected replan quota rejection")?;
            assert_eq!(error.code, ErrorCode::OrchInvalidTransition);
            assert_eq!(error.message, "Decision choice is unavailable");
            assert_eq!(locks.status(again.project_id.clone()).active_run_id, None);
            assert_eq!(lab.db.get_run_view(&again.id).await?.rev, again.rev);
        } else {
            assert_eq!(
                choices,
                [AcceptCurrent, AuthorizeExtraRound, RetryStep, Stop]
            );
            assert!(lab
                .engine
                .decide_as(desktop_owner(), None, choose(&paused, Replan)?)
                .await
                .is_err());
        }
        lab.engine.shutdown().await;
    }
    Ok(())
}

#[tokio::test]
async fn authorize_extra_round_grants_only_one_more() -> Result {
    let mut lab = Lab::run(template(2), ReviewVerdict::ChangesRequested).await?;
    let paused = lab.paused().await?;
    let id = pending(&paused)?.id.clone();
    assert_eq!(paused.reviews.len(), 2);
    lab.engine
        .decide_as(
            desktop_owner(),
            None,
            choose(&paused, DecisionChoiceKind::AuthorizeExtraRound)?,
        )
        .await?;
    let again = lab.paused().await?;
    assert_eq!(again.reviews.len(), 3);
    assert_eq!(
        again.reviews[2].authorized_by_decision_id.as_ref(),
        Some(&id)
    );
    lab.engine.shutdown().await;
    Ok(())
}

async fn confirm_accept_current(lab: &Lab, view: &OrchestrationRunView) -> Result<OrchDecideReq> {
    let mut req = choose(view, DecisionChoiceKind::AcceptCurrent)?;
    assert!(pending(view)?
        .options
        .iter()
        .any(|o| o.choice == req.choice && o.requires_confirm));
    let error = lab
        .engine
        .decide_as(desktop_owner(), None, req.clone())
        .await
        .err()
        .ok_or("expected confirmation")?;
    assert_eq!(error.code, ErrorCode::ConfirmationRequired);
    let detail = error.detail.ok_or("missing confirmation detail")?;
    assert_eq!(detail["reason"], "accept_blocking_review");
    assert_eq!(detail["tier"], "t2");
    assert_eq!(lab.db.get_run_view(&view.id).await?.rev, view.rev);
    req.options = Some(OrchDecideOptions {
        new_max_tokens: None,
        effort_max: None,
        confirm: Some(serde_json::from_value(detail)?),
        entry_id: None,
    });
    Ok(req)
}

#[tokio::test]
async fn accept_current_requires_confirm_under_blocking() -> Result {
    for (verdict, severity) in [
        (ReviewVerdict::Blocking, ReviewSeverity::Major),
        (ReviewVerdict::ChangesRequested, ReviewSeverity::Blocking),
    ] {
        let mut lab = Lab::new(verdict, severity).await?;
        let spec = lab.db.save_workflow_template(template(1)).await?;
        lab.start(&spec).await?;
        let view = lab.paused().await?;
        let req = confirm_accept_current(&lab, &view).await?;
        lab.engine.decide_as(desktop_owner(), None, req).await?;
        let done = lab.complete().await?;
        let card = &done.task_cards[0];
        assert_eq!(card.exec_state, CardExecState::Accepted);
        assert_eq!(
            card.risk_flags,
            ["review_risk_accepted", "blocking_ignored"]
        );
        let audit = lab
            .db
            .list_approval_audit(Default::default(), None, 10)
            .await?;
        assert!(audit
            .iter()
            .any(|row| row.entry.action == "workflow.review_risk_accepted"
                && row.entry.actor_kind == "user"
                && row.entry.channel == "desktop"
                && row.entry.tier == "t2"
                && row.entry.detail["ack"]["confirm"]["reason"] == "accept_blocking_review"));
        lab.engine.shutdown().await;
    }
    Ok(())
}

#[tokio::test]
async fn audit_failure_rolls_back_card_decision_and_checkpoint() -> Result {
    let mut lab = Lab::run(template(1), ReviewVerdict::Blocking).await?;
    let view = lab.paused().await?;
    let req = confirm_accept_current(&lab, &view).await?;
    let sql = rusqlite::Connection::open(&lab.paths.db_path)?;
    sql.execute_batch("CREATE TRIGGER fail_audit BEFORE INSERT ON approval_audit BEGIN SELECT RAISE(ABORT, 'fixture'); END")?;
    assert!(lab
        .engine
        .decide_as(desktop_owner(), None, req.clone())
        .await
        .is_err());
    let unchanged = lab.db.get_run_view(&view.id).await?;
    assert_eq!(view.rev, unchanged.rev);
    assert_eq!(unchanged.task_cards[0].exec_state, CardExecState::Reviewing);
    assert!(unchanged.task_cards[0].risk_flags.is_empty());
    assert_eq!(pending(&unchanged)?.id, req.decision_id);
    sql.execute_batch("DROP TRIGGER fail_audit")?;
    lab.engine.decide_as(desktop_owner(), None, req).await?;
    lab.complete().await?;
    lab.engine.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn multiple_gates_halt_before_retry_and_retry_before_approval() -> Result {
    for halt in [true, false] {
        let mut spec = template(1);
        add_plan(&mut spec, true, WorkflowNodeKind::Proposal);
        let mut other = spec.gates[0].clone();
        other.id = "plan-review".into();
        other.target_node_id = "plan".into();
        other.gate_kind = Some(ReviewGate::R1);
        other.max_rounds = 2;
        spec.gates.push(other);
        if !halt {
            waiver(&mut spec, true, true);
        }
        let mut lab = Lab::run(spec, ReviewVerdict::Blocking).await?;
        let view = lab.paused().await?;
        assert_eq!(view.task_cards[0].attempts, if halt { 1 } else { 2 });
        assert!(view.task_cards[0].risk_flags.is_empty());
        assert_eq!(
            lab.db
                .list_approval_audit(Default::default(), None, 10)
                .await?
                .len(),
            1
        ); // genesis only
        lab.engine.shutdown().await;
    }
    Ok(())
}

#[tokio::test]
async fn shared_card_waits_for_both_reviewers_and_deduplicates_risk_flags() -> Result {
    let mut spec = template(1);
    waiver(&mut spec, true, true);
    let mut second = spec.nodes[1].clone();
    second.id = "second".into();
    spec.nodes.push(second);
    let mut gate = spec.gates[0].clone();
    gate.id = "second".into();
    gate.review_node_id = "second".into();
    spec.gates.push(gate);
    let exit = spec
        .edges
        .iter_mut()
        .find(|e| e.to == "summarize")
        .ok_or("missing exit")?;
    exit.from = "second".into();
    spec.edges.push(WorkflowEdge {
        id: "between".into(),
        from: "r3".into(),
        to: "second".into(),
        condition: Some(WorkflowEdgeCondition::OnApprove),
        label: None,
    });
    let mut lab = Lab::run(spec, ReviewVerdict::Blocking).await?;
    let partial = lab
        .until(|v| v.reviews.len() == 1 && !v.task_cards[0].risk_flags.is_empty())
        .await?;
    assert_eq!(partial.task_cards[0].exec_state, CardExecState::Reviewing);
    let done = lab.complete().await?;
    assert_eq!(done.task_cards[0].exec_state, CardExecState::Accepted);
    assert_eq!(
        done.task_cards[0].risk_flags,
        ["review_risk_accepted", "blocking_ignored"]
    );
    assert_eq!(
        lab.db
            .list_approval_audit(Default::default(), None, 10)
            .await?
            .iter()
            .filter(|e| e.entry.action == "workflow.review_risk_accepted")
            .count(),
        2
    );
    lab.engine.shutdown().await;
    Ok(())
}

#[test]
fn prop_no_fail_open() {
    use ReviewGateExhaustion::*;
    use ReviewVerdict::*;
    let mut gate = template(1).gates.remove(0);
    for limit in 0..=5 {
        gate.max_rounds = limit;
        for round in 0..=6 {
            for policy in [HaltForUser, LegacyContinue, AcceptWithRisk] {
                gate.on_exhausted = policy;
                for (user, blocking) in [
                    (None, false),
                    (Some(false), false),
                    (Some(false), true),
                    (Some(true), false),
                    (Some(true), true),
                ] {
                    gate.risk_ack = user.map(|u| ack(u, blocking));
                    for verdict in [Pass, ChangesRequested, Blocking, Unparsed] {
                        let expected = match (verdict, limit, round < limit, policy, user, blocking)
                        {
                            (Pass, ..) => GateDecision::Pass,
                            (_, 0, ..) | (_, _, true, ..) => GateDecision::Retry,
                            (ChangesRequested, _, _, AcceptWithRisk, Some(true), _)
                            | (Blocking, _, _, AcceptWithRisk, Some(true), true) => {
                                GateDecision::AcceptWithRisk
                            }
                            _ => GateDecision::Halt,
                        };
                        assert_eq!(
                            gate.evaluate(verdict, round),
                            expected,
                            "{gate:?} {verdict:?} round {round}"
                        );
                    }
                }
            }
        }
    }
}
