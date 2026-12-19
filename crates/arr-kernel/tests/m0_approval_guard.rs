#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;

use std::{error::Error, path::Path, process::Command};

use arr_kernel::{
    approval::guard::{desktop_owner, Action},
    error::{AppError, ErrorCode},
    ids::new_id,
    ipc::dto::*,
    orchestrator::OrchestratorEngine,
    paths::AppPaths,
    runner,
    runs::RunService,
    sandbox::{worktree::WorktreeManager, LEGACY_ISO_REF_NAMESPACE},
    storage::{
        repo::{
            approval_audit::{AuditFilter, AuditRecord},
            decisions::{DecisionWrite, NewDecision},
            orchestration::{NewRun, RunPatch},
        },
        Storage,
    },
};
use arr_kernel_api::{
    companion::PathTag, ActorContext, CompanionFactors, SessionEvidence, Tier, VerifiedCompanion,
    WebAuthnEvidence,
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
    paths: AppPaths,
    root: std::path::PathBuf,
    _dir: TempDir,
}

impl Lab {
    async fn new() -> Result<Self> {
        let dir = tempfile::tempdir()?;
        let p = dunce::canonicalize(dir.path())?;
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
            paths,
            req,
            project,
            engine,
            root,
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
fn policy() -> PolicyUpdateReq {
    PolicyUpdateReq {
        id: PolicyPresetId::Strict,
        confirm: None,
        rules: None,
        passthrough_allowlist: None,
    }
}
fn consent(granted: bool) -> ConsentGrantReq {
    ConsentGrantReq {
        scope: ConsentScope::LiveProbe,
        version: "1".into(),
        granted,
    }
}

#[tokio::test]
async fn guard_pipeline_order_enforced() -> Result {
    let l = Lab::new().await?;
    let actor = l.companion(&[], "t1", false)?;
    let mut req = l.req.clone();
    req.choice = DecisionChoiceKind::Resume;
    let mut wire = serde_json::to_value(&req)?;
    wire.as_object_mut()
        .ok_or("request object")?
        .remove("requestId");
    assert!(serde_json::from_value::<OrchDecideReq>(wire).is_err());
    req.request_id.clear();
    denied(
        l.decide(actor.clone(), req.clone()).await,
        ErrorCode::InvalidArgument,
    );
    req.request_id = l.req.request_id.clone();
    denied(
        l.decide(actor, req.clone()).await,
        ErrorCode::GuardForbidden,
    );
    denied(
        l.decide(desktop_owner(), req).await,
        ErrorCode::ConfirmationRequired,
    );
    assert_eq!(l.latest().await?.seq, 4);
    Ok(())
}

#[tokio::test]
async fn forged_confirm_rejected_and_audited() -> Result {
    let l = Lab::new().await?;
    let mut req = l.req.clone();
    req.choice = DecisionChoiceKind::Resume;
    req.confirm = Some(ConfirmGate {
        reason: ConfirmReason::RemoteRedispatch,
        digest: "0".repeat(64),
    });
    let before = l.view().await?;
    denied(
        l.decide(desktop_owner(), req).await,
        ErrorCode::ConfirmDigestMismatch,
    );
    assert_eq!(l.view().await?, before);
    assert_eq!(
        l.latest().await?.entry.detail["code"],
        "CONFIRM_DIGEST_MISMATCH"
    );
    Ok(())
}

#[tokio::test]
async fn external_approval_only_forbidden_and_audited() -> Result {
    let l = Lab::new().await?;
    l.sql.execute(
        "UPDATE orchestration_runs SET error_code='CONFIRMATION_REQUIRED', external_approval_only=1 WHERE id=?1",
        [&l.req.run_id],
    )?;
    let req = OrchDecideReq {
        request_id: new_id(),
        choice: DecisionChoiceKind::Resume,
        ..l.req.clone()
    };
    denied(
        l.decide(desktop_owner(), req).await,
        ErrorCode::GuardForbidden,
    );
    let audit = l.latest().await?.entry;
    assert_eq!(audit.outcome, "forbidden");
    assert_eq!(
        audit.detail["detail"]["reason"],
        "ExternalApprovalOnlyForbidden"
    );
    // An ordinary transition and then an allowed decision may both write the
    // error fields without carrying the migrated flag in their patches.
    let view = l.db.get_run_view(&l.req.run_id).await?;
    l.db.apply_transition(
        &l.req.run_id,
        view.rev,
        RunPatch {
            error_code: Some(None),
            ..Default::default()
        },
        vec![],
        vec![],
        vec![],
        vec![],
    )
    .await?;
    denied(
        l.decide(
            desktop_owner(),
            OrchDecideReq {
                request_id: new_id(),
                choice: DecisionChoiceKind::Resume,
                ..l.req.clone()
            },
        )
        .await,
        ErrorCode::GuardForbidden,
    );
    l.decide(desktop_owner(), l.req.clone()).await?;
    assert!(l.sql.query_row(
        "SELECT external_approval_only FROM orchestration_runs WHERE id=?1",
        [&l.req.run_id],
        |row| row.get::<_, bool>(0),
    )?);
    Ok(())
}

#[tokio::test]
async fn generic_confirmation_is_not_an_external_only_denial() -> Result {
    let l = Lab::new().await?;
    l.sql.execute(
        "UPDATE orchestration_runs SET error_code='CONFIRMATION_REQUIRED' WHERE id=?1",
        [&l.req.run_id],
    )?;
    let req = OrchDecideReq {
        choice: DecisionChoiceKind::Resume,
        ..l.req.clone()
    };
    denied(
        l.decide(desktop_owner(), req).await,
        ErrorCode::ConfirmationRequired,
    );
    Ok(())
}

#[tokio::test]
async fn guard_denial_never_mutates_state() -> Result {
    let l = Lab::new().await?;
    let actor = l.companion(&["command_approval"], "t3_full", false)?;
    l.sql
        .execute("UPDATE companion_devices SET scopes_json='[]'", [])?;
    let before = l.view().await?;
    let initial_logs = l.db.list_audit_logs(None, 50).await?.len();
    denied(
        l.decide(actor, l.req.clone()).await,
        ErrorCode::GuardForbidden,
    );
    assert_eq!(l.view().await?, before);
    assert_eq!(l.db.list_audit_logs(None, 50).await?.len(), initial_logs);
    Ok(())
}

#[tokio::test]
async fn rejection_audited_in_separate_tx() -> Result {
    let l = Lab::new().await?;
    // Fail at COMMIT, after the run, decision, both audit records and receipt have been written.
    l.sql.execute_batch(
        "CREATE TABLE fault(id TEXT REFERENCES decisions(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER fail_commit AFTER UPDATE OF request_id ON decisions
        BEGIN INSERT INTO fault VALUES ('no-such-decision'); END;",
    )?;
    let before = l.view().await?;
    let initial_logs = l.db.list_audit_logs(None, 20).await?.len();
    denied(
        l.decide(desktop_owner(), l.req.clone()).await,
        ErrorCode::DbError,
    );
    assert_eq!(l.view().await?, before);
    assert_eq!(
        l.sql
            .query_row("SELECT count(*) FROM fault", [], |r| r.get::<_, i64>(0))?,
        0
    );
    assert_eq!(l.db.list_audit_logs(None, 20).await?.len(), initial_logs);
    let last = l.latest().await?;
    assert_eq!((last.seq, last.entry.outcome.as_str()), (2, "rejected"));
    assert_eq!(last.entry.request_id.as_ref(), Some(&l.req.request_id));
    Ok(())
}

#[tokio::test]
async fn decision_records_actor_channel_request_id() -> Result {
    let l = Lab::new().await?;
    let actor = l.companion(&["command_approval"], "t1", false)?;
    // Stopping a recovered run needs no challenge; don't journal an unverified one.
    let request = OrchDecideReq {
        confirm: Some(ConfirmGate {
            reason: ConfirmReason::RemoteRedispatch,
            digest: "unverified".into(),
        }),
        ..l.req.clone()
    };
    let result = l.decide(actor, request).await?;
    let d = &result.decisions[0];
    assert_eq!(d.resolved_by_channel.as_deref(), Some("companion_direct"));
    assert_eq!(d.resolved_by_device_id.as_deref(), Some("phone"));
    let stored =
        l.db.decision_by_request_id(&l.req.request_id)
            .await?
            .ok_or("missing")?;
    assert_eq!(stored.attribution.actor_sig.as_deref(), Some("attested"));
    let metadata = stored.choice_json.ok_or("resolution metadata")?;
    assert!(metadata["confirm"].is_null() && metadata["approvalRequest"]["confirm"].is_null());
    let audit = l.latest().await?.entry;
    assert_eq!(audit.request_id, Some(l.req.request_id.clone()));
    assert_eq!(audit.actor_device_id, d.resolved_by_device_id);
    assert_eq!(audit.channel, "companion_direct");
    assert!(audit.occurred_at > 0 && audit.webauthn_used);
    Ok(())
}

#[tokio::test]
async fn same_request_id_replays_success() -> Result {
    let l = Lab::new().await?;
    let (first, other) = tokio::join!(
        l.decide(desktop_owner(), l.req.clone()),
        l.decide(desktop_owner(), l.req.clone())
    );
    let receipt = serde_json::to_value(first?)?;
    assert_eq!(receipt, serde_json::to_value(other?)?);
    l.sql.execute(
        "UPDATE orchestration_runs SET rev=rev+1 WHERE id=?1",
        [&l.req.run_id],
    )?;
    assert_eq!(
        receipt,
        serde_json::to_value(l.decide(desktop_owner(), l.req.clone()).await?)?
    );
    assert_eq!(l.latest().await?.entry.outcome, "replayed");
    assert_eq!(
        l.db.list_audit_logs(Some(&l.req.decision_id), 20)
            .await?
            .len(),
        1
    );
    Ok(())
}

#[tokio::test]
async fn same_request_id_other_decision_conflict() -> Result {
    let l = Lab::new().await?;
    l.decide(desktop_owner(), l.req.clone()).await?;
    let before = l.view().await?;
    denied(
        l.decide(
            desktop_owner(),
            OrchDecideReq {
                choice: DecisionChoiceKind::Resume,
                ..l.req.clone()
            },
        )
        .await,
        ErrorCode::IdempotencyConflict,
    );
    assert_eq!(
        l.latest().await?.entry.detail["code"],
        "IDEMPOTENCY_CONFLICT"
    );
    assert_eq!(l.view().await?, before);
    Ok(())
}

#[tokio::test]
async fn stale_detail_includes_resolver() -> Result {
    let l = Lab::new().await?;
    let view = l
        .decide(
            l.companion(&["command_approval"], "t1", false)?,
            l.req.clone(),
        )
        .await?;
    let err = denied(
        l.decide(
            desktop_owner(),
            OrchDecideReq {
                request_id: new_id(),
                ..l.req.clone()
            },
        )
        .await,
        ErrorCode::DecisionStale,
    );
    assert_eq!(
        err.detail,
        Some(json!({
            "state": "resolved",
            "currentRev": view.decisions[0].rev,
            "actorChannel": "companion_direct",
            "actorPath": "lan",
            "actorDeviceId": "phone",
            "actorDeviceName": "test",
            "actorDeviceRevoked": false,
            "resolvedAt": view.decisions[0].resolved_at,
            "choice": "stop"
        }))
    );
    assert_eq!(l.latest().await?.entry.outcome, "stale");
    Ok(())
}

#[tokio::test]
async fn desktop_default_grants_with_confirm() -> Result {
    let l = Lab::new().await?;
    let mut req = policy();
    let err = denied(
        l.db.update_policy(req.clone()).await,
        ErrorCode::ConfirmationRequired,
    );
    req.confirm = Some(serde_json::from_value(
        err.detail.ok_or("missing challenge")?,
    )?);
    assert_eq!(l.db.update_policy(req).await?.id, PolicyPresetId::Strict);
    assert_eq!(
        Action::PlacementConfirm.descriptor("rule".into()).confirm,
        Some(ConfirmReason::PlacementConfirm)
    );
    assert_eq!(
        (Action::SandboxMerge { out_of_scope: true })
            .descriptor("out".into())
            .tier,
        Tier::T3
    );
    Ok(())
}

#[tokio::test]
async fn companion_without_grant_forbidden() -> Result {
    let l = Lab::new().await?;
    let err = denied(
        l.decide(l.companion(&[], "t1", false)?, l.req.clone())
            .await,
        ErrorCode::GuardForbidden,
    );
    assert_eq!(
        err.detail.ok_or("missing reason")?["reason"],
        "MissingCapability"
    );
    Ok(())
}

#[tokio::test]
async fn companion_revoked_forbidden() -> Result {
    let l = Lab::new().await?;
    let actor = l.companion(&["command_approval"], "t1", false)?;
    l.decide(actor.clone(), l.req.clone()).await?;
    l.sql
        .execute("UPDATE companion_devices SET revoked_at=1", [])?;
    let err = denied(
        l.decide(actor, l.req.clone()).await,
        ErrorCode::GuardForbidden,
    );
    assert_eq!(
        err.detail.ok_or("missing reason")?["reason"],
        "DeviceRevoked"
    );
    Ok(())
}

#[tokio::test]
async fn tier_above_tier_max_forbidden() -> Result {
    let l = Lab::new().await?;
    let actor = l.companion(&["policy_rule_edit", "command_approval"], "t1", false)?;
    let err = denied(
        l.db.update_policy_as(actor.clone(), policy()).await,
        ErrorCode::GuardForbidden,
    );
    assert_eq!(err.detail.ok_or("missing reason")?["reason"], "DesktopOnly");
    l.sql.execute(
        "UPDATE companion_devices SET webauthn_cred='phone' WHERE id='phone'",
        [],
    )?;
    let req = OrchDecideReq {
        choice: DecisionChoiceKind::Resume,
        ..l.req.clone()
    };
    let err = denied(
        l.decide(actor, req.clone()).await,
        ErrorCode::GuardForbidden,
    );
    assert_eq!(
        err.detail.ok_or("missing reason")?["reason"],
        "TierExceeded"
    );
    l.sql.execute(
        "UPDATE companion_devices SET tier_max='t2' WHERE id='phone'",
        [],
    )?;
    let actor = ActorContext::companion_for_test(VerifiedCompanion {
        device_id: "phone".into(),
        request_id: l.req.request_id.clone(),
        sig: "attested".into(),
        session: SessionEvidence {
            session_id: [1; 16],
            path: PathTag::Lan,
        },
        webauthn: None,
    });
    let err = denied(l.decide(actor, req).await, ErrorCode::GuardForbidden);
    assert_eq!(
        err.detail.ok_or("missing reason")?["reason"],
        "WebAuthnRequired"
    );
    Ok(())
}

#[tokio::test]
async fn consent_change_audited_with_prev() -> Result {
    let l = Lab::new().await?;
    let old = l.db.decide_consent(consent(true)).await?;
    assert!(l.latest().await?.entry.detail["previous_value"].is_null());
    let new = l.db.decide_consent(consent(false)).await?;
    let row = l.latest().await?;
    assert_eq!(
        row.entry.detail,
        json!({"previous_value":old,"new_value":new})
    );
    assert_eq!(
        l.db.list_audit_logs(Some("live_probe"), 1).await?[0]
            .entry
            .payload
            .as_ref()
            .ok_or("log")?["approvalAuditSeq"],
        row.seq
    );
    Ok(())
}

#[tokio::test]
async fn policy_update_audited_with_prev() -> Result {
    let l = Lab::new().await?;
    let previous = l.db.active_policy().await?;
    let mut req = policy();
    req.confirm = Some(serde_json::from_value(
        denied(
            l.db.update_policy(req.clone()).await,
            ErrorCode::ConfirmationRequired,
        )
        .detail
        .ok_or("challenge")?,
    )?);
    let new = l.db.update_policy(req.clone()).await?;
    assert_eq!(
        l.latest().await?.entry.detail,
        json!({"previous_value":previous,"new_value":new})
    );
    denied(
        l.db.update_policy(req).await,
        ErrorCode::ConfirmDigestMismatch,
    );
    Ok(())
}

fn git(root: &Path, args: &[&str]) -> Result<String> {
    let out = Command::new("git").current_dir(root).args(args).output()?;
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    Ok(String::from_utf8(out.stdout)?.trim().into())
}

#[tokio::test]
async fn legacy_refs_require_exact_selection_confirmation_and_preserve_other_refs() -> Result {
    let l = Lab::new().await?;
    let manager = WorktreeManager::new(&l.paths.data_dir).with_exec(fake_exec::fixtures(None));
    let root = l.root.clone();
    git(&root, &["init", "-b", "main"])?;
    let commit = |message| {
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
                message,
            ],
        )
    };
    commit("base")?;
    let base = git(&root, &["rev-parse", "HEAD"])?;
    let recorded: &str = &format!("{LEGACY_ISO_REF_NAMESPACE}recorded");
    let inventory: &str = &format!("{LEGACY_ISO_REF_NAMESPACE}inventory");
    let symbolic: &str = &format!("{LEGACY_ISO_REF_NAMESPACE}symbolic");
    git(&root, &["update-ref", recorded, &base])?;
    git(&root, &["update-ref", inventory, &base])?;
    git(&root, &["symbolic-ref", symbolic, "refs/heads/main"])?;
    l.sql.execute(
        "INSERT INTO legacy_isolation_refs(project_id,ref_name,base_sha,origin,state,created_at,updated_at)
         VALUES(?1,?2,?3,'recorded','held',10,10)",
        params![l.project, recorded, base],
    )?;

