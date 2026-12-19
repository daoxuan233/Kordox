#![forbid(unsafe_code)]
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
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
            approval_audit::{self, AuditEntry},
            decisions::{DecisionWrite, NewDecision},
            orchestration::{NewRun, RunPatch},
            verify_profiles::VerifyProfileSource,
        },
        Storage,
    },
};
use arr_kernel_api::{companion::PathTag, ActorContext, SessionEvidence, Tier, VerifiedCompanion};
use rusqlite::{params, Connection};
use serde_json::json;
type Result<T = ()> = std::result::Result<T, Box<dyn std::error::Error>>;

struct Lab {
    _dir: tempfile::TempDir,
    sql: Connection,
    db: Storage,
    runs: RunService,
    project: String,
    input: HarnessDecisionReq,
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
        db.apply_transition(
            &run.id,
            run.rev,
            RunPatch {
                state: Some(OrchestrationState::AwaitingDecision),
                resume_state: Some(Some(OrchestrationState::Execution)),
                ..Default::default()
            },
            vec![],
            vec![],
            vec![DecisionWrite::Insert(NewDecision {
                id: decision.clone(),
                kind: DecisionKind::VerifyUntrusted,
                title: "Trust".into(),
                context: "profile".into(),
                options: vec![DecisionOption {
                    choice: DecisionChoiceKind::TrustAndRun,
                    label: "trust".into(),
                    recommended: false,
                    requires_confirm: true,
                    disabled_reason: None,
                }],
                step_id: None,
                task_card_id: None,
                anchor_span_id: None,
            })],
            vec![],
        )
        .await?;
        let input = HarnessDecisionReq {
            request_id: new_id(),
            run_id: run.id,
            decision_id: decision,
            rev: 0,
            confirm: None,
        };
        Ok(Self {
            _dir: dir,
            project,
            sql: Connection::open(&paths.db_path)?,
            db,
            runs: RunService::new(&paths, |_| {}),
            input,
        })
    }

    async fn error(&self, actor: ActorContext, choice: DecisionChoiceKind) -> Result<AppError> {
        let engine = OrchestratorEngine::new(
            self.db.clone(),
            self.runs.clone(),
            runner::local_with_exec(fake_exec::fake()),
        );
        let result = engine
            .decide_as(actor, None, self.input.clone().decision(choice))
            .await;
        engine.shutdown().await;
        result.err().ok_or("unexpected authorization".into())
    }

    fn card(&self) -> Result<()> {
        self.sql.execute("INSERT INTO task_cards(id,run_id,card_key,seq,title,goal,write_scope_json,acceptance_json,
            stage,r3_limit,created_at,updated_at,attempts,verify_state,verify_mode)
            VALUES ('card',?1,'TC-01',1,'t','g','[]','[]','dispatched',1,1,1,1,'pending','required')",[&self.input.run_id])?;
        self.sql.execute("INSERT INTO orchestration_steps(id,run_id,seq,phase,kind,role,task_card_id,state,created_at)
            VALUES ('step',?1,1,'execution','execution',?2,'card','pending',1)",
            params![self.input.run_id,arr_kernel::storage::lane::lane_code(Slot::Executor)])?;
        Ok(())
    }
}

#[tokio::test]
async fn verify_trust_rejects_non_desktop_user() -> Result {
    let lab = Lab::new().await?;
    lab.sql.execute(
        "INSERT INTO companion_devices(id,display_name,pubkey,fingerprint,created_at,scopes_json,
            grants_json,tier_max,webauthn_cred)
         VALUES ('phone','test','key','fp',1,json_array(?1),json_array('command_approval'),'t2','phone')",
        [&lab.project],
    )?;
    let actor = ActorContext::companion_for_test(VerifiedCompanion {
        device_id: "phone".into(),
        request_id: lab.input.request_id.clone(),
        sig: "sig".into(),
        session: SessionEvidence {
            session_id: [1; 16],
            path: PathTag::Lan,
        },
        webauthn: None,
    });
    let err = lab.error(actor, DecisionChoiceKind::TrustAndRun).await?;
    assert_eq!(err.code, ErrorCode::GuardForbidden);
    assert_eq!(err.detail.ok_or("missing reason")?["reason"], "DesktopOnly");
    Ok(())
}

