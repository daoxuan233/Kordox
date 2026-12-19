#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;

use arr_kernel::{
    aliases::model::AliasConfig,
    approval::guard::desktop_owner,
    ipc::dto::*,
    orchestrator::{workflow::*, OrchestratorEngine},
    paths::AppPaths,
    runner,
    runs::RunService,
    storage::Storage,
};
use arr_kernel::{
    error::{AppError, ErrorCode},
    policy::{PlacementTarget, PolicyEngine},
};
use arr_kernel_api::{ConfirmGate, ConfirmReason};
use serde_json::json;
use serde_json::Value;
use std::{sync::Arc, time::Duration};

#[test]
fn rejects_reuse_across_runs_and_cards() -> Result<(), Box<dyn std::error::Error>> {
    let policy = PolicyEngine::new(serde_json::from_value(json!({
        "id":"custom","active":true,"updatedAt":1,"passthroughAllowlist":{},
        "rules":{"placementRules":[{
            "id":"ask","enabled":true,"effect":"confirm","origin":"user",
            "selector":{"deviceScope":"any"}
        }]}
    }))?);
    let target = PlacementTarget::new(Some("provider"), "cli", Some("model"), "local", true);
    let check = |run: &str, card: &str, gate: Option<&ConfirmGate>| -> Result<(), AppError> {
        policy.check_placement(target, &json!({"runId":run,"cardKey":card}), gate)
    };
    let error = check("a", "first", None).unwrap_err();
    assert_eq!(error.code, ErrorCode::ConfirmationRequired);
    let gate = ConfirmGate {
        reason: ConfirmReason::PlacementConfirm,
        digest: error.detail.ok_or("missing detail")?["digest"]
            .as_str()
            .ok_or("digest")?
            .into(),
    };
    check("a", "first", Some(&gate))?;
    for (run, card) in [("b", "first"), ("a", "second")] {
        assert_eq!(
            check(run, card, Some(&gate)).unwrap_err().code,
            ErrorCode::ConfirmDigestMismatch
        );
    }
    Ok(())
}

