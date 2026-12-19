#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;

use std::sync::Arc;

use arr_kernel::{
    error::ErrorCode,
    ids::new_id,
    ipc::dto::*,
    orchestrator::OrchestratorEngine,
    paths::AppPaths,
    runner,
    runs::RunService,
    storage::{
        repo::{
            decisions::{DecisionActor, DecisionWrite, NewDecision},
            orchestration::{NewRun, RunPatch},
        },
        Storage,
    },
};
use arr_kernel_api::{companion::PathTag, ActorContext, SessionEvidence, VerifiedCompanion};
use rusqlite::{params, Connection};
use serde_json::{json, Value};

type Result<T = ()> = std::result::Result<T, Box<dyn std::error::Error>>;

struct Lab {
    db: Storage,
    sql: Connection,
    engine: Arc<OrchestratorEngine>,
    project: String,
    _dir: tempfile::TempDir,
}

impl Lab {
    async fn new() -> Result<Self> {
        let dir = tempfile::tempdir()?;
        let p = dir.path();
        let paths = AppPaths {
            data_dir: p.join("data"),
            db_path: p.join("data/db"),
            log_dir: p.join("log"),
            config_dir: p.join("config"),
            aliases_path: p.join("aliases.json"),
            temp_dir: p.join("tmp"),
            sandbox_work_dir: p.join("work"),
        };
        let db = Storage::init(&paths)?;
        let project = db
            .create_project("P2".into(), p.to_string_lossy().into_owned())
            .await?
            .id;
        let sql = Connection::open(&paths.db_path)?;
        for (device, scope) in [("phone", project.as_str()), ("outsider", "P1")] {
            sql.execute(
                "INSERT INTO companion_devices(id,display_name,pubkey,fingerprint,created_at,scopes_json,grants_json)
                 VALUES(?1,?1,?1,'fp',1,json_array(?2),json_array('command_approval'))",
                params![device, scope],
            )?;
        }
        let engine = Arc::new(OrchestratorEngine::new(
            db.clone(),
            RunService::new(&paths, |_| {}),
            runner::local_with_exec(fake_exec::fake()),
        ));
        Ok(Self {
            db,
            sql,
            engine,
            project,
            _dir: dir,
        })
    }
}

async fn pending(db: &Storage, project: &str) -> Result<OrchDecideReq> {
    let session = db.create_session(project, "test".into()).await?;
    let run = db
        .create_run(NewRun {
            session_id: session.id,
            user_prompt: "test".into(),
            refs: vec![],
            mode: RouteMode::Auto,
            execution: ExecutionMode::PlanOnly,
            pins: Default::default(),
            review: Default::default(),
            aliases_revision: "fixture".into(),
            route: vec![],
            triage: Some(TriageView {
                level: TriageLevel::L1,
                score_x10: 6,
                band: TriageBand::Clear,
                reasons: vec![],
                llm_reviewed: false,
                llm_span_id: None,
            }),
        })
        .await?
        .view;
    let decision = new_id();
    let options = [DecisionChoiceKind::Resume, DecisionChoiceKind::Stop]
        .into_iter()
        .map(|choice| DecisionOption {
            choice,
            label: "option".into(),
            recommended: false,
            requires_confirm: choice == DecisionChoiceKind::Resume,
            disabled_reason: None,
        })
        .collect();
    db.apply_transition(
        &run.id,
        run.rev,
        RunPatch {
            state: Some(OrchestrationState::AwaitingDecision),
            resume_state: Some(Some(OrchestrationState::Planning)),
            ..Default::default()
        },
        vec![],
        vec![],
        vec![DecisionWrite::Insert(NewDecision {
            id: decision.clone(),
            kind: DecisionKind::AppRestarted,
            title: "Restart".into(),
            context: String::new(),
            options,
            step_id: None,
            task_card_id: None,
            anchor_span_id: None,
        })],
        vec![],
    )
    .await?;
    Ok(OrchDecideReq {
        request_id: new_id(),
        run_id: run.id,
        decision_id: decision,
        rev: 0,
        choice: DecisionChoiceKind::Stop,
        confirm: None,
        note: None,
        options: None,
    })
}

