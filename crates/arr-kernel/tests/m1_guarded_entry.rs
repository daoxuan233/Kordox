#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;

use std::{error::Error, sync::Arc};

use arr_kernel::{
    approval::guard::{desktop_owner, Action},
    error::{AppError, ErrorCode},
    ids::new_id,
    ipc::dto::*,
    orchestrator::OrchestratorEngine,
    paths::AppPaths,
    runner,
    runs::RunService,
    storage::{
        repo::{
            approval_audit::AuditRecord,
            decisions::{DecisionWrite, NewDecision},
            orchestration::{NewRun, RunPatch},
        },
        Storage,
    },
};
use arr_kernel_api::{
    companion::PathTag, ActorContext, CommandBus, CommandHandler, CompanionFactors, Envelope,
    GuardedAction, KernelModule, ModuleManifest, Registrar, SessionEvidence, TxScope,
    VerifiedCompanion, WebAuthnEvidence,
};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use tempfile::TempDir;

type Result<T = ()> = std::result::Result<T, Box<dyn Error>>;

struct Lab {
    sql: Connection,
    db: Storage,
    engine: OrchestratorEngine,
    req: OrchDecideReq,
    project: String,
    _dir: TempDir,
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
        let root = p.join("project");
        std::fs::create_dir(&root)?;
        let project = db
            .create_project("test".into(), root.to_string_lossy().into_owned())
            .await?
            .id;
        let session = db.create_session(&project, "test".into()).await?;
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
        let req = OrchDecideReq {
            request_id: new_id(),
            run_id: run.id,
            decision_id: decision,
            rev: 0,
            choice: DecisionChoiceKind::Stop,
            confirm: None,
            note: None,
            options: None,
        };
        let engine = OrchestratorEngine::new(
            db.clone(),
            RunService::new(&paths, |_| {}),
            runner::local_with_exec(fake_exec::fake()),
        );
        let sql = Connection::open(&paths.db_path)?;
        Ok(Self {
            db,
            sql,
            req,
            project,
            engine,
            _dir: dir,
        })
    }

    fn companion(&self, grants: &[&str], tier: &str, revoked: bool) -> Result<ActorContext> {
        self.sql.execute("INSERT INTO companion_devices(id,display_name,pubkey,fingerprint,created_at,
            scopes_json,grants_json,tier_max,revoked_at) VALUES ('phone','test','key','fp',1,?1,?2,?3,?4)",
            params![json!([self.project]).to_string(), json!(grants).to_string(), tier, revoked.then_some(1)])?;
        Ok(ActorContext::companion_for_test(VerifiedCompanion {
            device_id: "phone".into(),
            request_id: self.req.request_id.clone(),
            sig: "attested".into(),
            session: SessionEvidence {
                session_id: [1; 16],
                path: PathTag::Lan,
            },
            webauthn: Some(WebAuthnEvidence {
                challenge: [2; 32],
                cred_id_sha256: [3; 32],
                sign_count: 0,
            }),
        })
        .with_test_factors(CompanionFactors {
            webauthn_challenge: [2; 32],
            confirm_code: None,
        }))
    }

    async fn decide(
        &self,
        actor: ActorContext,
        req: OrchDecideReq,
    ) -> std::result::Result<OrchestrationRunView, AppError> {
        self.engine.decide_as(actor, None, req).await
    }

    async fn latest(&self) -> Result<AuditRecord> {
        self.db
            .list_approval_audit(Default::default(), None, 1)
            .await?
            .pop()
            .ok_or("no audit record".into())
    }

    async fn view(&self) -> Result<Value> {
        Ok(serde_json::to_value(
            self.db.get_run_view(&self.req.run_id).await?,
        )?)
    }
}

fn denied<T>(result: std::result::Result<T, AppError>, code: ErrorCode) -> AppError {
    let Err(error) = result else {
        panic!("expected {code:?}")
    };
    assert_eq!(error.code, code, "{error}");
    error
}
fn count(db: &Connection) -> Result<i64> {
    Ok(db.query_row("SELECT count(*) FROM approval_audit", [], |r| r.get(0))?)
}

