#![forbid(unsafe_code)]

#[path = "common/acceptance.rs"]
mod acceptance;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;

use arr_kernel::{
    aliases::model::AliasConfig,
    approval::guard::desktop_owner,
    ids::new_id,
    ipc::dto::*,
    orchestrator::{workflow::*, OrchestratorEngine},
    paths::AppPaths,
    runner,
    runs::RunService,
    storage::Storage,
};
use arr_kernel_api::{AppError, ConfirmGate, ConfirmReason, ErrorCode};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::{fs, path::Path, sync::Arc, time::Duration};

type Result<T = ()> = std::result::Result<T, Box<dyn std::error::Error>>;

#[test]
fn chat_resends_once_and_rejects_another_turn() -> Result {
    acceptance::check(
        &["-p", "arrangement-studio", "--test", "v11_m1_integration"],
        "placement_confirmation_survives_dispatch_but_cannot_be_reused_for_another_turn",
    )
}

#[test]
fn orch_start_confirms_before_launch_and_rejects_replay() -> Result {
    acceptance::check(
        &["-p", "arr-kernel", "--test", "m1_kernel_only_dag"],
        "placement_confirmation_applies_to_shared_seat_within_one_dag",
    )
}

#[test]
fn genuine_old_node_connects_but_stripped_offer_is_rejected() -> Result {
    let target = &["-p", "arr-node-wire", "--lib"];
    acceptance::check(
        target,
        "wire::tests::cnp_negotiates_v02_and_falls_back_to_v01_with_old_node",
    )?;
    acceptance::check(target, "wire::tests::cnp_downgrade_strip_is_rejected")
}

fn paths(root: &Path) -> AppPaths {
    AppPaths {
        data_dir: root.join("data"),
        db_path: root.join("data/studio.db"),
        log_dir: root.join("logs"),
        config_dir: root.join("config"),
        aliases_path: root.join("aliases.json"),
        temp_dir: root.join("temp"),
        sandbox_work_dir: root.join("data/sandbox-work"),
    }
}

fn aliases() -> Result<Arc<AliasConfig>> {
    let mut raw: Value =
        serde_json::from_str(include_str!("../../../config/model-aliases.e2e.json"))?;
    let exe = std::env::current_exe()?;
    raw["executables"]["codex"]["command"] = json!(&exe);
    let mut reviewer = raw["executables"]["agy"].clone();
    reviewer["command"] = json!(&exe);
    raw["executables"]["reviewer"] = reviewer;
    raw["aliases"]["hydrogen"]["executable"] = json!("reviewer");
    Ok(Arc::new(serde_json::from_value(raw)?))
}

fn graph(ids: &[&str]) -> WorkflowTemplateSpec {
    let mut graph = builtin_layout_design_template();
    graph.builtin = false;
    graph.id = "compatibility".into();
    graph.dispatcher.enabled = false;
    graph.nodes.retain(|n| ids.contains(&n.id.as_str()));
    graph.edges.clear();
    graph.gates.clear();
    graph
}