fn phone(device: &str, request_id: &str, path: PathTag) -> ActorContext {
    ActorContext::companion_for_test(VerifiedCompanion {
        device_id: device.into(),
        request_id: request_id.into(),
        sig: "sig".into(),
        session: SessionEvidence {
            session_id: [1; 16],
            path,
        },
        webauthn: None,
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn same_revision_has_one_winner_and_no_cross_project_observer() -> Result {
    let lab = Lab::new().await?;
    for i in 0..500 {
        let req = pending(&lab.db, &lab.project).await?;
        let path = if i % 2 == 0 {
            PathTag::Relay
        } else {
            PathTag::Tailnet
        };
        let barrier = Arc::new(tokio::sync::Barrier::new(3));
        let submit = |actor: ActorContext, request_id: String| {
            let engine = lab.engine.clone();
            let barrier = barrier.clone();
            let mut attempt = req.clone();
            attempt.request_id = request_id;
            tokio::spawn(async move {
                barrier.wait().await;
                engine.decide_as(actor, None, attempt).await
            })
        };
        let desktop = submit(ActorContext::desktop(), new_id());
        let mobile = submit(
            phone("phone", &req.request_id, path),
            req.request_id.clone(),
        );
        let observer = submit(
            phone("outsider", &req.request_id, path),
            req.request_id.clone(),
        );
        let observed = observer.await?.err().ok_or("outside project")?;
        assert_eq!(observed.code, ErrorCode::GuardForbidden);
        assert_eq!(
            observed.detail,
            Some(json!({"reason":"OutsideProjectScope"}))
        );
        let (view, loser, remote) = match (desktop.await?, mobile.await?) {
            (Ok(view), Err(e)) => (view, e, false),
            (Err(e), Ok(view)) => (view, e, true),
            _ => return Err("expected exactly one decision winner".into()),
        };
        assert_eq!(view.decisions[0].state, DecisionState::Resolved);
        assert_eq!(loser.code, ErrorCode::DecisionStale);
        let detail = loser.detail.ok_or("missing attribution")?;
        assert_eq!(detail["state"], "resolved");
        assert_eq!(detail["currentRev"], 1);
        assert_eq!(detail["choice"], "stop");
        assert!(detail["resolvedAt"].is_number());
        if remote {
            assert_eq!(detail["actorDeviceName"], "phone");
            assert_eq!(detail["actorDeviceId"], "phone");
            assert_eq!(
                detail["actorPath"],
                if path == PathTag::Relay {
                    "relay"
                } else {
                    "tailnet"
                }
            );
            assert_eq!(
                detail["actorChannel"],
                if path == PathTag::Relay {
                    "companion_relay"
                } else {
                    "companion_direct"
                }
            );
        } else {
            assert_eq!(detail["actorChannel"], "desktop");
            assert_eq!(detail["actorPath"], "desktop");
        }
        let (ok, stale, linked, audit): (u32, u32, u32, String) = lab.sql.query_row(
            "SELECT sum(a.outcome='succeeded'),sum(a.outcome='stale'),
                sum(a.outcome='succeeded' AND a.request_id=d.request_id AND a.channel=d.actor_channel
                    AND a.actor_device_id IS d.actor_device_id),
                max(CASE WHEN a.outcome='stale' THEN a.detail_json END)
             FROM decisions d JOIN approval_audit a ON a.target_id=d.id
             WHERE d.id=?1 AND d.state='resolved'",
            [&req.decision_id],
            |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)),
        )?;
        assert_eq!((ok, stale, linked), (1, 1, 1));
        let audit: Value = serde_json::from_str(&audit)?;
        for key in ["currentRev", "actorChannel", "actorPath"] {
            assert_eq!(audit[key], detail[key]);
        }
    }
    lab.engine.stop().await;
    Ok(())
}

#[tokio::test]
async fn unguarded_cas_reads_current_resolution_and_nulls_are_explicit() -> Result {
    let lab = Lab::new().await?;
    let req = pending(&lab.db, &lab.project).await?;
    for (id, state) in [(req.decision_id.as_str(), "pending"), ("absent", "missing")] {
        let error = lab
            .db
            .resolve_decision(
                id,
                9,
                DecisionChoiceKind::Stop,
                None,
                None,
                DecisionActor::User,
            )
            .await
            .err()
            .ok_or("bad revision succeeded")?;
        assert_eq!(error.code, ErrorCode::DecisionStale);
        let detail = error.detail.ok_or("no detail")?;
        assert_eq!(detail["state"], state);
        let wire = serde_json::to_string(&detail)?;
        for key in [
            "actorDeviceId",
            "resolvedAt",
            "choice",
            "actorChannel",
            "actorPath",
            "actorDeviceName",
        ] {
            assert!(wire.contains(&format!("\"{key}\":null")));
        }
    }
    let resolve = || {
        lab.db.resolve_decision(
            &req.decision_id,
            0,
            DecisionChoiceKind::Stop,
            None,
            None,
            DecisionActor::User,
        )
    };
    resolve().await?;
    let err = resolve().await.err().ok_or("stale CAS succeeded")?;
    assert_eq!(err.code, ErrorCode::DecisionStale);
    let detail = err.detail.ok_or("missing stale detail")?;
    assert_eq!(detail["state"], "resolved");
    assert_eq!(detail["currentRev"], 1);
    assert_eq!(detail["actorChannel"], "desktop");
    assert_eq!(detail["choice"], "stop");
    assert!(detail["resolvedAt"].is_number());
    Ok(())
}