async fn exercise(
    switch: bool,
    unverified: bool,
    queue: bool,
) -> Result<(), Box<dyn std::error::Error>> {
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
    let mut reviewer = raw["executables"]["agy"].clone();
    reviewer["command"] = json!(std::env::current_exe()?);
    raw["executables"]["reviewer"] = reviewer;
    raw["aliases"]["hydrogen"]["executable"] = json!("reviewer");
    raw["aliases"]["carbon"]["executable"] = json!("reviewer");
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
    let seat = |alias: &str, effort| ExecutionSeat {
        executable_id: "reviewer".into(),
        alias_id: alias.into(),
        device_id: "local".into(),
        effort,
    };
    spec.nodes[0].binding = Some(NodeBinding {
        seats: vec![seat("hydrogen", Effort::Low), seat("carbon", Effort::High)],
        allow_unverified_models: unverified,
        ..Default::default()
    });
    if unverified {
        raw["aliases"]["hydrogen"]["efforts"]["low"]["verified"] = json!("pending");
    } else {
        // No rule during orch_start. Install one only once the node is pending.
        rusqlite::Connection::open(&paths.db_path)?.execute_batch(r#"
            CREATE TRIGGER ask_after_plan AFTER INSERT ON orchestration_steps BEGIN
            UPDATE policy_profiles SET rules_json='{"placementRules":[{"id":"runtime","enabled":true,
              "effect":"confirm","origin":"user","selector":{"deviceScope":"local","model":"controller"}}]}'
            WHERE active=1; END;
        "#)?;
    }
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
    let id = engine.start(config.clone(), req).await?.run_id;
    let decision = tokio::time::timeout(Duration::from_secs(15), async {
        while let Some(view) = events.recv().await {
            if let Some(d) = view
                .decisions
                .into_iter()
                .find(|d| d.state == DecisionState::Pending)
            {
                return Some(d);
            }
        }
        None
    })
    .await?
    .ok_or("missing confirmation")?;
    assert_eq!(decision.kind, DecisionKind::SeatConfirm);
    let context: Value = serde_json::from_str(&decision.context)?;
    assert_eq!(context["runId"], id);
    assert_eq!(context["seat"]["deviceId"], "local");
    assert_eq!(context["cardKey"], "summarize");
    if !unverified {
        assert_eq!(context["rule"]["id"], "runtime");
    }
    use DecisionChoiceKind::*;
    assert_eq!(
        decision
            .options
            .iter()
            .map(|option| option.choice)
            .collect::<Vec<_>>(),
        [ConfirmSeat, SwitchSeat, Stop]
    );
    if queue {
        use arr_kernel::storage::repo::decisions::{DecisionWrite, NewDecision};
        let later = arr_kernel::ids::new_id();
        let current = db.get_run_view(&id).await?;
        db.apply_transition(
            &id,
            current.rev,
            Default::default(),
            vec![],
            vec![],
            vec![DecisionWrite::Insert(NewDecision {
                id: later.clone(),
                kind: DecisionKind::SeatConfirm,
                title: "Second seat".into(),
                context: decision.context.clone(),
                options: decision.options.clone(),
                step_id: decision.step_id.clone(),
                task_card_id: decision.task_card_id.clone(),
                anchor_span_id: None,
            })],
            vec![],
        )
        .await?;
        let sql = rusqlite::Connection::open(&paths.db_path)?;
        assert_eq!(
            sql.query_row(
                "SELECT count(*) FROM decisions WHERE run_id=?1 AND state='pending'",
                [&id],
                |row| row.get::<_, i64>(0)
            )?,
            1
        );
        assert!(sql.query_row(
            "SELECT queued FROM decisions WHERE id=?1",
            [&later],
            |row| row.get::<_, bool>(0)
        )?);
        engine.shutdown().await;
        return Ok(());
    }
    let mut answer = OrchDecideReq {
        request_id: arr_kernel::ids::new_id(),
        run_id: id.clone(),
        decision_id: decision.id,
        rev: decision.rev,
        choice: if switch { SwitchSeat } else { ConfirmSeat },
        confirm: None,
        options: None,
        note: None,
    };
    if !switch {
        let error = engine
            .decide_as(desktop_owner(), None, answer.clone())
            .await
            .err()
            .ok_or("digest required")?;
        assert_eq!(error.code, ErrorCode::ConfirmationRequired);
        let detail = error.detail.ok_or("challenge")?;
        assert_eq!(detail["placement"]["runId"], id);
        assert_eq!(detail["placement"]["cardKey"], "summarize");
        let gate: ConfirmGate = serde_json::from_value(detail)?;
        assert_eq!(
            gate.reason,
            if unverified {
                ConfirmReason::UnverifiedSeat
            } else {
                ConfirmReason::PlacementConfirm
            }
        );
        answer.confirm = Some(gate);
    }
    engine
        .decide_as(desktop_owner(), Some(config), answer)
        .await?;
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
    if switch {
        assert_eq!(terminal.route[0].alias, "carbon");
        assert!(terminal.route_adjustments.iter().any(|a| matches!(
            a,
            RouteAdjustment::SeatUnavailable {
                reason: arr_types::UnavailableReason::UserSwitched,
                ..
            }
        )));
    } else {
        let action = if unverified {
            "seat.unverified_accepted"
        } else {
            "placement.confirm"
        };
        assert!(db
            .list_approval_audit(Default::default(), None, 20)
            .await?
            .iter()
            .any(|r| r.entry.action == action
                && r.entry.outcome == "succeeded"
                && r.entry.detail["runId"] == id));
        if unverified {
            assert!(terminal
                .route_adjustments
                .iter()
                .any(|a| matches!(a, RouteAdjustment::UnverifiedSeatUsed { .. })));
        }
    }
    engine.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn runtime_confirm_resumes_the_pending_node() -> Result<(), Box<dyn std::error::Error>> {
    exercise(false, false, false).await
}

#[tokio::test]
async fn switch_seat_persists_a_structured_adjustment() -> Result<(), Box<dyn std::error::Error>> {
    exercise(true, false, false).await
}

#[tokio::test]
async fn pending_model_requires_its_own_authorization() -> Result<(), Box<dyn std::error::Error>> {
    exercise(false, true, false).await
}

#[tokio::test]
async fn second_seat_confirmation_queues_behind_the_pending_decision(
) -> Result<(), Box<dyn std::error::Error>> {
    exercise(false, false, true).await
}