    let preview = manager.legacy_refs_preview(&l.db, &l.project).await?;
    assert_eq!(preview.len(), 3);
    let row = preview
        .iter()
        .find(|r| r.id == recorded)
        .ok_or("recorded ref")?;
    assert!(row.cleanable && row.merged_into_head);
    assert_eq!(row.created_at, Some(10));
    assert_eq!(row.state, Some(IsoRefState::Held));
    assert_eq!(
        preview
            .iter()
            .find(|r| r.id == symbolic)
            .and_then(|r| r.blocked_reason.as_deref()),
        Some("symbolic_ref")
    );

    let target = |id: &str| LegacyRefTarget {
        id: id.into(),
        expected_sha: base.clone(),
    };
    let request = |targets| LegacyRefsCleanupReq {
        project_id: l.project.clone(),
        targets,
        confirm: None,
    };
    denied(
        manager.legacy_refs_cleanup(&l.db, request(vec![])).await,
        ErrorCode::InvalidArgument,
    );
    denied(
        manager
            .legacy_refs_cleanup(&l.db, request(vec![target(recorded), target(recorded)]))
            .await,
        ErrorCode::InvalidArgument,
    );
    let mut req = request(vec![target(recorded)]);
    let err = denied(
        manager.legacy_refs_cleanup(&l.db, req.clone()).await,
        ErrorCode::ConfirmationRequired,
    );
    let gate: ConfirmGate = serde_json::from_value(err.detail.ok_or("cleanup challenge")?)?;
    assert_eq!(gate.reason, ConfirmReason::LegacyRefCleanup);