#[tokio::test]
async fn builtin_resume_checks_unbound_remote_lane_and_upgrades_old_receipts() -> Result {
    use arr_kernel::{aliases::model::AliasConfig, storage::lane};

    let mut cfg: AliasConfig =
        serde_json::from_str(include_str!("../../../config/model-aliases.e2e.json"))?;
    cfg.revision = "fixture".into();
    let cfg = Arc::new(cfg);
    // Start queues both authors. An incomplete projection leaves the second lane
    // visible only to checkpoint replay, exercising the commit-time guard upgrade.
    for projected in [2, 1] {
        let l = Lab::new().await?;
        let mut req = l.req.clone();
        req.choice = DecisionChoiceKind::Resume;
        let route = json!([
            {"role":lane::planner(0),"alias":"opus","effort":"high",
             "node":"local","runner":"local","source":"default"},
            {"role":lane::planner(1),"alias":"carbon","effort":"high",
             "node":"worker","runner":"ssh","source":"default"}
        ]);
        l.sql.execute(
            "UPDATE orchestration_runs SET route_json=?1 WHERE id=?2",
            params![route.to_string(), req.run_id],
        )?;
        l.sql.execute(
            "UPDATE decisions SET options_json=json_set(options_json,
             '$[0].requiresConfirm',json('false')) WHERE id=?1",
            [&req.decision_id],
        )?;
        let view = l.db.get_run_view(&req.run_id).await?;
        assert!(!view.decisions[0].options[0].requires_confirm);
        let output = json!({"_runtime":{
            "version":1, "initial":view.triage, "decision_ids":[],
            "events":[{"at":1,"max_allowed":false,"max_verified":null,"action":"Start"}]
        }});
        for seq in 1..=projected {
            l.sql.execute(
                "INSERT INTO orchestration_steps
                 (id,run_id,seq,phase,kind,role,state,output_json,created_at)
                 VALUES (?1,?2,?3,'planning','proposal',?4,'pending',?5,1)",
                params![
                    new_id(),
                    req.run_id,
                    seq,
                    lane::lane_code(Slot::Planner),
                    (seq == 1).then(|| output.to_string())
                ],
            )?;
        }
        let decide = |actor, req| l.engine.decide_as(actor, Some(cfg.clone()), req);
        let error = denied(
            decide(desktop_owner(), req.clone()).await,
            ErrorCode::ConfirmationRequired,
        );
        let gate: ConfirmGate = serde_json::from_value(error.detail.ok_or("missing gate")?)?;
        assert_eq!(gate.reason, ConfirmReason::RemoteRedispatch);
        if projected == 2 {
            assert_eq!(l.latest().await?.entry.tier, "t2");
        }
        req.confirm = Some(gate);
        let limited = l.companion(&["command_approval"], "t1", false)?;
        denied(
            decide(limited, req.clone()).await,
            ErrorCode::GuardForbidden,
        );
        assert_eq!(l.latest().await?.entry.tier, "t2");
        let resumed = decide(desktop_owner(), req.clone()).await?;
        assert_eq!(resumed.state, OrchestrationState::Planning);
        assert_eq!(resumed.decisions[0].state, DecisionState::Resolved);
        let audit = l.latest().await?.entry;
        assert_eq!(audit.outcome, "succeeded");
        assert_eq!(audit.tier, "t2");
        assert_eq!(audit.target_id, req.decision_id);
        decide(desktop_owner(), req).await?;
        assert_eq!(l.latest().await?.entry.outcome, "replayed");
        l.engine.stop().await;
    }
    Ok(())
}

#[tokio::test]
async fn receipt_requires_same_actor_target_and_parameters_and_current_grants() -> Result {
    let l = Lab::new().await?;
    let actor = l.companion(&["command_approval"], "t2", false)?;
    let receipt = serde_json::to_value(l.decide(actor.clone(), l.req.clone()).await?)?;
    assert_eq!(l.latest().await?.entry.outcome, "succeeded");
    assert_eq!(
        receipt,
        serde_json::to_value(l.decide(actor.clone(), l.req.clone()).await?)?
    );
    assert_eq!(l.latest().await?.entry.outcome, "replayed");
    // Both alternate identities and targets must pass scope checks before receipt lookup.
    let session = l.db.create_session(&l.project, "other".into()).await?;
    let other =
        l.db.create_run(NewRun {
            session_id: session.id,
            user_prompt: "other".into(),
            refs: vec![],
            mode: RouteMode::Auto,
            execution: ExecutionMode::PlanOnly,
            pins: Default::default(),
            review: Default::default(),
            aliases_revision: "fixture".into(),
            route: vec![],
            triage: None,
        })
        .await?;
    l.sql.execute(
        "INSERT INTO companion_devices(id,display_name,pubkey,fingerprint,created_at,
            scopes_json,grants_json,tier_max)
         SELECT 'peer','peer','peer-key','peer-fp',1,scopes_json,grants_json,tier_max
         FROM companion_devices WHERE id='phone'",
        [],
    )?;
    let factors = actor.test_factors().ok_or("missing companion factors")?;
    let companion = |device_id: &str, path| {
        ActorContext::companion_for_test(VerifiedCompanion {
            device_id: device_id.into(),
            request_id: l.req.request_id.clone(),
            sig: "attested".into(),
            session: SessionEvidence {
                session_id: [1; 16],
                path,
            },
            webauthn: actor.webauthn().cloned(),
        })
        .with_test_factors(factors)
    };
    for i in 0..7 {
        let mut changed = actor.clone();
        let mut req = l.req.clone();
        match i {
            0 => req.decision_id = new_id(),
            1 => req.run_id = other.view.id.clone(),
            2 => changed = companion("phone", PathTag::Relay),
            3 => changed = companion("peer", PathTag::Lan),
            4 => req.note = Some("different".into()),
            5 => changed = ActorContext::system(),
            _ => {
                req.confirm = Some(ConfirmGate {
                    reason: ConfirmReason::RemoteRedispatch,
                    digest: "extra".into(),
                })
            }
        }
        let before = count(&l.sql)?;
        denied(l.decide(changed, req).await, ErrorCode::IdempotencyConflict);
        assert_eq!(count(&l.sql)?, before + 1);
        assert_eq!(l.latest().await?.entry.outcome, "rejected");
        assert_eq!(l.view().await?, receipt);
    }
    l.sql.execute(
        "UPDATE companion_devices SET revoked_at=1 WHERE id='phone'",
        [],
    )?;
    denied(
        l.decide(actor, l.req.clone()).await,
        ErrorCode::GuardForbidden,
    );
    assert_eq!(l.latest().await?.entry.outcome, "forbidden");
    assert_eq!(
        l.db.list_audit_logs(Some(&l.req.decision_id), 20)
            .await?
            .len(),
        1
    );
    Ok(())
}

