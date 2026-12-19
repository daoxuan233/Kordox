#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;

use std::{fs, path::PathBuf, sync::Arc, time::Duration};

use arr_kernel::{
    approval::guard::{check_for_test, Action, CompanionAdmin, DispatchMode},
    error::{AppError, ErrorCode},
    ids::new_id,
    ipc::dto::*,
    orchestrator::OrchestratorEngine,
    paths::AppPaths,
    projects::write_lock::ProjectWriteLock,
    runner,
    runs::RunService,
    sandbox::{
        worktree::WorktreeManager, FilesystemSandboxStore, HarvestCtx, SandboxSeed, SandboxStore,
    },
    storage::{
        repo::{
            decisions::{DecisionWrite, NewDecision},
            orchestration::{NewRun, RunPatch},
        },
        Storage,
    },
};
use arr_kernel_api::{
    companion::PathTag, ActorContext, CompanionFactors, ConfirmCodePair, ConfirmReason as R,
    SessionEvidence, TestOnly, Tier, VerifiedCompanion, WebAuthnEvidence,
};
use rusqlite::{params, Connection};
use serde_json::json;

type Result<T = ()> = std::result::Result<T, Box<dyn std::error::Error>>;

struct Lab {
    db: Storage,
    sql: Connection,
    paths: AppPaths,
    target: PathBuf,
    selection: SandboxMergePreviewReq,
    locks: ProjectWriteLock,
    _temp: tempfile::TempDir,
}