    let mut wrong = req.clone();
    wrong.confirm = Some(ConfirmGate {
        reason: ConfirmReason::DiscardWorktree,
        ..gate.clone()
    });
    denied(
        manager.legacy_refs_cleanup(&l.db, wrong).await,
        ErrorCode::ConfirmDigestMismatch,
    );
    let mut different_selection = request(vec![target(inventory)]);
    different_selection.confirm = Some(gate.clone());
    denied(
        manager
            .legacy_refs_cleanup(&l.db, different_selection.clone())
            .await,
        ErrorCode::ConfirmDigestMismatch,
    );

    req.confirm = Some(gate);
    commit("new HEAD")?;
    let head = git(&root, &["rev-parse", "HEAD"])?;
    git(&root, &["update-ref", recorded, &head])?;
    denied(
        manager.legacy_refs_cleanup(&l.db, req.clone()).await,
        ErrorCode::DecisionStale,
    );
    assert_eq!(git(&root, &["rev-parse", recorded])?, head);
    git(&root, &["update-ref", recorded, &base])?;

    let report = manager.legacy_refs_cleanup(&l.db, req.clone()).await?;
    assert_eq!(report.deleted, [recorded]);
    assert!(report.skipped.is_empty());
    assert_eq!(git(&root, &["rev-parse", inventory])?, base);
    assert_eq!(git(&root, &["rev-parse", symbolic])?, head);
    assert_eq!(
        git(&root, &["for-each-ref", "--format=%(refname)", recorded])?,
        ""
    );
    let rows = l.db.list_project_refs(&l.project).await?;
    assert_eq!(rows[0].state, IsoRefState::GcDeleted);
    let (released_at, updated_at): (i64, i64) = l.sql.query_row(
        "SELECT released_at, updated_at FROM legacy_isolation_refs WHERE ref_name=?1",
        [recorded],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    assert!(released_at > 10);
    assert_eq!(released_at, updated_at);
    let audit = l.latest().await?.entry;
    assert_eq!(audit.action, "legacy_refs.cleanup");
    assert_eq!(audit.outcome, "succeeded");
    assert_eq!(audit.detail["deleted"], json!([recorded]));
    assert!(l
        .db
        .verify_approval_audit_chain()
        .await?
        .first_broken_seq
        .is_none());
    denied(
        manager.legacy_refs_cleanup(&l.db, req).await,
        ErrorCode::DecisionStale,
    );

    different_selection.confirm = None;
    let gate = denied(
        manager
            .legacy_refs_cleanup(&l.db, different_selection.clone())
            .await,
        ErrorCode::ConfirmationRequired,
    )
    .detail
    .ok_or("inventory challenge")?;
    different_selection.confirm = Some(serde_json::from_value(gate)?);
    l.sql.execute_batch(
        "CREATE TRIGGER fail_cleanup_result BEFORE INSERT ON approval_audit
         WHEN json_extract(NEW.detail_json, '$.phase') = 'completed'
         BEGIN SELECT RAISE(ABORT, 'simulated cleanup persistence failure'); END;",
    )?;
    let failure = denied(
        manager
            .legacy_refs_cleanup(&l.db, different_selection)
            .await,
        ErrorCode::DbError,
    )
    .detail
    .ok_or("cleanup result failure")?;
    assert_eq!(failure["phase"], "result_persistence_failed");
    assert_eq!(failure["deleted"], json!([inventory]));
    assert_eq!(
        git(&root, &["for-each-ref", "--format=%(refname)", inventory])?,
        ""
    );
    let authorized = l.latest().await?;
    assert_eq!(authorized.entry.outcome, "succeeded");
    assert_eq!(authorized.entry.detail["phase"], "authorized");
    assert_eq!(failure["authorizationSeq"], authorized.seq);
    Ok(())
}

#[tokio::test]
async fn discard_requires_confirm_and_audits() -> Result {
    let l = Lab::new().await?;
    let manager = WorktreeManager::new(&l.paths.data_dir).with_exec(fake_exec::fixtures(None));
    let mut req = ProjectWorktreeDiscardReq {
        worktree_id: l.req.run_id.clone(),
        confirm: None,
    };
    denied(
        manager.discard(&l.db, req.clone()).await,
        ErrorCode::NotFound,
    );
    l.decide(desktop_owner(), l.req.clone()).await?;
    let root = l.root.clone();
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
    let error = denied(
        manager.discard(&l.db, req.clone()).await,
        ErrorCode::ConfirmationRequired,
    );
    let gate: ConfirmGate = serde_json::from_value(error.detail.ok_or("challenge")?)?;
    assert_eq!(gate.reason, ConfirmReason::DiscardWorktree);
    req.confirm = Some(ConfirmGate {
        digest: "bad".into(),
        ..gate.clone()
    });
    denied(
        manager.discard(&l.db, req.clone()).await,
        ErrorCode::ConfirmDigestMismatch,
    );
    assert!(checkout.is_dir());
    req.confirm = Some(gate);
    l.sql.execute(
        "UPDATE project_worktrees SET created_at=2 WHERE run_id=?1",
        [&req.worktree_id],
    )?;
    denied(
        manager.discard(&l.db, req.clone()).await,
        ErrorCode::ConfirmDigestMismatch,
    );
    req.confirm = None;
    let error = denied(
        manager.discard(&l.db, req.clone()).await,
        ErrorCode::ConfirmationRequired,
    );
    req.confirm = Some(serde_json::from_value(
        error.detail.ok_or("new challenge")?,
    )?);
    l.sql.execute_batch("CREATE TRIGGER fail_discard BEFORE INSERT ON audit_logs WHEN NEW.action='project_worktree_discard'
        BEGIN SELECT RAISE(ABORT,'fault'); END;")?;
    denied(
        manager.discard(&l.db, req.clone()).await,
        ErrorCode::DbError,
    );
    assert!(checkout.is_dir());
    assert!(manager.list(&l.db, l.project.clone()).await?[0]
        .discarded_at
        .is_none());
    l.sql.execute_batch("DROP TRIGGER fail_discard")?;
    manager.discard(&l.db, req.clone()).await?;
    assert!(!checkout.exists());
    let row = l.latest().await?;
    assert_eq!(row.entry.detail["previous_value"]["baseSha"], base);
    assert_eq!(
        l.db.list_audit_logs(Some(&req.worktree_id), 1).await?[0]
            .entry
            .payload
            .as_ref()
            .ok_or("log")?["approvalAuditSeq"],
        row.seq
    );
    req.confirm = None;
    manager.discard(&l.db, req).await?;
    assert_eq!(l.latest().await?.entry.outcome, "replayed");
    Ok(())
}

#[tokio::test]
async fn audit_list_and_verify_readonly() -> Result {
    let l = Lab::new().await?;
    l.db.decide_consent(consent(true)).await?;
    let version = || {
        l.sql
            .query_row("PRAGMA data_version", [], |r| r.get::<_, i64>(0))
    };
    let before = version()?;
    let page =
        l.db.list_approval_audit(
            AuditFilter {
                channel: Some("desktop".into()),
                ..Default::default()
            },
            None,
            1,
        )
        .await?;
    assert_eq!(page.len(), 1);
    assert_eq!(
        l.db.list_approval_audit(Default::default(), Some(page[0].seq), 1)
            .await?[0]
            .seq,
        1
    );
    let report = l.db.verify_approval_audit_chain().await?;
    assert_eq!(report.checked, 2);
    assert_eq!(report.head_hash.as_ref(), Some(&page[0].entry_hash));
    assert_eq!(version()?, before);
    Ok(())
}

#[tokio::test]
async fn chain_verifies_after_suite() -> Result {
    let l = Lab::new().await?;
    l.db.decide_consent(consent(false)).await?;
    denied(
        l.db.update_policy(policy()).await,
        ErrorCode::ConfirmationRequired,
    );
    l.decide(desktop_owner(), l.req.clone()).await?;
    l.decide(desktop_owner(), l.req.clone()).await?;
    denied(
        l.decide(
            desktop_owner(),
            OrchDecideReq {
                request_id: new_id(),
                ..l.req.clone()
            },
        )
        .await,
        ErrorCode::DecisionStale,
    );
    let report = l.db.verify_approval_audit_chain().await?;
    assert_eq!(
        (report.checked, report.head_seq, report.first_broken_seq),
        (6, Some(6), None)
    );
    let rows =
        l.db.list_approval_audit(Default::default(), None, 20)
            .await?;
    assert!(rows.windows(2).all(|p| p[0].prev_hash == p[1].entry_hash));
    Ok(())
}