#[tokio::test]
async fn failures_are_separate_single_audits_on_both_entry_paths() -> Result {
    let l = Lab::new().await?;
    let view = l.view().await?;
    let before = count(&l.sql)?;
    let mut req = l.req.clone();
    req.rev += 1;
    denied(
        l.decide(desktop_owner(), req).await,
        ErrorCode::DecisionStale,
    );
    assert_eq!(l.latest().await?.entry.outcome, "stale");
    let mut req = l.req.clone();
    req.choice = DecisionChoiceKind::Resume;
    req.confirm = Some(ConfirmGate {
        reason: ConfirmReason::RemoteRedispatch,
        digest: "0".repeat(64),
    });
    denied(
        l.decide(desktop_owner(), req).await,
        ErrorCode::ConfirmDigestMismatch,
    );
    let card = l.latest().await?.entry;
    let cfg = serde_json::from_str(include_str!("../../../config/model-aliases.e2e.json"))?;
    let probe = ExeCapsProbeReq {
        executable_id: "missing".into(),
        device_id: "local".into(),
        alias_id: None,
        request_id: new_id(),
        confirm: None,
    };
    let runners = runner::local_with_exec(fake_exec::fake());
    assert!(l
        .db
        .exe_caps_probe(desktop_owner(), probe, &cfg, &runners)
        .await
        .is_err());
    let ipc = l.latest().await?.entry;
    assert_eq!(ipc.channel, card.channel);
    assert_eq!(ipc.actor_kind, card.actor_kind);
    for entry in [ipc, card] {
        assert_eq!(entry.outcome, "rejected");
        assert!(entry.request_id.is_some() && !entry.target_id.is_empty());
        assert!(entry.detail.get("code").is_some());
    }
    assert_eq!(count(&l.sql)?, before + 3);
    assert_eq!(view, l.view().await?);
    assert!(l.db.exe_caps_list().await?.is_empty());
    Ok(())
}

fn options(choice: DecisionChoiceKind) -> Value {
    json!([DecisionOption {
        choice,
        label: "approve".into(),
        recommended: false,
        requires_confirm: true,
        disabled_reason: None
    }])
}

#[tokio::test]
async fn verify_trust_requires_a_desktop_user() -> Result {
    let l = Lab::new().await?;
    let mut req = l.req.clone();
    req.choice = DecisionChoiceKind::TrustAndRun;
    l.sql.execute(
        "UPDATE decisions SET kind='verify_untrusted',options_json=?1",
        [options(req.choice).to_string()],
    )?;
    let phone = l.companion(&["command_approval"], "t2", false)?;
    l.sql.execute(
        "UPDATE companion_devices SET webauthn_cred='phone' WHERE id='phone'",
        [],
    )?;
    for (actor, reason) in [
        (phone, "DesktopOnly"),
        (ActorContext::system(), "UserRequired"),
    ] {
        let before = count(&l.sql)?;
        let error = denied(
            l.decide(actor, req.clone()).await,
            ErrorCode::GuardForbidden,
        );
        assert_eq!(error.detail.ok_or("missing reason")?["reason"], reason);
        assert_eq!(count(&l.sql)?, before + 1);
        assert_eq!(l.latest().await?.entry.outcome, "forbidden");
    }
    Ok(())
}