impl Lab {
    async fn new() -> Result<Self> {
        let temp = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR"))?;
        let base = dunce::canonicalize(temp.path())?;
        let data = base.join("data");
        let paths = AppPaths {
            data_dir: data.clone(),
            db_path: data.join("db"),
            log_dir: data.join("log"),
            config_dir: data.join("config"),
            aliases_path: data.join("aliases"),
            temp_dir: base.join("tmp"),
            sandbox_work_dir: data.join("work"),
        };
        let target = base.join("project");
        fs::create_dir(&target)?;
        let db = Storage::init(&paths)?;
        let sql = Connection::open(&paths.db_path)?;
        let run = new_id();
        let card = new_id();
        let step = new_id();
        sql.execute(
            "INSERT INTO projects (id,name,root_path,created_at) VALUES ('p','Fixture',?1,0)",
            [target.to_str().ok_or("path")?],
        )?;
        sql.execute_batch("INSERT INTO sessions(id,project_id,title,status,created_at,updated_at) VALUES('s','p','Merge','idle',0,0);
            INSERT INTO turns(id,session_id,seq,user_prompt,created_at) VALUES('turn','s',1,'Merge',0);")?;
        sql.execute("INSERT INTO orchestration_runs(id,project_id,session_id,turn_id,state,route_mode,execution_mode,review_json,aliases_revision,created_at,updated_at,ended_at)
            VALUES(?1,'p','s','turn','completed','auto','sandbox',?2,'test',0,0,1)",params![run,serde_json::to_string(&ReviewConfig::default())?])?;
        sql.execute("INSERT INTO task_cards(id,run_id,card_key,seq,title,goal,write_scope_json,acceptance_json,stage,r3_limit,created_at,updated_at)
            VALUES(?1,?2,'TC-01',1,'Fixture','Merge','[\"edit.txt\"]','[]','dispatched',2,0,0)",params![card,run])?;
        sql.execute("INSERT INTO orchestration_steps(id,run_id,task_card_id,seq,phase,kind,role,attempt,state,created_at)
            VALUES(?1,?2,?3,1,'execution','execution','codex',1,'done',0)",params![step,run,card])?;
        let store = FilesystemSandboxStore::new(&paths);
        fs::write(target.join("edit.txt"), b"original")?;
        let work = paths.span_sandbox_dir(&new_id())?.join("work");
        fs::create_dir_all(&work)?;
        let seed = store.seed(
            &SandboxSeed {
                base_head: None,
                project_root: target.clone(),
                run_id: run.clone(),
                card_key: "TC-01".into(),
                attempt: 1,
                write_scope: vec!["edit.txt".into()],
            },
            &work,
        )?;
        fs::write(work.join("edit.txt"), b"reviewed")?;
        db.record_outputs(&store.harvest(
            &HarvestCtx {
                seed,
                task_card_id: card.clone(),
                step_id: step,
            },
            &work,
        )?)
        .await?;
        for (id, project) in [("phone", "p"), ("peer", "p"), ("outsider", "other")] {
            sql.execute(
                "INSERT INTO companion_devices(id,display_name,pubkey,fingerprint,created_at,scopes_json,
                 tier_max,grants_json,allow_task_dispatch,max_task_budget_tokens,webauthn_cred,sign_pub_spki)
                 VALUES (?1,?1,?1,'fp',1,json_array(?2),'t3_guarded',
                 json_array('command_approval','force_out_of_scope_merge','discard_without_snapshot',
                 'direct_write_dispatch','budget_override'),1,100,?1,?3)",
                params![id, project, id.repeat(16)],
            )?;
        }
        Ok(Self {
            db,
            sql,
            paths,
            target,
            selection: SandboxMergePreviewReq {
                run_id: run,
                task_card_id: card,
                attempt: None,
                target_worktree_id: None,
            },
            locks: ProjectWriteLock::default(),
            _temp: temp,
        })
    }
    fn store(&self) -> FilesystemSandboxStore {
        FilesystemSandboxStore::new(&self.paths).with_exec(fake_exec::fixtures(None))
    }
    async fn preview(&self) -> Result<SandboxMergePreviewRes> {
        Ok(self
            .store()
            .merge_preview(&self.db, self.selection.clone())
            .await?)
    }
    async fn req(&self) -> Result<SandboxMergeReq> {
        let preview = self.preview().await?;
        Ok(SandboxMergeReq {
            run_id: self.selection.run_id.clone(),
            task_card_id: self.selection.task_card_id.clone(),
            attempt: None,
            target_worktree_id: self.selection.target_worktree_id.clone(),
            expected_outputs_digest: preview.outputs_digest,
            expected_target_head: preview.target_head,
            expected_target_state: preview.target_state,
            idempotency_key: new_id(),
            confirm: preview.confirm,
            approved_out_of_scope_paths: vec![],
            allow_remerge: false,
        })
    }

    fn engine(&self) -> OrchestratorEngine {
        OrchestratorEngine::new(
            self.db.clone(),
            RunService::new(&self.paths, |_| {}),
            runner::local_with_exec(fake_exec::fake()),
        )
    }

    fn scalar(&self, sql: &str) -> Result<i64> {
        Ok(self.sql.query_row(sql, [], |r| r.get(0))?)
    }

    fn assert_counter(&self, value: u32, revoked: bool) -> Result {
        let conn = Connection::open(&self.paths.db_path)?;
        let actual = conn.query_row(
            "SELECT webauthn_sign_count, revoked_at IS NOT NULL,
                coalesce(revoke_reason,''), (SELECT revocation_epoch FROM companion_settings),
                (SELECT count(*) FROM approval_audit WHERE action='companion.security.counter_regressed')
             FROM companion_devices WHERE id='phone'",
            [],
            |r| Ok((r.get::<_, u32>(0)?, r.get::<_, bool>(1)?, r.get::<_, String>(2)?,
                r.get::<_, u32>(3)?, r.get::<_, u32>(4)?)),
        )?;
        assert_eq!(
            actual,
            (
                value,
                revoked,
                (if revoked { "counter_regressed" } else { "" }).to_owned(),
                u32::from(revoked),
                u32::from(revoked)
            )
        );
        Ok(())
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

fn factors() -> CompanionFactors {
    CompanionFactors {
        webauthn_challenge: [2; 32],
        confirm_code: Some(ConfirmCodePair {
            expected: *b"1234",
            provided: *b"1234",
        }),
    }
}

fn device(id: &str, request: &str, path: PathTag, n: Option<u32>) -> ActorContext {
    ActorContext::companion_for_test(VerifiedCompanion {
        device_id: id.into(),
        request_id: request.into(),
        sig: "signed".into(),
        session: SessionEvidence {
            session_id: [1; 16],
            path,
        },
        webauthn: n.map(|sign_count| WebAuthnEvidence {
            challenge: [2; 32],
            cred_id_sha256: [3; 32],
            sign_count,
        }),
    })
}

fn phone(request: &str, n: u32) -> ActorContext {
    device("phone", request, PathTag::Lan, Some(n)).with_test_factors(factors())
}

fn denied<T>(result: std::result::Result<T, AppError>, code: ErrorCode) -> AppError {
    let Err(err) = result else {
        panic!("expected {code:?}")
    };
    assert_eq!(err.code, code, "{err:?}");
    err
}

fn forbidden<T>(result: std::result::Result<T, AppError>, reason: &str) -> AppError {
    let err = denied(result, ErrorCode::GuardForbidden);
    assert_eq!(err.detail, Some(json!({"reason":reason})));
    err
}

#[tokio::test]
async fn twenty_actions_across_all_user_channels() -> Result {
    use arr_kernel::approval::guard::CompanionAdmin as Admin;
    use Action::*;
    use DispatchMode::*;
    use Tier::*;
    let lab = Lab::new().await?;
    let cases = [
        (
            OrchestrationDecision(None),
            "decision.resolve",
            "command_approval",
            T1,
            None,
        ),
        (
            OrchestrationDecision(Some(R::RemoteRedispatch)),
            "decision.resolve",
            "command_approval",
            T2,
            Some(R::RemoteRedispatch),
        ),
        (
            AcceptHarvestFindings {
                out_of_scope: false,
            },
            "harvest.findings_accepted",
            "command_approval",
            T2,
            Some(R::HarvestFindings),
        ),
        (
            AcceptHarvestFindings { out_of_scope: true },
            "harvest.findings_accepted",
            "force_out_of_scope_merge",
            T3,
            Some(R::HarvestFindings),
        ),
        (
            SandboxMerge {
                out_of_scope: false,
            },
            "merge.apply",
            "command_approval",
            T2,
            Some(R::SandboxMerge),
        ),
        (
            SandboxMerge { out_of_scope: true },
            "merge.apply",
            "force_out_of_scope_merge",
            T3,
            Some(R::OutOfScopeMerge),
        ),
        (
            DiscardWorktree { snapshot: true },
            "worktree.discard",
            "command_approval",
            T3,
            Some(R::DiscardWorktree),
        ),
        (
            DiscardWorktree { snapshot: false },
            "worktree.discard",
            "discard_without_snapshot",
            T3,
            Some(R::DiscardWorktree),
        ),
        (
            SandboxMergeRecover,
            "merge.recover",
            "command_approval",
            T2,
            Some(R::SandboxMerge),
        ),
        (
            UnsandboxedWrite,
            "run.unsandboxed_write",
            "command_approval",
            T2,
            Some(R::UnsandboxedWrite),
        ),
        (
            PolicyChange,
            "policy.update",
            "policy_rule_edit",
            T2,
            Some(R::PolicyChange),
        ),
        (
            TaskDispatch(PlanOnly),
            "orch.start",
            "command_approval",
            T1,
            None,
        ),
        (
            TaskDispatch(SandboxWrite),
            "orch.start",
            "command_approval",
            T2,
            Some(R::TaskDispatch),
        ),
        (
            TaskDispatch(Direct),
            "orch.start",
            "direct_write_dispatch",
            T3,
            Some(R::UnsandboxedWrite),
        ),
        (ReadOnlyChat, "run.start", "command_approval", T1, None),
        (RunStop, "run.stop", "command_approval", T1, None),
        (
            BudgetOverride,
            "budget.override",
            "budget_override",
            T2,
            Some(R::BudgetOverride),
        ),
        (
            MergeRollback,
            "merge.rollback",
            "command_approval",
            T2,
            Some(R::MergeRollback),
        ),
        (
            CompanionAdmin(Admin::RevokeAll),
            "companion.admin.revoke_all",
            "companion_admin",
            T3,
            None,
        ),
        (
            CompanionAdmin(Admin::SelfRevoke),
            "companion.self.revoke",
            "self_scoped",
            T1,
            None,
        ),
    ];
    for (i, (action, name, capability, tier, reason)) in cases.into_iter().enumerate() {
        let mut d = action.descriptor_with_budget("phone".into(), Some(100));
        assert_eq!(
            (d.name, d.capability, d.tier, d.confirm),
            (name, capability, tier, reason)
        );
        assert_eq!(d.desktop_only, matches!(i + 1, 9 | 11 | 19));
        assert_eq!(d.confirm_code, matches!(i + 1, 4 | 6..=8 | 14));
        d.factors = Some(factors());
        for actor in [
            ActorContext::desktop(),
            device("phone", "r", PathTag::Lan, Some(1)),
            device("phone", "r", PathTag::Relay, Some(1)),
        ] {
            let result = check_for_test(TestOnly::new(), &lab.sql, &actor, &d, Some("p"));
            if actor.channel().is_companion() && d.desktop_only {
                forbidden(result, "DesktopOnly");
            } else if !actor.channel().is_companion() && i == 19 {
                forbidden(result, "MissingCapability");
            } else {
                result?;
            }
        }
    }
    for action in [
        ConsentChange,
        PlacementConfirm,
        VerifyTrust,
        TrustRepoHooks,
        LegacyRefCleanup,
        HarvestIntegrity,
    ] {
        assert!(action.descriptor("t".into()).desktop_only);
    }
    Ok(())
}

#[tokio::test]
async fn registered_tier_ceiling_and_t3_factors() -> Result {
    let lab = Lab::new().await?;
    let mut merge = Action::SandboxMerge { out_of_scope: true }.descriptor("t".into());
    assert_eq!(merge.tier, Tier::T3);
    merge.factors = Some(factors());
    let check =
        |actor: &ActorContext| check_for_test(TestOnly::new(), &lab.sql, actor, &merge, Some("p"));
    for tier in ["t2", "t3_guarded", "t3_full"] {
        assert_eq!(
            lab.sql.execute(
                "UPDATE companion_devices SET tier_max=?1
                 WHERE id='phone' AND webauthn_cred IS NOT NULL",
                [tier],
            )?,
            1
        );
        let valid = check(&phone("merge", 1));
        if tier == "t2" {
            forbidden(valid, "TierExceeded");
        } else {
            valid?;
            // Migration 0012 locks require_webauthn_t2 on, including for t3_full.
            forbidden(
                check(&device("phone", "merge", PathTag::Lan, None)),
                "WebAuthnRequired",
            );
        }
    }
    Ok(())
}

#[tokio::test]
async fn scope_dispatch_factors_and_tier_limits() -> Result {
    let l = Lab::new().await?;
    let actor = phone("r", 1);
    let check = |action: &arr_kernel_api::GuardedAction, project: Option<&str>| {
        check_for_test(TestOnly::new(), &l.sql, &actor, action, project)
    };
    let mut d = Action::MergeRollback.descriptor("t".into());
    forbidden(check(&d, None), "ProjectRequired");
    forbidden(check(&d, Some("elsewhere")), "OutsideProjectScope");
    forbidden(check(&d, Some("p")), "WebAuthnChallengeMismatch");
    d.factors = Some(factors());
    check(&d, Some("p"))?;
    let absent = device("phone", "r", PathTag::Lan, None);
    forbidden(
        check_for_test(TestOnly::new(), &l.sql, &absent, &d, Some("p")),
        "WebAuthnRequired",
    );
    let mut wrong = factors();
    wrong.webauthn_challenge[31] ^= 1;
    d.factors = Some(wrong);
    forbidden(check(&d, Some("p")), "WebAuthnChallengeMismatch");
    l.sql.execute(
        "UPDATE companion_devices SET webauthn_cred=NULL WHERE id='phone'",
        [],
    )?;
    forbidden(check(&d, Some("p")), "TierExceeded");
    l.sql.execute(
        "UPDATE companion_devices SET webauthn_cred='phone' WHERE id='phone'",
        [],
    )?;
    let mut discard = Action::DiscardWorktree { snapshot: false }.descriptor("t".into());
    for code in [
        None,
        Some(ConfirmCodePair {
            expected: *b"1234",
            provided: *b"1235",
        }),
    ] {
        discard.factors = Some(CompanionFactors {
            confirm_code: code,
            ..factors()
        });
        forbidden(check(&discard, Some("p")), "ConfirmCodeMismatch");
    }
    // check_for_test passes the descriptor straight to Grants, without Guard's factor injection.
    let bound = |mut action: arr_kernel_api::GuardedAction| {
        action.factors = Some(factors());
        action
    };
    let own = Action::CompanionAdmin(CompanionAdmin::PushRegister);
    check(&bound(own.descriptor("phone".into())), None)?;
    forbidden(
        check(&bound(own.descriptor("peer".into())), None),
        "MissingCapability",
    );
    let chat = bound(Action::ReadOnlyChat.descriptor("t".into()));
    let plan = Action::TaskDispatch(DispatchMode::PlanOnly);
    let default_plan = bound(plan.descriptor("t".into()));
    assert_eq!(default_plan.dispatch.and_then(|d| d.budget_tokens), Some(0));
    check(&default_plan, Some("p"))?;
    let race = bound(
        Action::TaskDispatch(DispatchMode::Race { seats: 2 })
            .descriptor_with_budget("t".into(), Some(101)),
    );
    assert_eq!(race.confirm, Some(R::TaskDispatch));
    check(&race, Some("p"))?;
    l.sql.execute(
        "UPDATE companion_devices SET grants_json=json_array('command_approval')",
        [],
    )?;
    check(&chat, Some("p"))?;
    forbidden(check(&discard, Some("p")), "MissingCapability");
    forbidden(check(&race, Some("p")), "BudgetCapExceeded");
    l.sql.execute(
        "UPDATE companion_devices SET grants_json=json_array('command_approval','direct_write_dispatch')",
        [],
    )?;
    for b in [0, 100, 101] {
        let claim = bound(plan.descriptor_with_budget("t".into(), Some(b)));
        let result = check(&claim, Some("p"));
        if b == 100 {
            result?;
        } else {
            forbidden(result, "BudgetCapExceeded");
        }
    }
    l.sql
        .execute("UPDATE companion_devices SET max_task_budget_tokens=0", [])?;
    check(&default_plan, Some("p"))?;
    l.sql
        .execute("UPDATE companion_devices SET allow_task_dispatch=0", [])?;
    forbidden(check(&chat, Some("p")), "TaskDispatchDisabled");
    for mode in [
        DispatchMode::PlanOnly,
        DispatchMode::Race { seats: 2 },
        DispatchMode::SandboxWrite,
        DispatchMode::Direct,
    ] {
        let claim = bound(Action::TaskDispatch(mode).descriptor("t".into()));
        forbidden(check(&claim, Some("p")), "TaskDispatchDisabled");
    }
    l.assert_counter(0, false)?;
    Ok(())
}

#[tokio::test]
async fn inspect_submit_and_replay_consume_once() -> Result {
    for n in [0, 1] {
        let lab = Lab::new().await?;
        let engine = lab.engine();
        let req = pending(&lab.db, "p").await?;
        let actor = phone(&req.request_id, n);
        let receipt = engine.decide_as(actor.clone(), None, req.clone()).await?;
        lab.assert_counter(n, false)?;
        assert_eq!(lab.scalar("SELECT count(*) FROM approval_audit WHERE action='decision.resolve' AND outcome='succeeded'")?, 1);
        let saved = lab
            .db
            .decision_by_request_id(&req.request_id)
            .await?
            .ok_or("missing decision")?;
        let data = saved.choice_json.ok_or("missing metadata")?;
        assert_eq!(data["meta"]["path"], "lan");
        assert!(data["meta"]["sessionId"].is_string());
        assert!(data["approvalRequest"].get("meta").is_none());
        let replay = engine.decide_as(actor, None, req.clone()).await?;
        assert_eq!(
            serde_json::to_value(receipt)?,
            serde_json::to_value(replay)?
        );
        assert_eq!(
            lab.scalar("SELECT count(*) FROM approval_audit WHERE outcome='replayed'")?,
            1
        );
        lab.assert_counter(n, false)?;
        lab.sql.execute(
            "UPDATE companion_devices SET display_name='renamed',revoked_at=5 WHERE id='phone'",
            [],
        )?;
        let mut stale = req;
        stale.request_id = new_id();
        let error = denied(
            engine.decide_as(ActorContext::desktop(), None, stale).await,
            ErrorCode::DecisionStale,
        );
        let detail = error.detail.ok_or("missing attribution")?;
        assert_eq!(detail["actorDeviceName"], "renamed");
        assert_eq!(detail["actorDeviceRevoked"], true);
        engine.stop().await;
    }
    Ok(())
}

#[tokio::test]
async fn regressed_or_reset_counter_revokes_after_rollback() -> Result {
    for n in [0, 1, 2] {
        let lab = Lab::new().await?;
        let engine = lab.engine();
        let req = pending(&lab.db, "p").await?;
        lab.sql.execute(
            "UPDATE companion_devices SET webauthn_sign_count=2 WHERE id='phone'",
            [],
        )?;
        forbidden(
            engine.decide_as(phone(&req.request_id, n), None, req).await,
            "WebAuthnCounterRegressed",
        );
        lab.assert_counter(2, true)?;
        assert_eq!(
            lab.scalar("SELECT count(*) FROM decisions WHERE state='pending'")?,
            1
        );
        assert_eq!(
            lab.scalar("SELECT count(*) FROM approval_audit WHERE outcome='forbidden'")?,
            1
        );
        engine.stop().await;
    }
    Ok(())
}

#[tokio::test]
async fn concurrent_equal_counters_have_one_commit() -> Result {
    let lab = Lab::new().await?;
    let engine = lab.engine();
    let a = pending(&lab.db, "p").await?;
    let b = pending(&lab.db, "p").await?;
    let (a, b) = tokio::join!(
        engine.decide_as(phone(&a.request_id, 1), None, a),
        engine.decide_as(phone(&b.request_id, 1), None, b),
    );
    match (a, b) {
        (Ok(_), result @ Err(_)) | (result @ Err(_), Ok(_)) => {
            forbidden(result, "WebAuthnCounterRegressed");
        }
        _ => return Err("expected one commit".into()),
    }
    lab.assert_counter(1, true)?;
    assert_eq!(
        lab.scalar("SELECT count(*) FROM decisions WHERE state='pending'")?,
        1
    );
    engine.stop().await;
    Ok(())
}

#[tokio::test]
async fn scope_precedes_receipt_lookup_and_stale_attribution() -> Result {
    let lab = Lab::new().await?;
    let engine = lab.engine();
    let other = lab.target.with_file_name("other");
    fs::create_dir(&other)?;
    lab.sql.execute(
        "INSERT INTO projects(id,name,root_path,created_at) VALUES('other','Other',?1,0)",
        [other.to_str().ok_or("path")?],
    )?;
    let local = pending(&lab.db, "other").await?;
    let used = pending(&lab.db, "p").await?;
    engine
        .decide_as(phone(&used.request_id, 1), None, used.clone())
        .await?;
    let submit = |req: OrchDecideReq| {
        engine.decide_as(
            device("outsider", &req.request_id, PathTag::Relay, None),
            None,
            req,
        )
    };
    let mut wire = None;
    for choice in [DecisionChoiceKind::Stop, DecisionChoiceKind::AcceptFindings] {
        for (run_id, decision_id, request_id) in [
            (
                used.run_id.clone(),
                used.decision_id.clone(),
                used.request_id.clone(),
            ),
            (used.run_id.clone(), used.decision_id.clone(), new_id()),
            (new_id(), used.decision_id.clone(), used.request_id.clone()),
            (used.run_id.clone(), new_id(), new_id()),
        ] {
            let req = OrchDecideReq {
                choice,
                request_id,
                run_id,
                decision_id,
                ..used.clone()
            };
            let error = forbidden(submit(req).await, "OutsideProjectScope");
            let bytes = serde_json::to_vec(&error)?;
            assert_eq!(wire.get_or_insert_with(|| bytes.clone()), &bytes);
        }
    }
    let missing = denied(
        submit(OrchDecideReq {
            decision_id: used.decision_id.clone(),
            ..local.clone()
        })
        .await,
        ErrorCode::DecisionStale,
    );
    assert_eq!(
        missing.detail,
        Some(
            json!({"state":"missing", "currentRev":0, "actorChannel":null,
        "actorDeviceId":null,"actorDeviceName":null,"actorDeviceRevoked":false,
        "actorPath":null,"resolvedAt":null,"choice":null})
        )
    );
    let conflict = denied(
        submit(OrchDecideReq {
            request_id: used.request_id,
            ..local.clone()
        })
        .await,
        ErrorCode::IdempotencyConflict,
    );
    submit(local.clone()).await?;
    let changed = denied(
        submit(OrchDecideReq {
            note: Some("changed".into()),
            ..local
        })
        .await,
        ErrorCode::IdempotencyConflict,
    );
    assert!(conflict.detail.is_none());
    assert_eq!(
        serde_json::to_vec(&conflict)?,
        serde_json::to_vec(&changed)?
    );
    engine.stop().await;
    Ok(())
}

#[tokio::test]
async fn harvest_denial_audit_contains_only_code_and_internal_reason() -> Result {
    let lab = Lab::new().await?;
    let engine = lab.engine();
    let mut req = pending(&lab.db, "p").await?;
    req.choice = DecisionChoiceKind::AcceptFindings;
    req.rev += 1;
    lab.sql.execute(
        "UPDATE companion_devices SET scopes_json='{}' WHERE id='phone'",
        [],
    )?;
    for (actor, reason) in [
        (ActorContext::system(), "UserRequired"),
        (
            device("unknown", &req.request_id, PathTag::Lan, None),
            "UnknownDevice",
        ),
        (phone(&req.request_id, 1), "InvalidScopes"),
    ] {
        forbidden(engine.decide_as(actor, None, req.clone()).await, reason);
        let audit = lab
            .db
            .list_approval_audit(Default::default(), None, 1)
            .await?
            .pop()
            .ok_or("missing denial")?
            .entry;
        assert_eq!(audit.action, "harvest.findings_accepted");
        assert_eq!(
            audit.detail,
            json!({"code":"GUARD_FORBIDDEN","reason":reason})
        );
    }
    engine.stop().await;
    Ok(())
}

#[tokio::test]
async fn counter_revocation_and_rejection_audit_fail_atomically() -> Result {
    let lab = Lab::new().await?;
    let engine = lab.engine();
    let req = pending(&lab.db, "p").await?;
    lab.sql.execute_batch(
        "UPDATE companion_devices SET webauthn_sign_count=5 WHERE id='phone';
         CREATE TRIGGER reject_audit BEFORE INSERT ON approval_audit WHEN NEW.outcome='forbidden'
         BEGIN SELECT RAISE(ABORT,'audit unavailable'); END;",
    )?;
    denied(
        engine.decide_as(phone(&req.request_id, 0), None, req).await,
        ErrorCode::DbError,
    );
    lab.assert_counter(5, false)?;
    assert_eq!(
        lab.scalar("SELECT count(*) FROM decisions WHERE state='pending'")?,
        1
    );
    engine.stop().await;
    Ok(())
}

#[tokio::test]
async fn changed_intent_needs_a_fresh_desktop_confirmation() -> Result {
    let lab = Lab::new().await?;
    let mut req = lab.req().await?;
    req.allow_remerge = true;
    let challenge = denied(
        lab.store()
            .merge_outputs(&lab.db, &lab.locks, req.clone())
            .await,
        ErrorCode::ConfirmationRequired,
    );
    assert_eq!(lab.scalar("SELECT count(*) FROM sandbox_merges")?, 0);
    let fresh: ConfirmGate = serde_json::from_value(challenge.detail.ok_or("missing gate")?)?;
    assert_ne!(req.confirm, fresh);
    req.confirm = fresh;
    lab.store().merge_outputs(&lab.db, &lab.locks, req).await?;
    Ok(())
}

#[tokio::test]
async fn recovery_rejects_companion_before_lookup_or_project_lock() -> Result {
    let lab = Lab::new().await?;
    let applied = lab
        .store()
        .merge_outputs(&lab.db, &lab.locks, lab.req().await?)
        .await?;
    let _lock = lab.db.lock_project("p").await?;
    for merge_id in [applied.merge_id, new_id()] {
        let req = SandboxMergeRecoverReq {
            merge_id,
            confirm: None,
        };
        forbidden(
            tokio::time::timeout(
                Duration::from_secs(2),
                lab.store()
                    .merge_recover_as(&lab.db, &lab.locks, phone(&new_id(), 1), req),
            )
            .await?,
            "DesktopOnly",
        );
    }
    assert_eq!(
        lab.scalar("SELECT count(*) FROM approval_audit WHERE action='merge.recover' AND outcome='forbidden'")?,
        2
    );
    lab.assert_counter(0, false)?;
    Ok(())
}

#[tokio::test]
async fn merge_scope_precedes_project_lock_and_run_disclosure() -> Result {
    let lab = Lab::new().await?;
    let req = lab.req().await?;
    let guard = lab.db.lock_project("p").await?;
    let missing = SandboxMergeReq {
        run_id: new_id(),
        ..req.clone()
    };
    let mut responses = Vec::new();
    for attempt in [req, missing.clone()] {
        let actor = device("outsider", "request", PathTag::Lan, None);
        let result = tokio::time::timeout(
            Duration::from_secs(2),
            lab.store()
                .merge_outputs_as(&lab.db, &lab.locks, actor, attempt),
        )
        .await?;
        responses.push(serde_json::to_vec(&forbidden(
            result,
            "OutsideProjectScope",
        ))?);
    }
    assert_eq!(responses[0], responses[1]);
    drop(guard);
    assert_eq!(lab.scalar("SELECT count(*) FROM approval_audit WHERE action='merge.apply' AND outcome='forbidden'")?, 2);
    denied(
        lab.store()
            .merge_outputs(&lab.db, &lab.locks, missing)
            .await,
        ErrorCode::NotFound,
    );
    Ok(())
}

#[tokio::test]
async fn merge_replay_checks_actor_binding_and_confirmation_in_channel_order() -> Result {
    for companion in [false, true] {
        let lab = Lab::new().await?;
        let req = lab.req().await?;
        let actor = phone(&req.idempotency_key, 1);
        let apply = async |actor: ActorContext, req: SandboxMergeReq| {
            if companion {
                lab.store()
                    .merge_outputs_as(&lab.db, &lab.locks, actor, req)
                    .await
            } else {
                lab.store().merge_outputs(&lab.db, &lab.locks, req).await
            }
        };
        let first = apply(actor.clone(), req.clone()).await?;
        let row = lab
            .db
            .sandbox_merge(&first.merge_id)
            .await?
            .ok_or("merge")?;
        assert_eq!(row.actor_device_id.as_deref(), companion.then_some("phone"));
        assert_eq!(
            row.actor_channel,
            if companion {
                "companion_direct"
            } else {
                "desktop"
            }
        );
        let mut changed = req.clone();
        changed.confirm.digest = "f".repeat(64);
        if companion {
            let peer = device("peer", &req.idempotency_key, PathTag::Lan, Some(1))
                .with_test_factors(factors());
            denied(
                apply(peer, req.clone()).await,
                ErrorCode::IdempotencyConflict,
            );
            let mismatch = actor.clone().with_test_factors(CompanionFactors {
                webauthn_challenge: [9; 32],
                ..factors()
            });
            forbidden(
                apply(mismatch, req.clone()).await,
                "WebAuthnChallengeMismatch",
            );
            let err = denied(
                apply(actor.clone(), changed.clone()).await,
                ErrorCode::ConfirmDigestMismatch,
            );
            assert_eq!(err.message, "Confirmation no longer matches this action");
        }
        changed.allow_remerge = true;
        let code = if companion {
            ErrorCode::IdempotencyConflict
        } else {
            ErrorCode::ConfirmDigestMismatch
        };
        let err = denied(apply(actor.clone(), changed).await, code);
        if !companion {
            assert_eq!(err.message, "Confirmation no longer matches this action");
            assert_eq!(
                lab.scalar("SELECT count(*) FROM approval_audit WHERE outcome='rejected'")?,
                1
            );
        }
        assert_eq!(
            lab.scalar("SELECT count(*) FROM approval_audit WHERE outcome='replayed'")?,
            0
        );
        let replay = apply(actor, req).await?;
        assert!(replay.replayed);
        assert_eq!(first.merge_id, replay.merge_id);
        assert_eq!(
            lab.scalar("SELECT count(*) FROM approval_audit WHERE outcome='replayed'")?,
            1
        );
        lab.assert_counter(u32::from(companion), false)?;
    }
    Ok(())
}

fn git(root: &std::path::Path, args: &[&str]) -> Result<String> {
    let out = std::process::Command::new("git")
        .current_dir(root)
        .args(args)
        .output()?;
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    Ok(String::from_utf8(out.stdout)?.trim().into())
}

#[tokio::test]
async fn snapshot_intent_cannot_delete_or_replay_an_unprotected_tree() -> Result {
    let l = Lab::new().await?;
    let manager = WorktreeManager::new(&l.paths.data_dir).with_exec(fake_exec::fixtures(None));
    let mut req = ProjectWorktreeDiscardReq {
        worktree_id: l.selection.run_id.clone(),
        confirm: None,
    };
    let root = l.target.clone();
    git(&root, &["init"])?;
    git(
        &root,
        &[
            "-c",
            "user.name=fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "--allow-empty",
            "-m",
            "base",
        ],
    )?;
    let base = git(&root, &["rev-parse", "HEAD"])?;
    let branch = format!("arrangement/wt-{}", req.worktree_id[19..].replace('-', ""));
    let checkout = l.paths.data_dir.join("worktrees").join(&req.worktree_id);
    git(
        &root,
        &[
            "worktree",
            "add",
            "-b",
            &branch,
            checkout.to_str().ok_or("path")?,
            &base,
        ],
    )?;
    l.sql.execute(
        "INSERT INTO project_worktrees(run_id,branch,base_sha,created_at) VALUES(?1,?2,?3,1)",
        params![req.worktree_id, branch, base],
    )?;
    let reference = format!("refs/kordox/shadows/pre-discard/{}", req.worktree_id);

    for (stamp, code) in [
        (None, ErrorCode::ConfirmationRequired),
        (Some(-42_i64), ErrorCode::ConfirmationRequired),
        // A completed discard must already have a shadow to be replayable.
        (Some(42), ErrorCode::InvalidArgument),
    ] {
        l.sql
            .execute("UPDATE project_worktrees SET discarded_at=?1", [stamp])?;
        let actor = phone(&new_id(), 1);
        for _ in 0..2 {
            let err = denied(
                manager
                    .discard_with_snapshot_as(&l.db, actor.clone(), req.clone(), true)
                    .await,
                code,
            );
            if code == ErrorCode::InvalidArgument {
                assert_eq!(
                    err.detail,
                    Some(json!({"field":"snapshot","reason":"discarded_without_snapshot"}))
                );
            }
            assert!(checkout.is_dir());
            let after: Option<i64> =
                l.sql
                    .query_row("SELECT discarded_at FROM project_worktrees", [], |r| {
                        r.get(0)
                    })?;
            assert_eq!(after, stamp);
        }
    }
    assert_eq!(l.scalar("SELECT count(*) FROM approval_audit WHERE action='worktree.discard' AND outcome='rejected'")?, 6);
    assert_eq!(
        l.scalar("SELECT count(*) FROM approval_audit WHERE outcome='replayed'")?,
        0
    );
    let outsider = device("outsider", "snapshot", PathTag::Lan, Some(1));
    forbidden(
        manager
            .discard_with_snapshot_as(&l.db, outsider, req.clone(), true)
            .await,
        "OutsideProjectScope",
    );
    assert_eq!(
        l.scalar("SELECT webauthn_sign_count FROM companion_devices WHERE id='outsider'")?,
        0
    );
    l.assert_counter(0, false)?;
    assert!(git(&root, &["for-each-ref", "--format=%(refname)", &reference])?.is_empty());
    l.sql
        .execute("UPDATE project_worktrees SET discarded_at=NULL", [])?;
    let challenge = denied(
        manager
            .discard_with_snapshot_as(&l.db, ActorContext::desktop(), req.clone(), true)
            .await,
        ErrorCode::ConfirmationRequired,
    );
    req.confirm = Some(serde_json::from_value(
        challenge.detail.ok_or("discard challenge")?,
    )?);
    let actor = phone("discard", 1);
    manager
        .discard_with_snapshot_as(&l.db, actor.clone(), req.clone(), true)
        .await?;
    assert!(!checkout.exists());
    l.assert_counter(1, false)?;
    let commit = format!("{reference}^{{commit}}");
    let shadow_sha = git(&root, &["rev-parse", "--verify", &commit])?;
    let replay_count = || {
        l.scalar("SELECT count(*) FROM approval_audit WHERE action='worktree.discard' AND outcome='replayed'")
    };
    assert_eq!(replay_count()?, 0);

    manager
        .discard_with_snapshot_as(&l.db, actor, req, true)
        .await?;
    assert!(!checkout.exists());
    l.assert_counter(1, false)?;
    assert_eq!(git(&root, &["rev-parse", "--verify", &commit])?, shadow_sha);
    assert_eq!(replay_count()?, 1);
    Ok(())
}

mod dispatch {
    use super::*;
    use arr_kernel::{
        aliases::model::AliasConfig,
        kernel::KernelBuilder,
        orchestrator::{
            workflow::{builtin_layout_design_template, NodeBinding},
            DispatchRequest,
        },
    };
    use arr_kernel_api::{
        exec::ProcessLauncher, isolation::*, KernelModule, ModuleManifest, Registrar,
    };
    use async_trait::async_trait;

    struct NoCheckout;

    impl KernelModule for NoCheckout {
        fn manifest(&self) -> ModuleManifest {
            ModuleManifest {
                id: "isolation-fixture",
                version: "1",
                api: arr_kernel_api::API_REQ,
                requires: &[],
                provides: &[CAP_ISOLATION],
            }
        }

        fn register(&self, r: &mut dyn Registrar) -> std::result::Result<(), AppError> {
            let provider: Arc<dyn IsolationProvider> = Arc::new(NoCheckout);
            r.provide_typed(CAP_ISOLATION, Arc::new(provider))
        }
    }

    #[async_trait]
    impl IsolationProvider for NoCheckout {
        async fn provision_card_worktree(
            &self,
            _: &dyn ProcessLauncher,
            _: &ProvisionCard,
        ) -> std::result::Result<ProvisionedCard, AppError> {
            panic!("unexpected checkout")
        }
        async fn harvest_card_worktree(
            &self,
            _: &dyn ProcessLauncher,
            _: &CardCheckout,
        ) -> std::result::Result<CardHarvest, AppError> {
            panic!("unexpected harvest")
        }
        async fn merge_to_run(
            &self,
            _: &dyn ProcessLauncher,
            _: &RunMerge,
        ) -> std::result::Result<(), AppError> {
            panic!("unexpected merge")
        }
        async fn discard_or_retain(
            &self,
            _: &dyn ProcessLauncher,
            _: &CardCheckout,
            _: bool,
        ) -> std::result::Result<(), AppError> {
            panic!("unexpected discard")
        }
        async fn reconcile_orphans(
            &self,
            _: &dyn ProcessLauncher,
            _: &OrphanScan,
        ) -> std::result::Result<Vec<PathBuf>, AppError> {
            Ok(Vec::new())
        }
    }

    fn dispatch_engine(l: &Lab) -> Result<OrchestratorEngine> {
        let kernel = KernelBuilder::new(l.db.clone())
            .with_module(Arc::new(fake_exec::FakeModule(Arc::default())))
            .with_module(Arc::new(NoCheckout))
            .build()?;
        Ok(OrchestratorEngine::new(
            l.db.clone(),
            RunService::new(&l.paths, |_| {}).with_kernel(&kernel),
            runner::local_with_exec(fake_exec::fake()),
        ))
    }

    fn config() -> Result<Arc<AliasConfig>> {
        let mut raw: serde_json::Value =
            serde_json::from_str(include_str!("../../../config/model-aliases.e2e.json"))?;
        raw["executables"]["codex"]["command"] = json!(std::env::current_exe()?);
        raw["routing"]["tiers"] = json!({});
        for role in ["controller", "gemini", "claude"] {
            raw["roles"][role] = raw["roles"]["codex"].clone();
        }
        Ok(Arc::new(serde_json::from_value(raw)?))
    }

    fn register_seat(l: &Lab) -> Result {
        let mut caps = ExeCaps::default();
        caps.headless_edit.verified = Some(arr_types::VerifiedBy {
            via: "probe:local".into(),
            at: 1,
            probe_version: ExeCaps::PROBE_VERSION,
        });
        l.sql.execute(
            "INSERT INTO exe_caps(executable_id,device_id,caps_json,probe_version)
             VALUES ('codex','local',?1,?2)",
            params![serde_json::to_string(&caps)?, ExeCaps::PROBE_VERSION],
        )?;
        Ok(())
    }

    fn start(session: &str, direct: bool, hooks: bool) -> OrchStartReq {
        OrchStartReq {
            budget: None,
            session_id: session.into(),
            workflow_id: None,
            prompt: "Fixture write.".into(),
            refs: vec![],
            review: None,
            mode: RouteMode::Auto,
            pins: Default::default(),
            execution: ExecutionMode::Sandbox,
            write_isolation: None,
            isolation: Some(RunIsolationReq {
                mode: if direct {
                    IsolationMode::Direct
                } else {
                    IsolationMode::Worktree
                },
                allow_repo_hooks: Some(hooks),
                ..Default::default()
            }),
            confirm: None,
        }
    }

    fn span(l: &Lab) -> Result {
        l.sql.execute_batch(
            "INSERT INTO execution_spans(id,session_id,turn_id,role,provider,executable,model_alias,
             cli_model,effort,exec_node,runner,aliases_revision,state,queued_at)
             VALUES ('span','s','turn','codex','openai','codex','sol','model','high',
                     'local','local','test','done',1);",
        )?;
        Ok(())
    }

    #[tokio::test]
    async fn start_and_cancel_hide_missing_targets_and_prioritize_revocation() -> Result {
        let l = Lab::new().await?;
        span(&l)?;
        let engine = l.engine();
        let runs = RunService::new(&l.paths, |_| {});
        let runners = runner::local_with_exec(fake_exec::fake());
        let config = config()?;
        for reason in ["OutsideProjectScope", "DeviceRevoked"] {
            if reason == "DeviceRevoked" {
                l.sql.execute(
                    "UPDATE companion_devices SET revoked_at=1 WHERE id='outsider'",
                    [],
                )?;
            }
            let mut wire = None;
            for (session, run, span) in [
                ("s".into(), l.selection.run_id.clone(), "span".into()),
                (new_id(), new_id(), new_id()),
            ] {
                let actor = || device("outsider", &new_id(), PathTag::Relay, None);
                let orch = start(&session, true, false);
                let cancel = OrchCancelReq {
                    run_id: run,
                    reason: None,
                };
                let chat = RunStartReq {
                    session_id: session,
                    prompt: "test".into(),
                    refs: vec![],
                    target: RunTarget {
                        role: Role::Codex,
                        alias: None,
                        effort: None,
                        node: None,
                    },
                    confirm: None,
                };
                let results = [
                    forbidden(engine.start_as(actor(), config.clone(), orch).await, reason),
                    forbidden(engine.cancel_as(actor(), cancel).await, reason),
                    forbidden(
                        runs.start_as(actor(), &l.db, config.clone(), &runners, chat)
                            .await,
                        reason,
                    ),
                    forbidden(runs.cancel_as(actor(), &l.db, &span).await, reason),
                ];
                for error in results {
                    let bytes = serde_json::to_vec(&error)?;
                    assert_eq!(wire.get_or_insert_with(|| bytes.clone()), &bytes);
                }
            }
        }
        assert_eq!(
            l.scalar("SELECT count(*) FROM approval_audit WHERE actor_device_id='outsider' AND outcome='forbidden'")?,
            16
        );
        engine.stop().await;
        Ok(())
    }

    #[tokio::test]
    async fn chat_placement_rejection_does_not_audit_successful_admission() -> Result {
        let l = Lab::new().await?;
        let runs = RunService::new(&l.paths, |_| {});
        let runners = runner::local_with_exec(fake_exec::fake());
        let config = config()?;
        let req = RunStartReq {
            session_id: "s".into(),
            prompt: "test".into(),
            refs: vec![],
            target: RunTarget {
                role: Role::Codex,
                alias: None,
                effort: None,
                node: None,
            },
            confirm: None,
        };
        for effect in ["confirm", "deny"] {
            let rules = json!({"placementRules":[{"id":"rule","enabled":true,
                "selector":{"deviceScope":"any"},"origin":"user","effect":effect}]});
            l.sql.execute(
                "UPDATE policy_profiles SET rules_json=?1 WHERE active=1",
                [rules.to_string()],
            )?;
            let actor = phone(effect, 1);
            let result = runs
                .start_as(actor, &l.db, config.clone(), &runners, req.clone())
                .await;
            if effect == "confirm" {
                forbidden(result, "DesktopOnly");
            } else {
                denied(result, ErrorCode::PlacementRuleDenied);
            }
        }
        assert_eq!(
            l.scalar(
                "SELECT count(*) FROM approval_audit
                 WHERE action='run.start' AND outcome='succeeded'"
            )?,
            0
        );
        Ok(())
    }

    #[tokio::test]
    async fn dispatch_preflight_precedes_repository_and_child_effects() -> Result {
        let l = Lab::new().await?;
        let engine = dispatch_engine(&l)?;
        let config = config()?;
        register_seat(&l)?;
        git(&l.target, &["init"])?;
        // The fixture has no gates provider, so any attempt to freeze this file fails.
        fs::create_dir(l.target.join(".kordox"))?;
        fs::write(l.target.join(".kordox/verify.toml"), "version = 1\n")?;
        let mut req = start("s", true, false);
        let other = ConfirmGate {
            reason: R::UnsandboxedWrite,
            digest: "0".repeat(64),
        };
        req.confirm = Some(other.clone());
        req.isolation.as_mut().ok_or("isolation")?.confirm = Some(other);
        l.sql.execute(
            "UPDATE companion_devices SET allow_task_dispatch=0 WHERE id='phone'",
            [],
        )?;
        forbidden(
            engine
                .start_as(phone("off", 1), config.clone(), req.clone())
                .await,
            "TaskDispatchDisabled",
        );
        l.sql.execute(
            "UPDATE companion_devices SET allow_task_dispatch=1,
             grants_json=json_array('command_approval','direct_write_dispatch') WHERE id='phone'",
            [],
        )?;
        let mut input = DispatchRequest::from(req);
        input.budget_tokens = Some(101);
        forbidden(
            engine
                .start_as(phone("cap", 1), config.clone(), input)
                .await,
            "BudgetCapExceeded",
        );
        let mut input = DispatchRequest::from(start("s", false, false));
        input.budget_tokens = Some(100);
        let gate = denied(
            engine.start_as(phone("gate", 1), config, input).await,
            ErrorCode::ConfirmationRequired,
        );
        assert_eq!(gate.detail.ok_or("gate")?["reason"], "task_dispatch");
        l.assert_counter(0, false)?;
        assert_eq!(l.scalar("SELECT count(*) FROM verify_profiles")?, 0);
        assert_eq!(
            l.scalar(
                "SELECT count(*) FROM approval_audit WHERE outcome='succeeded'
                      AND action IN ('run.unsandboxed_write','run.dispatch')"
            )?,
            0
        );
        engine.stop().await;
        Ok(())
    }

    #[tokio::test]
    async fn companion_dispatch_consumes_once_across_seat_isolation_and_admission() -> Result {
        let l = Lab::new().await?;
        register_seat(&l)?;
        git(&l.target, &["init"])?;
        l.sql.execute_batch(
            "CREATE TABLE advances(n INTEGER);
             CREATE TRIGGER track_advances AFTER UPDATE OF webauthn_sign_count ON companion_devices
             WHEN NEW.id='phone' BEGIN INSERT INTO advances VALUES (NEW.webauthn_sign_count); END;",
        )?;
        let config = config()?;
        let engine = dispatch_engine(&l)?;
        let prompt_secret = "PROMPT_SECRET_DO_NOT_AUDIT";
        let prompt = format!("Fixture write. {prompt_secret}");
        let reference = "REF_SECRET_DO_NOT_AUDIT.txt";
        let pin_alias = "sol";
        fs::write(l.target.join(reference), "fixture reference")?;
        let request = |session: &str, direct| OrchStartReq {
            budget: None,
            prompt: prompt.clone(),
            refs: vec![reference.into()],
            pins: RoutePins {
                codex: Some(RolePin {
                    alias: Some(pin_alias.into()),
                    effort: None,
                    node: None,
                }),
                ..Default::default()
            },
            ..start(session, direct, false)
        };
        let session = l.db.create_session("p", "direct".into()).await?;
        let mut req = request(&session.id, true);
        let challenge = async |request, dispatch_gate| -> Result<ConfirmGate> {
            let input = DispatchRequest {
                request,
                dispatch_gate,
                budget_tokens: None,
            };
            let err = denied(
                engine
                    .start_as(phone("direct", 7), config.clone(), input)
                    .await,
                ErrorCode::ConfirmationRequired,
            );
            Ok(serde_json::from_value(err.detail.ok_or("gate")?)?)
        };
        let dispatch = challenge(req.clone(), None).await?;
        req.confirm = Some(challenge(req.clone(), Some(dispatch.clone())).await?);
        assert_eq!(challenge(req.clone(), None).await?, dispatch);
        let isolation = challenge(req.clone(), Some(dispatch.clone())).await?;
        req.isolation.as_mut().ok_or("isolation")?.confirm = Some(isolation);
        l.assert_counter(0, false)?;
        assert_eq!(
            l.scalar("SELECT count(*) FROM approval_audit WHERE request_id='direct' AND outcome='succeeded'")?,
            0
        );
        let input = DispatchRequest {
            request: req,
            dispatch_gate: Some(dispatch),
            budget_tokens: None,
        };
        engine
            .start_as(phone("direct", 7), config.clone(), input)
            .await?;
        engine.stop().await;
        l.assert_counter(7, false)?;
        assert_eq!(l.scalar("SELECT count(*) FROM advances")?, 1);
        assert_eq!(
            l.scalar("SELECT count(DISTINCT target_id) FROM approval_audit WHERE request_id='direct'
                      AND action='run.unsandboxed_write' AND outcome='succeeded' AND webauthn_used=1")?,
            2
        );
        assert_eq!(
            l.scalar(
                "SELECT count(*) FROM approval_audit WHERE request_id='direct'
                      AND action='run.dispatch' AND tier='t3' AND outcome='succeeded'"
            )?,
            1
        );

        // The seat is remembered; this start commits only the dispatch guard.
        let engine = dispatch_engine(&l)?;
        let session = l.db.create_session("p", "sandbox".into()).await?;
        let mut sandbox = request(&session.id, false);
        sandbox.confirm = Some(arr_kernel::approval::confirm::issue(
            R::TaskDispatch,
            Tier::T2,
            &json!(sandbox),
        )?);
        engine
            .start_as(phone("sandbox", 8), config.clone(), sandbox.clone())
            .await?;
        l.assert_counter(8, false)?;
        assert_eq!(l.scalar("SELECT count(*) FROM advances")?, 2);
        assert_eq!(
            l.scalar("SELECT count(*) FROM approval_audit WHERE request_id='sandbox'
                      AND action='run.dispatch' AND tier='t2' AND outcome='succeeded' AND webauthn_used=1")?,
            1
        );
        assert_eq!(
            l.scalar("SELECT count(*) FROM approval_audit WHERE request_id='sandbox' AND outcome='succeeded'")?,
            1
        );
        let mut stmt = l.sql.prepare(
            "SELECT detail_json FROM approval_audit
             WHERE action='run.dispatch' AND outcome='succeeded'",
        )?;
        let details = stmt
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(details.len(), 2);
        for detail in details {
            for secret in [prompt.as_str(), prompt_secret, reference, pin_alias] {
                assert!(!detail.contains(secret), "audit leaked {secret}");
            }
            let audit: serde_json::Value = serde_json::from_str(&detail)?;
            for key in ["payload", "prompt", "refs", "pins"] {
                assert!(audit.get(key).is_none(), "audit contains {key}");
            }
            assert_eq!(audit["projectId"], "p");
            let digest = audit["payloadDigest"].as_str().ok_or("payload digest")?;
            assert_eq!(digest.len(), 64);
            assert!(digest.bytes().all(|byte| byte.is_ascii_hexdigit()));
        }
        forbidden(
            engine
                .start_as(phone("different", 8), config, sandbox)
                .await,
            "WebAuthnCounterRegressed",
        );
        l.assert_counter(8, true)?;
        engine.stop().await;
        Ok(())
    }

    #[tokio::test]
    async fn separate_admissions_accept_only_same_device_request_and_current_counter() -> Result {
        let l = Lab::new().await?;
        span(&l)?;
        let runs = RunService::new(&l.paths, |_| {});
        for (request, count) in [("one", 1), ("one", 1), ("two", 2)] {
            denied(
                runs.cancel_as(phone(request, count), &l.db, "span").await,
                ErrorCode::RunNotActive,
            );
            l.assert_counter(count, false)?;
        }
        assert_eq!(
            l.scalar("SELECT count(*) FROM approval_audit WHERE action='run.stop' AND outcome='succeeded'")?,
            3
        );
        forbidden(
            runs.cancel_as(phone("one", 1), &l.db, "span").await,
            "WebAuthnCounterRegressed",
        );
        l.assert_counter(2, true)?;
        Ok(())
    }

    #[tokio::test]
    async fn start_preserves_actor_for_placement_hooks_and_direct_writes() -> Result {
        let l = Lab::new().await?;
        git(&l.target, &["init"])?;
        let engine = dispatch_engine(&l)?;
        let config = config()?;
        register_seat(&l)?;
        let session = l.db.create_session("p", "guard".into()).await?;
        let mut spec = builtin_layout_design_template();
        spec.id = "dispatch-test".into();
        spec.builtin = false;
        spec.edges.clear();
        spec.gates.clear();
        spec.nodes.retain(|node| node.id == "executor");
        spec.nodes[0].binding = Some(NodeBinding {
            seats: vec![ExecutionSeat {
                executable_id: "codex".into(),
                alias_id: "sol".into(),
                device_id: "local".into(),
                effort: Effort::High,
            }],
            ..Default::default()
        });
        let spec = l.db.save_workflow_template(spec).await?;
        let request = |direct, hooks| OrchStartReq {
            budget: None,
            workflow_id: Some(spec.id.clone()),
            ..start(&session.id, direct, hooks)
        };
        for direct in [false, true] {
            let actor = device("phone", &new_id(), PathTag::Relay, None);
            forbidden(
                engine
                    .start_as(actor, config.clone(), request(direct, true))
                    .await,
                "DesktopOnly",
            );
        }
        let actor = device("phone", &new_id(), PathTag::Relay, None);
        forbidden(
            engine
                .start_as(actor, config.clone(), request(true, false))
                .await,
            "WebAuthnRequired",
        );
        assert_eq!(l.scalar("SELECT count(*) FROM approval_audit WHERE channel='companion_relay' AND action='run.allow_repo_hooks'")?, 2);
        assert_eq!(l.scalar("SELECT count(*) FROM approval_audit WHERE channel='companion_relay' AND action='run.dispatch' AND outcome='forbidden'")?, 1);
        for effect in ["confirm", "deny"] {
            let rules = json!({"placementRules":[{"id":"rule","enabled":true,
                "selector":{"deviceScope":"any"},"origin":"user","effect":effect}]});
            l.sql.execute(
                "UPDATE policy_profiles SET rules_json=?1 WHERE active=1",
                [rules.to_string()],
            )?;
            let mut req = request(false, false);
            req.confirm = Some(arr_kernel::approval::confirm::issue(
                R::TaskDispatch,
                Tier::T2,
                &json!(req),
            )?);
            let result = engine
                .start_as(phone(&new_id(), 1), config.clone(), req)
                .await;
            if effect == "confirm" {
                forbidden(result, "DesktopOnly");
            } else {
                denied(result, ErrorCode::PlacementRuleDenied);
            }
        }
        assert_eq!(l.scalar("SELECT count(*) FROM approval_audit WHERE channel='companion_direct' AND action='placement.confirm'")?, 2);
        assert_eq!(
            l.scalar("SELECT count(*) FROM approval_audit WHERE channel='desktop'")?,
            0
        );
        l.sql.execute(
            "UPDATE policy_profiles SET rules_json=?1 WHERE active=1",
            [json!({"placementRules":[]}).to_string()],
        )?;
        let err = denied(
            engine.start(config, request(true, true)).await,
            ErrorCode::ConfirmationRequired,
        );
        assert!(err.message.contains("repository Git hooks"));
        assert_eq!(l.scalar("SELECT count(*) FROM approval_audit WHERE channel='desktop' AND action='run.unsandboxed_write'")?, 1);
        assert_eq!(
            l.scalar("SELECT count(*) FROM orchestration_runs WHERE session_id<>'s'")?,
            0
        );
        engine.stop().await;
        Ok(())
    }
}