#[tokio::test]
async fn verify_trust_rejects_desktop_non_user() -> Result {
    let lab = Lab::new().await?;
    let err = lab
        .error(ActorContext::system(), DecisionChoiceKind::TrustAndRun)
        .await?;
    assert_eq!(err.code, ErrorCode::GuardForbidden);
    assert!(err.message.contains("desktop user"));
    Ok(())
}

#[tokio::test]
async fn server_findings_determine_authority_and_list_is_a_projection() -> Result {
    let lab = Lab::new().await?;
    lab.card()?;
    let sql = &lab.sql;
    sql.execute("UPDATE orchestration_steps SET state='done'", [])?;
    sql.execute("INSERT INTO card_worktrees(id,run_id,task_card_id,attempt,path,base_sha,harvest_sha,state,created_at,updated_at)
        VALUES ('tree',?1,'card',1,'/var/tmp/outside',?2,?3,'harvested',1,1)",params![lab.input.run_id,"a".repeat(40),"b".repeat(40)])?;
    sql.execute("UPDATE decisions SET kind='harvest_findings',task_card_id='card',step_id='step',options_json=?1",
        [json!([{"choice":"accept_findings","label":"accept","recommended":false,"requiresConfirm":true,"disabledReason":null}]).to_string()])?;
    for (check, class, tier) in [
        ("ci_lockfile", "risk", "t2"),
        ("write_scope", "risk", "t3"),
        ("git_integrity", "integrity", ""),
    ] {
        sql.execute("INSERT INTO harvest_findings(id,card_worktree_id,check_id,class,path,fingerprint,detail_json,created_at)
            VALUES (?1,'tree',?1,?2,'file',?3,?4,1)",params![check,class,"c".repeat(64),json!({"ignored":"never-show"}).to_string()])?;
        let error = lab
            .error(desktop_owner(), DecisionChoiceKind::AcceptFindings)
            .await?;
        if class == "integrity" {
            assert_eq!(error.code, ErrorCode::GuardForbidden);
            assert!(sql
                .execute(
                    "UPDATE harvest_findings SET resolution='accepted' WHERE class='integrity'",
                    []
                )
                .is_err());
        } else {
            assert_eq!(error.code, ErrorCode::ConfirmationRequired);
            assert_eq!(error.detail.ok_or("no confirmation")?["tier"], tier);
            let entry = lab
                .db
                .list_approval_audit(Default::default(), None, 1)
                .await?
                .pop()
                .ok_or("no audit")?
                .entry;
            assert_eq!(entry.action, "harvest.findings_accepted");
            assert_eq!(entry.tier, tier);
            assert_eq!(entry.outcome, "rejected");
        }
    }
    let findings = lab
        .db
        .harvest_findings_list(HarvestFindingsListReq {
            card_worktree_id: "tree".into(),
        })
        .await?;
    assert_eq!(findings.len(), 3);
    assert!(!serde_json::to_string(&findings)?.contains("never-show"));
    let req = || CardWorktreesListReq {
        run_id: lab.input.run_id.clone(),
        task_card_id: Some("card".into()),
    };
    let trees = lab.db.card_worktrees_list(req()).await?;
    assert_eq!(trees.len(), 1);
    assert!(trees[0].relative_path.is_none());
    for (suffix, expected) in [
        ("", Some(".")),
        ("/sub/tree", Some("sub/tree")),
        ("/../outside", None),
        ("/C:/outside", None),
        (r"/sub\..\outside", None),
    ] {
        sql.execute(
            "UPDATE card_worktrees SET path=(SELECT root_path FROM projects WHERE id=?1) || ?2",
            params![lab.project, suffix],
        )?;
        let trees = lab.db.card_worktrees_list(req()).await?;
        assert_eq!(trees[0].relative_path.as_deref(), expected);
    }
    let count = || {
        sql.query_row("SELECT count(*) FROM approval_audit", [], |r| {
            r.get::<_, i64>(0)
        })
    };
    let before = count()?;
    sql.execute("UPDATE card_worktrees SET updated_at='invalid'", [])?;
    assert!(lab.db.card_worktrees_list(req()).await.is_err());
    assert_eq!(count()?, before);
    Ok(())
}

#[tokio::test]
async fn trusted_mode_override_is_t1_and_replay_does_not_advance_revision() -> Result {
    let mut lab = Lab::new().await?;
    lab.card()?;
    let p = lab
        .db
        .insert_verify_profile_snapshot(&lab.project, VerifyProfileSource::RepoFile, "version = 1")
        .await?;
    lab.sql.execute(
        "UPDATE orchestration_runs SET verify_profile_id=?1",
        [&p.id],
    )?;
    let err = lab
        .error(desktop_owner(), DecisionChoiceKind::TrustAndRun)
        .await?;
    assert_eq!(err.code, ErrorCode::ConfirmationRequired);
    let challenge = err.detail.ok_or("no trust challenge")?;
    assert_eq!(challenge["verification"]["configSha256"], p.config_sha256);
    let gate = arr_kernel::approval::confirm::issue(
        ConfirmReason::VerifyTrust,
        Tier::T2,
        &challenge["verification"],
    )?;
    // Seed the same two linked receipts as B09 without starting a verifier.
    let actor = ActorContext::desktop_with_request(lab.input.request_id.clone());
    {
        let tx = lab.sql.transaction()?;
        tx.execute(
            "UPDATE decisions SET state='resolved',choice='trust_and_run',
            choice_json=?1,actor='user',actor_channel='desktop',actor_device_id=?2,
            request_id=?3,resolved_at=10,rev=1 WHERE id=?4",
            params![
                json!({"confirm":gate}).to_string(),
                actor.device_id(),
                actor.request_id(),
                lab.input.decision_id
            ],
        )?;
        let seq = approval_audit::append(
            &tx,
            &AuditEntry {
                action: "verify.trust".into(),
                target_id: p.id.clone(),
                tier: "t2".into(),
                actor_kind: "user".into(),
                actor_device_id: actor.device_id().map(str::to_owned),
                channel: "desktop".into(),
                webauthn_used: actor.webauthn().is_some(),
                request_id: actor.request_id().map(str::to_owned),
                outcome: "succeeded".into(),
                detail: json!({"config_sha256":p.config_sha256,"confirm":gate,
                "runId":lab.input.run_id,"decisionId":lab.input.decision_id}),
                occurred_at: 10,
            },
        )?;
        arr_kernel::storage::repo::verify_profiles::mark_trusted(
            &tx,
            &lab.project,
            &p.id,
            &actor,
            seq,
        )?;
        tx.commit()?;
    }
    for (rev, mode) in [(0, VerifyMode::Advisory), (1, VerifyMode::Required)] {
        let req = CardVerifyOverrideReq {
            request_id: new_id(),
            run_id: lab.input.run_id.clone(),
            task_card_id: "card".into(),
            mode,
            rev,
            confirm: None,
        };
        for _ in 0..2 {
            lab.db
                .card_verify_override(desktop_owner(), req.clone())
                .await?;
        }
        let view = lab.db.get_run_view(&lab.input.run_id).await?;
        assert_eq!(view.task_cards[0].verify_mode, Some(mode));
        assert_eq!(view.task_cards[0].rev, rev + 1);
        let entries = lab
            .db
            .list_approval_audit(Default::default(), None, 2)
            .await?;
        assert_eq!(entries[0].entry.outcome, "replayed");
        assert_eq!(entries[1].entry.outcome, "succeeded");
        assert!(entries
            .iter()
            .all(|r| r.entry.action == "verify.mode_override" && r.entry.tier == "t1"));
        // Same target, actor and T1 action: only the parameter fingerprint changes.
        let changed = CardVerifyOverrideReq {
            rev: rev + 1,
            ..req
        };
        let err = lab
            .db
            .card_verify_override(desktop_owner(), changed)
            .await
            .err()
            .ok_or("accepted a changed revision under the original request id")?;
        assert_eq!(err.code, ErrorCode::IdempotencyConflict);
        let view = lab.db.get_run_view(&lab.input.run_id).await?;
        assert_eq!(view.task_cards[0].rev, rev + 1);
        assert_eq!(view.task_cards[0].verify_mode, Some(mode));
    }
    Ok(())
}

#[tokio::test]
async fn skip_requires_confirmation_and_replay_is_exact() -> Result {
    let lab = Lab::new().await?;
    lab.card()?;
    let p = lab
        .db
        .insert_verify_profile_snapshot(&lab.project, VerifyProfileSource::RepoFile, "version=1")
        .await?;
    lab.sql.execute(
        "UPDATE orchestration_runs SET verify_profile_id=?1",
        [&p.id],
    )?;
    let mut req = CardVerifyOverrideReq {
        request_id: new_id(),
        run_id: lab.input.run_id.clone(),
        task_card_id: "card".into(),
        mode: VerifyMode::Skip,
        rev: 0,
        confirm: None,
    };
    let error = lab
        .db
        .card_verify_override(desktop_owner(), req.clone())
        .await
        .err()
        .ok_or("missing challenge")?;
    assert_eq!(error.code, ErrorCode::ConfirmationRequired);
    let detail = error.detail.ok_or("missing detail")?;
    assert_eq!(detail["reason"], "accept_unverified");
    assert_eq!(detail["tier"], "t2");
    req.confirm = Some(serde_json::from_value(detail)?);
    for _ in 0..2 {
        lab.db
            .card_verify_override(desktop_owner(), req.clone())
            .await?;
    }
    let log = lab
        .db
        .list_approval_audit(Default::default(), None, 3)
        .await?;
    assert_eq!(
        log.iter()
            .map(|row| row.entry.outcome.as_str())
            .collect::<Vec<_>>(),
        ["replayed", "succeeded", "rejected"]
    );
    assert!(log
        .iter()
        .all(|row| row.entry.action == "verify.skip" && row.entry.tier == "t2"));
    req.mode = VerifyMode::Advisory;
    let changed = lab
        .db
        .card_verify_override(desktop_owner(), req)
        .await
        .err()
        .ok_or("replayed altered request")?;
    assert_eq!(changed.code, ErrorCode::IdempotencyConflict);
    let profile = lab
        .db
        .verify_profile_get(
            VerifyProfileGetReq {
                project_id: lab.project,
                run_id: Some(lab.input.run_id),
            },
            &lab.runs,
        )
        .await?
        .ok_or("missing profile")?;
    assert_eq!(profile.config_sha256, p.config_sha256);
    assert_eq!(profile.trusted_at, None);
    let log = lab
        .db
        .card_verifications_list(CardVerificationsListReq {
            task_card_id: "card".into(),
            attempt: Some(1),
            round: Some(0),
        })
        .await?;
    assert!(log.is_empty());
    Ok(())
}

#[test]
fn fixed_actions_and_strict_wire_contract() -> Result {
    for (action, tier, reason, capability) in [
        (
            Action::VerifyTrust,
            Tier::T2,
            Some(ConfirmReason::VerifyTrust),
            "command_approval",
        ),
        (
            Action::VerifySkip(true),
            Tier::T2,
            Some(ConfirmReason::AcceptUnverified),
            "command_approval",
        ),
        (
            Action::VerifyModeOverride,
            Tier::T1,
            None,
            "command_approval",
        ),
        (
            Action::AcceptHarvestFindings {
                out_of_scope: false,
            },
            Tier::T2,
            Some(ConfirmReason::HarvestFindings),
            "command_approval",
        ),
        (
            Action::AcceptHarvestFindings { out_of_scope: true },
            Tier::T3,
            Some(ConfirmReason::HarvestFindings),
            "force_out_of_scope_merge",
        ),
    ] {
        let d = action.descriptor("target".into());
        assert_eq!(
            (d.tier, d.confirm, d.capability),
            (tier, reason, capability)
        );
    }
    let mut input = json!({"requestId":"1","runId":"2","decisionId":"3","rev":0});
    serde_json::from_value::<HarnessDecisionReq>(input.clone())?;
    input["tier"] = json!("t2");
    assert!(serde_json::from_value::<HarnessDecisionReq>(input).is_err());
    let reasons = include_str!("../../arr-kernel-api/src/guard.rs")
        .split_once("pub enum ConfirmReason {")
        .ok_or("enum")?
        .1
        .split_once('}')
        .ok_or("end")?
        .0;
    assert_eq!(reasons.matches(',').count(), 18);
    Ok(())
}