#[tokio::test]
async fn harvest_escalation_is_derived_from_the_current_server_findings() -> Result {
    let l = Lab::new().await?;
    let mut req = l.req.clone();
    req.choice = DecisionChoiceKind::AcceptFindings;
    l.sql.execute("INSERT INTO task_cards(id,run_id,card_key,seq,title,goal,write_scope_json,acceptance_json,
        stage,r3_limit,created_at,updated_at) VALUES ('card',?1,'TC-01',1,'t','g','[]','[]','dispatched',1,1,1)",
        [&req.run_id])?;
    l.sql.execute("INSERT INTO orchestration_steps(id,run_id,seq,phase,kind,role,task_card_id,state,created_at)
        VALUES ('step',?1,1,'execution','execution',?2,'card','done',1)",
        params![req.run_id, arr_kernel::storage::lane::lane_code(Slot::Executor)])?;
    l.sql.execute(
        "INSERT INTO card_worktrees(id,run_id,task_card_id,attempt,path,base_sha,harvest_sha,state,
        created_at,updated_at) VALUES ('tree',?1,'card',1,'work',?2,?3,'harvested',1,1)",
        params![req.run_id, "a".repeat(40), "b".repeat(40)],
    )?;
    l.sql.execute("UPDATE decisions SET kind='harvest_findings',task_card_id='card',step_id='step',options_json=?1",
        [options(req.choice).to_string()])?;
    let add = |check: &str, class: &str| {
        l.sql.execute(
            "INSERT INTO harvest_findings(id,card_worktree_id,
        check_id,class,path,fingerprint,created_at) VALUES (?1,'tree',?1,?2,'file',?3,1)",
            params![check, class, "c".repeat(64)],
        )
    };
    add("ci_lockfile", "risk")?;
    let first = denied(
        l.decide(desktop_owner(), req.clone()).await,
        ErrorCode::ConfirmationRequired,
    );
    assert_eq!(l.latest().await?.entry.tier, "t2");
    req.confirm = Some(serde_json::from_value(first.detail.ok_or("challenge")?)?);
    add("write_scope", "risk")?;
    let companion = l.companion(&["command_approval"], "t2", false)?;
    denied(
        l.decide(companion, req.clone()).await,
        ErrorCode::GuardForbidden,
    );
    assert_eq!(l.latest().await?.entry.tier, "t3");
    denied(
        l.decide(desktop_owner(), req.clone()).await,
        ErrorCode::ConfirmDigestMismatch,
    );
    assert!(l.latest().await?.entry.detail.get("harvest").is_none());
    req.confirm = None;
    let next = denied(
        l.decide(desktop_owner(), req.clone()).await,
        ErrorCode::ConfirmationRequired,
    );
    req.confirm = Some(serde_json::from_value(next.detail.ok_or("new challenge")?)?);
    add("git_integrity", "integrity")?;
    denied(
        l.decide(desktop_owner(), req).await,
        ErrorCode::GuardForbidden,
    );
    assert_eq!(
        l.sql.query_row(
            "SELECT count(*) FROM harvest_findings WHERE resolution<>'open'",
            [],
            |r| r.get::<_, i64>(0)
        )?,
        0
    );
    Ok(())
}

struct Probe;

#[async_trait::async_trait]
impl CommandHandler for Probe {
    fn guarded_action(&self, _: &Envelope<Value>) -> std::result::Result<GuardedAction, AppError> {
        Ok(Action::DriversProbe.descriptor("driver".into()))
    }
    async fn handle(
        &self,
        _: Envelope<Value>,
        _: &mut dyn TxScope,
    ) -> std::result::Result<Value, AppError> {
        panic!("T1 reached the unguarded bus")
    }
}

impl KernelModule for Probe {
    fn manifest(&self) -> ModuleManifest {
        ModuleManifest {
            id: "noop",
            version: "0.1.0",
            api: arr_kernel_api::API_REQ,
            provides: &[],
            requires: &[],
        }
    }
    fn register(&self, r: &mut dyn Registrar) -> std::result::Result<(), AppError> {
        r.command("noop.probe", Arc::new(Probe))
    }
}

#[tokio::test]
async fn unguarded_bus_remains_t0_only() -> Result {
    let db = Lab::new().await?;
    let kernel = arr_kernel::kernel::KernelBuilder::new(db.db.clone())
        .with_module(Arc::new(Probe))
        .build()?;
    let envelope = Envelope {
        topic: "noop.probe".into(),
        schema: 1,
        run_id: None,
        seq: None,
        idempotency_key: Some(new_id()),
        actor: desktop_owner(),
        occurred_at: 1,
        payload: Value::Null,
    };
    let err = kernel
        .commands()
        .dispatch("noop.probe", envelope)
        .await
        .err()
        .ok_or("unguarded")?;
    assert_eq!(
        err.code,
        AppError::not_implemented("guarded command dispatch").code
    );
    Ok(())
}