async fn settled(db: &Storage, id: &str) -> Result<OrchestrationRunView> {
    Ok(tokio::time::timeout(Duration::from_secs(45), async {
        loop {
            let view = db.get_run_view(id).await?;
            if matches!(
                view.state,
                OrchestrationState::AwaitingDecision
                    | OrchestrationState::Completed
                    | OrchestrationState::Failed
                    | OrchestrationState::Cancelled
            ) {
                return Ok::<_, AppError>(view);
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await??)
}

fn answer(view: &OrchestrationRunView, choice: DecisionChoiceKind) -> Result<OrchDecideReq> {
    let d = view
        .decisions
        .iter()
        .find(|d| d.state == DecisionState::Pending)
        .ok_or("missing decision")?;
    assert!(d.options.iter().any(|o| o.choice == choice));
    Ok(OrchDecideReq {
        request_id: new_id(),
        run_id: view.id.clone(),
        decision_id: d.id.clone(),
        rev: d.rev,
        choice,
        confirm: None,
        options: None,
        note: None,
    })
}

#[tokio::test]
async fn runtime_seat_confirm_is_bound_to_run_and_card() -> Result {
    let dir = tempfile::tempdir()?;
    let root = dunce::canonicalize(dir.path())?;
    let paths = paths(&root);
    let db = Storage::init(&paths)?;
    let project = root.join("project");
    fs::create_dir(&project)?;
    let project = db
        .create_project("matrix".into(), project.to_string_lossy().into_owned())
        .await?;
    let mut spec = graph(&["lead", "summarize"]);
    for node in &mut spec.nodes {
        node.role_slot = Some("controller".into());
        node.binding = Some(NodeBinding {
            seats: vec![ExecutionSeat {
                executable_id: "reviewer".into(),
                alias_id: "hydrogen".into(),
                device_id: "local".into(),
                effort: Effort::Low,
            }],
            ..Default::default()
        });
    }
    spec.edges.push(WorkflowEdge {
        id: "next".into(),
        from: "lead".into(),
        to: "summarize".into(),
        condition: Some(WorkflowEdgeCondition::Always),
        label: None,
    });
    let spec = db.save_workflow_template(spec).await?;
    let config = aliases()?;
    let engine = OrchestratorEngine::new(
        db.clone(),
        RunService::new(&paths, |_| {}),
        runner::local_with_exec(fake_exec::fake()),
    );
    let sql = Connection::open(&paths.db_path)?;
    // Change policy only after orch_start, at the first durable node boundary.
    sql.execute_batch(
        r#"CREATE TRIGGER ask_at_dispatch AFTER INSERT ON orchestration_steps BEGIN
           UPDATE policy_profiles SET rules_json='{"placementRules":[{"id":"runtime",
           "enabled":true,"effect":"confirm","origin":"user","selector":{"deviceScope":"local"}}]}'
           WHERE active=1; END;"#,
    )?;
    let mut first: Option<ConfirmGate> = None;
    for _ in 0..2 {
        sql.execute(
            r#"UPDATE policy_profiles SET rules_json='{"placementRules":[]}' WHERE active=1"#,
            [],
        )?;
        let req = OrchStartReq {
            budget: None,
            session_id: db.create_session(&project.id, "matrix".into()).await?.id,
            workflow_id: Some(spec.id.clone()),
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
        let run = engine.start(config.clone(), req).await?.run_id;
        for key in ["lead", "summarize"] {
            let view = settled(&db, &run).await?;
            let mut req = answer(&view, DecisionChoiceKind::ConfirmSeat)?;
            let d = view
                .decisions
                .iter()
                .find(|d| d.id == req.decision_id)
                .ok_or("seat")?;
            assert_eq!(d.kind, DecisionKind::SeatConfirm);
            let err = engine
                .decide_as(desktop_owner(), None, req.clone())
                .await
                .err()
                .ok_or("seat approved without confirmation")?;
            assert_eq!(err.code, ErrorCode::ConfirmationRequired);
            let detail = err.detail.ok_or("missing challenge")?;
            assert_eq!(detail["placement"]["runId"], run);
            assert_eq!(detail["placement"]["cardKey"], key);
            assert_eq!(detail["placement"]["rule"]["id"], "runtime");
            let gate: ConfirmGate = serde_json::from_value(detail)?;
            assert_eq!(gate.reason, ConfirmReason::PlacementConfirm);
            if let Some(prior) = &first {
                let mut replay = req.clone();
                replay.confirm = Some(prior.clone());
                let denied = engine
                    .decide_as(desktop_owner(), Some(config.clone()), replay)
                    .await
                    .err()
                    .ok_or("accepted a different run or card")?;
                assert_eq!(denied.code, ErrorCode::ConfirmDigestMismatch);
            } else {
                first = Some(gate.clone());
            }
            req.confirm = Some(gate);
            engine
                .decide_as(desktop_owner(), Some(config.clone()), req)
                .await?;
        }
        let done = settled(&db, &run).await?;
        assert_eq!(done.state, OrchestrationState::Completed);
        let approvals: u32 = sql.query_row(
            "SELECT count(*) FROM approval_audit WHERE action='placement.confirm'
             AND outcome='succeeded' AND json_extract(detail_json,'$.runId')=?1",
            [&run],
            |r| r.get(0),
        )?;
        assert_eq!(approvals, 2);
    }
    engine.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn v7_checkpoint_retries_with_legacy_seed_after_upgrade_to_v11() -> Result {
    let target = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target");
    fs::create_dir_all(&target)?;
    let dir = tempfile::tempdir_in(target)?;
    let root = dunce::canonicalize(dir.path())?;
    let paths = paths(&root);
    fs::create_dir(&paths.data_dir)?;
    let project = root.join("project");
    fs::create_dir(&project)?;
    fs::write(project.join("source.txt"), "seed\n")?;
    let sql = Connection::open(&paths.db_path)?;
    sql.pragma_update(None, "foreign_keys", false)?;
    for ddl in [
        include_str!("../migrations/0001_init.sql"),
        include_str!("../migrations/0002_m2_orchestration.sql"),
        include_str!("../migrations/0003_m4_worktrees.sql"),
        include_str!("../migrations/0004_v11_policy_cli_workflow.sql"),
        include_str!("../migrations/0005_open_transport_ids.sql"),
        include_str!("../migrations/0006_v12_cnp_devices.sql"),
        include_str!("../migrations/0007_v12_companion_harness.sql"),
    ] {
        sql.execute_batch(ddl)?;
    }
    sql.pragma_update(None, "foreign_keys", true)?;
    sql.pragma_update(None, "user_version", 7)?;
    let fixture: Value = serde_json::from_str(include_str!(
        "fixtures/legacy/progress_v1_remote_codes.json"
    ))?;
    for (key, expected) in [
        ("0", ErrorCode::RemoteUnavailable),
        ("1", ErrorCode::RemoteAuthFailed),
        ("2", ErrorCode::RemoteResultUnknown),
        ("3", ErrorCode::ConfirmationRequired),
    ] {
        let error: AppError = serde_json::from_value(fixture["failures"][key].clone())?;
        assert_eq!(error.code, expected);
        assert_eq!(json!(error)["code"], json!(expected));
        assert_ne!(json!(expected), fixture["failures"][key]["code"]);
    }
    let run = new_id();
    let mut spec = graph(&["executor"]);
    spec.nodes[0].binding = Some(NodeBinding {
        driver_id: Some("codex".into()),
        ..Default::default()
    });
    let pins = json!({"workflowId":spec.id,"workflow":spec,"workflowProgress":{
        "version":1,"latest":[1],"verdicts":[null],"rounds":[],"feedback":{},
        "failures":{"0":fixture["failures"]["0"]}
    }});
    sql.execute(
        "INSERT INTO projects(id,name,root_path,created_at) VALUES ('p','old',?1,1)",
        [project.to_str().ok_or("project path")?],
    )?;
    sql.execute_batch(
        r#"INSERT INTO sessions(id,project_id,title,status,created_at,updated_at)
           VALUES ('s','p','old','waiting_user',1,2);
           INSERT INTO turns(id,session_id,seq,user_prompt,refs_json,created_at)
           VALUES ('t','s',1,'retry','["source.txt"]',1);"#,
    )?;
    sql.execute(
        "INSERT INTO orchestration_runs(id,project_id,session_id,turn_id,state,resume_state,
         route_mode,execution_mode,review_json,pins_json,aliases_revision,created_at,updated_at)
         VALUES (?1,'p','s','t','awaiting_decision','execution','auto','sandbox',?2,?3,
                 'be09-offline',1,2)",
        params![
            run,
            serde_json::to_string(&ReviewConfig::default())?,
            pins.to_string()
        ],
    )?;
    sql.execute(
        r#"INSERT INTO task_cards(id,run_id,card_key,seq,title,goal,write_scope_json,
           acceptance_json,stage,exec_state,attempts,r3_limit,created_at,updated_at)
           VALUES ('card',?1,'TC-01',1,'old','retry','["source.txt"]','[]','dispatched',
                   'failed',1,1,1,2)"#,
        [&run],
    )?;
    sql.execute(
        r#"INSERT INTO orchestration_steps(id,run_id,seq,phase,kind,role,task_card_id,state,
           created_at,output_json) VALUES ('edit',?1,1,'execution','execution','codex',
           'card','failed',1,'{"workflowNodeId":"executor"}')"#,
        [&run],
    )?;
    sql.execute(
        r#"INSERT INTO decisions(id,run_id,kind,state,task_card_id,step_id,title,context_json,
           options_json,created_at) VALUES ('retry',?1,'step_failure','pending','card','edit',
           'retry','"unavailable"','[{"choice":"retry_step","label":"retry","recommended":true,
           "requiresConfirm":false}]',2)"#,
        [&run],
    )?;
    let version = || sql.query_row("PRAGMA user_version", [], |r| r.get::<_, u32>(0));
    assert_eq!(version()?, 7);
    let db = Storage::init(&paths)?;
    assert_eq!(version()?, 14);
    let old = db.get_run_view(&run).await?;
    assert_eq!(
        old.isolation,
        Some(json!({"mode":"worktree","legacySeed":true}))
    );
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
    sql.execute(
        "INSERT INTO exe_caps(executable_id,device_id,caps_json,probe_version,verified_via,verified_at)
         VALUES ('codex','local',?1,?2,'probe:local',1)",
        params![serde_json::to_string(&caps)?, ExeCaps::PROBE_VERSION],
    )?;
    let engine = OrchestratorEngine::new(
        db.clone(),
        RunService::new(&paths, |_| {}),
        runner::local_with_exec(fake_exec::fake()),
    );
    engine
        .decide_as(
            desktop_owner(),
            Some(aliases()?),
            answer(&old, DecisionChoiceKind::RetryStep)?,
        )
        .await?;
    let done = settled(&db, &run).await?;
    assert_eq!(
        done.state,
        OrchestrationState::Completed,
        "{:?}",
        done.error_message
    );
    assert_eq!(done.isolation, old.isolation);
    assert_eq!(done.task_cards[0].attempts, 2);
    assert_eq!(done.task_cards[0].exec_state, CardExecState::Passed);
    assert!(db.card_worktrees(&run).await?.is_empty());
    assert_eq!(fs::read(project.join("source.txt"))?, b"seed\n");
    engine.shutdown().await;
    Ok(())
}
