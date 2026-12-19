#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

use arr_kernel::{
    approval::confirm,
    error::{AppError, ErrorCode},
    ipc::dto::{
        DecisionChoiceKind, DecisionKind, DecisionOption, DecisionState, OrchestrationState,
    },
    paths::AppPaths,
    storage::{
        repo::{
            approval_audit::{self, AuditEntry},
            artifacts::Artifact,
            card_verifications::CardVerification,
            decisions::{DecisionActor, DecisionWrite, NewDecision},
            orchestration::RunPatch,
            verify_profiles::{mark_trusted, VerifyProfileSnapshot, VerifyProfileSource},
        },
        Storage,
    },
    verification::{
        clip_verify_log, detect_verify_suggestions, next_self_heal_round, validate_argv,
        validate_verify_profile, WhenChanged,
    },
};
use arr_kernel_api::{
    companion::PathTag,
    isolation::Hydrate,
    verify::{
        VerifyCheckSpec, VerifyCheckStatus, VerifyDefaultsSpec, VerifyLevel, VerifyMode,
        VerifyProfileSpec, MAX_VERIFY_CONFIG_BYTES, MAX_VERIFY_EXCERPT_BYTES,
    },
    ActorContext, ActorKind, Channel, ConfirmReason, SessionEvidence, Tier, VerifiedCompanion,
};
use arr_types::redact::Redactor;
use rusqlite::{params, Connection, Transaction};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

type Result<T = ()> = std::result::Result<T, Box<dyn std::error::Error>>;

struct Fixture {
    db: Connection,
    paths: AppPaths,
    _dir: tempfile::TempDir,
}

impl Fixture {
    fn new() -> Result<(Self, Storage)> {
        let dir = tempfile::tempdir()?;
        let paths = Self::paths(dir.path());
        let storage = Storage::init(&paths)?;
        let db = Connection::open(&paths.db_path)?;
        db.pragma_update(None, "foreign_keys", true)?;
        Self::seed(&db)?;
        Ok((
            Self {
                _dir: dir,
                paths,
                db,
            },
            storage,
        ))
    }

    fn paths(p: &std::path::Path) -> AppPaths {
        AppPaths {
            data_dir: p.into(),
            db_path: p.join("db"),
            log_dir: p.join("logs"),
            config_dir: p.join("config"),
            aliases_path: p.join("aliases.json"),
            temp_dir: p.join("temp"),
            sandbox_work_dir: p.join("work"),
        }
    }

    fn seed(db: &Connection) -> Result {
        db.execute_batch(
            "INSERT INTO projects(id,name,root_path,created_at) VALUES
              ('p','Project','/project',1), ('q','Other','/other',1);
             INSERT INTO sessions(id,project_id,title,status,created_at,updated_at)
              VALUES ('s','p','Session','done',1,1);
             INSERT INTO turns(id,session_id,seq,user_prompt,created_at) VALUES ('t','s',1,'Test',1);
             INSERT INTO orchestration_runs(id,project_id,session_id,turn_id,state,route_mode,
                execution_mode,review_json,aliases_revision,created_at,updated_at,ended_at)
              VALUES ('run','p','s','t','completed','auto','sandbox','{}','v1',1,1,1);
             INSERT INTO task_cards(id,run_id,card_key,seq,title,goal,write_scope_json,acceptance_json,
                 stage,r3_limit,created_at,updated_at)
              VALUES ('card','run','TC-01',1,'Card','Goal','[]','[]','dispatched',1,1,1);",
        )?;
        Ok(())
    }
}

#[tokio::test]
async fn migration_0011_preserves_live_profile_references_and_separates_sources() -> Result {
    let dir = tempfile::tempdir()?;
    let paths = Fixture::paths(dir.path());
    let db = Connection::open(&paths.db_path)?;
    db.pragma_update(None, "foreign_keys", false)?;
    for migration in [
        include_str!("../migrations/0001_init.sql"),
        include_str!("../migrations/0002_m2_orchestration.sql"),
        include_str!("../migrations/0003_m4_worktrees.sql"),
        include_str!("../migrations/0004_v11_policy_cli_workflow.sql"),
        include_str!("../migrations/0005_open_transport_ids.sql"),
        include_str!("../migrations/0006_v12_cnp_devices.sql"),
        include_str!("../migrations/0007_v12_companion_harness.sql"),
        include_str!("../migrations/0008_v12_m1_harness.sql"),
        include_str!("../migrations/0009_v12_m1_remote_rename.sql"),
        include_str!("../migrations/0010_v12_m1_verify_result_metadata.sql"),
    ] {
        db.execute_batch(migration)?;
    }
    db.pragma_update(None, "user_version", 10)?;
    db.pragma_update(None, "foreign_keys", true)?;
    Fixture::seed(&db)?;
    let config = "version = 1\n";
    let hash = hex::encode(Sha256::digest(config));
    db.execute(
        "INSERT INTO verify_profiles (id,project_id,source,config_sha256,config_toml,created_at)
                  VALUES ('old-profile','p','repo_file',?1,?2,1)",
        params![hash, config],
    )?;
    db.execute_batch("UPDATE task_cards SET attempts=1 WHERE id='card';
        UPDATE orchestration_runs SET verify_profile_id='old-profile' WHERE id='run';
        INSERT INTO card_verifications (id,task_card_id,attempt,verify_round,profile_id,check_id,state,exit_code,started_at,ended_at)
        VALUES ('old-check','card',1,0,'old-profile','lint','passed',0,1,2);")?;
    let store = Storage::init(&paths)?;
    assert_eq!(
        db.pragma_query_value(None, "user_version", |r| r.get::<_, i32>(0))?,
        14
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |r| r
            .get::<_, i32>(
            0
        ))?,
        0
    );
    let snapshot = store
        .verify_profile_by_hash("p", &hash)
        .await?
        .ok_or("lost old profile")?;
    assert_eq!(snapshot.id, "old-profile");
    let rows = store.card_verifications_for_round("card", 1, 0).await?;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, "old-check");
    assert_eq!(rows[0].profile_id, snapshot.id);
    assert_eq!(rows[0].harvest_sha, None);
    let detected = store
        .insert_verify_profile_snapshot("p", VerifyProfileSource::Detected, config)
        .await?;
    assert_ne!(detected.id, snapshot.id);
    assert_eq!(detected.config_sha256, snapshot.config_sha256);
    Ok(())
}

fn desktop() -> ActorContext {
    ActorContext::desktop_for_test(Some("desk"), Some("trust-request"))
}

fn append_trust_audit(
    tx: &Transaction<'_>,
    snapshot: &VerifyProfileSnapshot,
    actor: &ActorContext,
    detail: Value,
    time: i64,
) -> std::result::Result<i64, AppError> {
    let channel = match actor.channel() {
        Channel::Desktop => "desktop",
        Channel::CompanionDirect => "companion_direct",
        Channel::CompanionRelay => "companion_relay",
        Channel::System => "system",
    };
    approval_audit::append(
        tx,
        &AuditEntry {
            action: "verify.trust".into(),
            target_id: snapshot.id.clone(),
            tier: "t2".into(),
            actor_kind: if actor.kind() == ActorKind::User {
                "user"
            } else {
                "system"
            }
            .into(),
            actor_device_id: actor.device_id().map(str::to_owned),
            channel: channel.into(),
            webauthn_used: actor.webauthn().is_some(),
            request_id: actor.request_id().map(str::to_owned),
            outcome: "succeeded".into(),
            detail,
            occurred_at: time,
        },
    )
}

fn confirmed_trust(
    tx: &Transaction<'_>,
    snapshot: &VerifyProfileSnapshot,
    actor: &ActorContext,
) -> Result<Value> {
    let request = actor.request_id().ok_or("missing request id")?;
    let run = format!("approval-run-{request}");
    let decision = format!("approval-decision-{request}");
    let context = "Run the frozen verification checks";
    let gate = confirm::issue(
        ConfirmReason::VerifyTrust,
        Tier::T2,
        &json!({
            "decisionId": decision, "rev": "0", "profileId": snapshot.id,
            "configSha256": snapshot.config_sha256, "commandDetails": context, "channel": "desktop",
        }),
    )?;
    tx.execute(
        "INSERT INTO turns(id,session_id,seq,user_prompt,created_at)
         SELECT ?1,'s',MAX(seq)+1,'Confirm',1 FROM turns WHERE session_id='s'",
        [&run],
    )?;
    tx.execute(
        "INSERT INTO orchestration_runs(id,project_id,session_id,turn_id,state,route_mode,
            execution_mode,review_json,aliases_revision,created_at,updated_at,ended_at,verify_profile_id)
         VALUES (?1,?2,'s',?1,'completed','auto','sandbox','{}','v1',1,1,1,?3)",
        params![run, snapshot.project_id, snapshot.id],
    )?;
    tx.execute(
        "INSERT INTO decisions(id,run_id,kind,state,title,context_json,options_json,choice,
            choice_json,actor,actor_channel,actor_device_id,request_id,created_at,resolved_at,rev)
         VALUES (?1,?2,'verify_untrusted','resolved','Confirm',json_quote(?3),'[]','trust_and_run',
                 ?4,'user','desktop',?5,?6,1,2,1)",
        params![
            decision,
            run,
            context,
            json!({"confirm":gate}).to_string(),
            actor.device_id(),
            request
        ],
    )?;
    Ok(
        json!({"config_sha256": snapshot.config_sha256, "runId": run, "decisionId": decision, "confirm": gate}),
    )
}

#[tokio::test]
async fn snapshots_are_byte_exact_idempotent_and_project_scoped() -> Result {
    let (f, store) = Fixture::new()?;
    let config = "version = 1\r\n";
    let p = store
        .insert_verify_profile_snapshot("p", VerifyProfileSource::RepoFile, config)
        .await?;
    assert_eq!(p.config_toml, config);
    assert_eq!(p.config_sha256, hex::encode(Sha256::digest(config)));
    assert_eq!(p.source, VerifyProfileSource::RepoFile);
    assert!(p.trusted_at.is_none());
    let repeated = store
        .insert_verify_profile_snapshot("p", VerifyProfileSource::RepoFile, config)
        .await?;
    assert_eq!(repeated, p);
    let detected = store
        .insert_verify_profile_snapshot("p", VerifyProfileSource::Detected, config)
        .await?;
    assert_ne!(detected.id, p.id);
    assert_eq!(detected.config_sha256, p.config_sha256);
    assert_eq!(detected.source, VerifyProfileSource::Detected);
    let other = store
        .insert_verify_profile_snapshot("q", VerifyProfileSource::Detected, config)
        .await?;
    assert_eq!(other.config_sha256, p.config_sha256);
    assert_ne!(other.id, p.id);
    assert!(store
        .verify_profile_by_hash("q", &p.config_sha256)
        .await?
        .is_none());
    assert_eq!(store.verify_profile_by_id(&p.id).await?, Some(p.clone()));
    assert_eq!(
        store.verify_profile_by_hash("p", &p.config_sha256).await?,
        Some(p)
    );
    assert!(store.verify_profile_by_id("missing").await?.is_none());
    let boundary = "\u{754c}".repeat(MAX_VERIFY_CONFIG_BYTES / 3) + "a";
    assert_eq!(boundary.len(), MAX_VERIFY_CONFIG_BYTES);
    store
        .insert_verify_profile_snapshot("p", VerifyProfileSource::UserSettings, &boundary)
        .await?;
    for bad in [boundary + "a", "version = 1\0".into()] {
        assert!(
            matches!(store.insert_verify_profile_snapshot("p", VerifyProfileSource::RepoFile, &bad).await,
            Err(err) if err.code == ErrorCode::ConfigInvalid)
        );
    }
    assert_eq!(
        f.db.query_row("SELECT count(*) FROM verify_profiles", [], |r| r
            .get::<_, u32>(0))?,
        4
    );
    Ok(())
}

#[tokio::test]
async fn tofu_requires_matching_desktop_user_audit_and_reconfirms_changed_bytes() -> Result {
    let (mut f, store) = Fixture::new()?;
    let p = store
        .insert_verify_profile_snapshot("p", VerifyProfileSource::RepoFile, "version = 1")
        .await?;
    let q = store
        .insert_verify_profile_snapshot("q", VerifyProfileSource::RepoFile, "version = 1")
        .await?;
    let changed = store
        .insert_verify_profile_snapshot("p", VerifyProfileSource::RepoFile, "version = 1\n")
        .await?;
    let actor = desktop();
    assert!(store.latest_trusted_verify_profile("p").await?.is_none());
    let tx = f.db.transaction()?;
    let detail = confirmed_trust(&tx, &p, &actor)?;
    let seq = append_trust_audit(&tx, &p, &actor, detail.clone(), 10)?;
    let companion = |path| {
        ActorContext::companion_for_test(VerifiedCompanion {
            device_id: "desk".into(),
            request_id: "trust-request".into(),
            sig: "attested".into(),
            session: SessionEvidence {
                session_id: [1; 16],
                path,
            },
            webauthn: None,
        })
    };
    for external in [
        companion(PathTag::Lan),
        companion(PathTag::Relay),
        ActorContext::system(),
    ] {
        assert!(matches!(mark_trusted(&tx, "p", &p.id, &external, seq),
            Err(err) if err.code == ErrorCode::GuardForbidden));
    }
    let system = ActorContext::system();
    let other_desktop = ActorContext::desktop_for_test(Some("other"), actor.request_id());
    for (project, profile, claimant) in [
        ("p", &p.id, &system),
        ("p", &p.id, &other_desktop),
        ("q", &q.id, &actor),
        ("p", &changed.id, &actor),
    ] {
        assert!(matches!(mark_trusted(&tx, project, profile, claimant, seq),
            Err(err) if err.code == ErrorCode::GuardForbidden));
    }
    let mut wrong_hash = detail.clone();
    wrong_hash["config_sha256"] = json!(changed.config_sha256);
    let wrong_digest = append_trust_audit(&tx, &p, &actor, wrong_hash, 11)?;
    let companion = companion(PathTag::Relay);
    let remote_seq = append_trust_audit(&tx, &p, &companion, detail.clone(), 12)?;
    for bad_seq in [wrong_digest, remote_seq] {
        assert!(matches!(mark_trusted(&tx, "p", &p.id, &actor, bad_seq),
            Err(err) if err.code == ErrorCode::GuardForbidden));
    }
    let trusted = mark_trusted(&tx, "p", &p.id, &actor, seq)?;
    assert_eq!(trusted.trusted_at, Some(10));
    assert_eq!(trusted.trusted_by_channel, Some(Channel::Desktop));
    assert_eq!(trusted.trusted_by_device_id.as_deref(), Some("desk"));
    assert_eq!(trusted.trusted_audit_seq, Some(seq));
    let repeated = append_trust_audit(&tx, &p, &actor, detail, 13)?;
    assert_eq!(mark_trusted(&tx, "p", &p.id, &actor, repeated)?, trusted);
    tx.commit()?;

    let store = Storage::attach(&f.paths.db_path)?;
    assert_eq!(
        store.latest_trusted_verify_profile("p").await?,
        Some(trusted)
    );
    assert!(store.latest_trusted_verify_profile("q").await?.is_none());
    assert_eq!(
        store
            .verify_profile_by_hash("p", &changed.config_sha256)
            .await?,
        Some(changed)
    );
    assert!(store
        .verify_approval_audit_chain()
        .await?
        .first_broken_seq
        .is_none());
    Ok(())
}

#[tokio::test]
async fn missing_or_mismatched_confirmation_never_grants_trust_and_can_be_reconfirmed() -> Result {
    let (mut f, store) = Fixture::new()?;
    for missing in [true, false] {
        let snapshot = store
            .insert_verify_profile_snapshot(
                "p",
                VerifyProfileSource::RepoFile,
                &format!("version = 1 # {missing}"),
            )
            .await?;
        let actor = ActorContext::desktop_for_test(Some("desk"), Some(&format!("trust-{missing}")));
        let tx = f.db.transaction()?;
        let good = confirmed_trust(&tx, &snapshot, &actor)?;
        let mut bad = good.clone();
        if missing {
            bad.as_object_mut()
                .ok_or("missing audit object")?
                .remove("confirm");
        } else {
            bad["confirm"]["digest"] = json!("0".repeat(64));
        }
        let bad_seq = append_trust_audit(&tx, &snapshot, &actor, bad, 10)?;
        assert!(
            matches!(mark_trusted(&tx, "p", &snapshot.id, &actor, bad_seq),
            Err(err) if err.code == ErrorCode::GuardForbidden)
        );
        // An existing link from older code must not act as proof, either.
        tx.execute(
            "UPDATE verify_profiles SET trusted_at=10,trusted_audit_seq=?2 WHERE id=?1",
            params![snapshot.id, bad_seq],
        )?;
        tx.commit()?;
        assert_eq!(
            store.verify_profile_by_id(&snapshot.id).await?,
            Some(snapshot.clone())
        );
        assert_eq!(
            store
                .verify_profile_by_hash("p", &snapshot.config_sha256)
                .await?,
            Some(snapshot.clone())
        );
        assert!(store.latest_trusted_verify_profile("p").await?.is_none());

        let tx = f.db.transaction()?;
        let seq = append_trust_audit(&tx, &snapshot, &actor, good.clone(), 11)?;
        assert_eq!(
            mark_trusted(&tx, "p", &snapshot.id, &actor, seq)?.trusted_audit_seq,
            Some(seq)
        );
        tx.commit()?;
        assert_eq!(
            store
                .latest_trusted_verify_profile("p")
                .await?
                .and_then(|p| p.trusted_audit_seq),
            Some(seq)
        );

        // Even matching copies of the gate cannot authorize a changed decision payload.
        f.db.execute("UPDATE decisions SET context_json=json_quote('different commands') WHERE request_id=?1",
            [actor.request_id()])?;
        assert!(store.latest_trusted_verify_profile("p").await?.is_none());
    }
    assert_eq!(
        store.verify_approval_audit_chain().await?.first_broken_seq,
        None
    );
    Ok(())
}

#[tokio::test]
async fn profile_diff_compares_commands_and_policy_against_latest_trusted_snapshot() -> Result {
    let (mut f, store) = Fixture::new()?;
    let snapshot =
        |config| store.insert_verify_profile_snapshot("p", VerifyProfileSource::RepoFile, config);
    let older = snapshot("version = 1 # older").await?;
    let base = snapshot("version = 1 # base").await?;
    let ignored = snapshot("version = 1 # not trusted").await?;
    let next = snapshot("version = 1 # next").await?;

    let mut baseline = profile(&["fmt", "unit", "removed"]);
    baseline.checks[1].run = argv(&["cargo", "test"]);
    let mut candidate = profile(&["unit", "fmt", "added"]);
    candidate.checks[0].run = argv(&["cargo", "test", "--locked"]);
    candidate.defaults.self_heal_max = 5;
    candidate.worktree.hydrate = Hydrate::Reflink;
    // TOML parsing is supplied by the provider in Phase 2. Model its typed results here.
    let parse = |text: &str| match text {
        "version = 1 # base" => Ok(baseline.clone()),
        "version = 1 # next" => Ok(candidate.clone()),
        _ => Err(AppError::new(
            ErrorCode::ConfigInvalid,
            "Unexpected snapshot",
        )),
    };
    let first = store
        .verify_profile_diff_summary("p", &next.config_sha256, parse)
        .await?;
    assert_eq!(first.previous_sha256, None);
    assert_eq!(first.added, candidate.checks);
    let actor = desktop();
    let tx = f.db.transaction()?;
    for snapshot in [&older, &base] {
        let actor = ActorContext::desktop_for_test(actor.device_id(), Some(&snapshot.id));
        let detail = confirmed_trust(&tx, snapshot, &actor)?;
        let seq = append_trust_audit(&tx, snapshot, &actor, detail, 10)?;
        mark_trusted(&tx, "p", &snapshot.id, &actor, seq)?;
    }
    tx.commit()?;
    let diff = store
        .verify_profile_diff_summary("p", &next.config_sha256, parse)
        .await?;
    assert_eq!(diff.previous_sha256, Some(base.config_sha256));
    assert_eq!(diff.added, [candidate.checks[2].clone()]);
    assert_eq!(diff.removed, [baseline.checks[2].clone()]);
    assert_eq!(diff.changed.len(), 1);
    assert_eq!(diff.changed[0].before, baseline.checks[1]);
    assert_eq!(diff.changed[0].after, candidate.checks[0]);
    assert!(diff.order_changed && diff.defaults_changed && diff.worktree_changed);
    assert!(store
        .verify_profile_diff_summary("p", &ignored.config_sha256, parse)
        .await
        .is_err());
    Ok(())
}

#[tokio::test]
async fn card_verification_rows_round_trip_and_are_scoped_by_attempt_round_and_profile() -> Result {
    let (mut f, store) = Fixture::new()?;
    let p = store
        .insert_verify_profile_snapshot("p", VerifyProfileSource::RepoFile, "version = 1")
        .await?;
    let q = store
        .insert_verify_profile_snapshot("q", VerifyProfileSource::RepoFile, "version = 1")
        .await?;
    let other_profile = store
        .insert_verify_profile_snapshot("p", VerifyProfileSource::RepoFile, "version = 1\n")
        .await?;
    f.db.execute("UPDATE task_cards SET attempts=1, exec_state='running', verify_state='running' WHERE id='card'", [])?;
    f.db.execute(
        "UPDATE orchestration_runs SET verify_profile_id=?1 WHERE id='run'",
        [&p.id],
    )?;
    let make_artifact = |project: &str| Artifact {
        project_id: project.into(),
        session_id: None,
        span_id: None,
        rel_path: "check.log".into(),
        kind: "log".into(),
        sha256: "f".repeat(64),
        bytes: 40_000,
        observed_at: 12,
    };
    let artifact = store.record_artifact(make_artifact("p")).await?;
    let other_artifact = store.record_artifact(make_artifact("q")).await?;
    let result = CardVerification {
        id: String::new(),
        task_card_id: "card".into(),
        attempt: 1,
        round: 0,
        profile_id: p.id.clone(),
        harvest_sha: None,
        check_id: "unit".into(),
        level: Some(VerifyLevel::Unit),
        status: VerifyCheckStatus::Failed,
        exit_code: Some(1),
        duration_ms: Some(321),
        log_sha256: Some(artifact.artifact.sha256.clone()),
        log_bytes: Some(artifact.artifact.bytes),
        excerpt: Some("\u{00e9}".repeat(MAX_VERIFY_EXCERPT_BYTES / 2)),
        full_artifact_id: Some(artifact.id.clone()),
        started_at: 11,
        ended_at: Some(12),
    };
    assert!(store
        .insert_card_verification(result.clone())
        .await
        .is_err());
    let actor = desktop();
    let tx = f.db.transaction()?;
    let detail = confirmed_trust(&tx, &p, &actor)?;
    let seq = append_trust_audit(&tx, &p, &actor, detail, 10)?;
    mark_trusted(&tx, "p", &p.id, &actor, seq)?;
    tx.commit()?;
    let a = store.insert_card_verification(result.clone()).await?;
    let b = store
        .insert_card_verification(CardVerification {
            check_id: "fmt".into(),
            level: Some(VerifyLevel::Fmt),
            status: VerifyCheckStatus::Skipped,
            started_at: 1,
            exit_code: None,
            duration_ms: None,
            log_sha256: None,
            log_bytes: None,
            full_artifact_id: None,
            excerpt: None,
            ..result.clone()
        })
        .await?;
    assert!(store
        .insert_card_verification(CardVerification {
            round: 1,
            status: VerifyCheckStatus::Passed,
            exit_code: Some(0),
            ..result.clone()
        })
        .await
        .is_err());
    assert!(store
        .insert_card_verification(CardVerification {
            attempt: 2,
            ..result.clone()
        })
        .await
        .is_err());
    assert_eq!(
        store.card_verifications_for_round("card", 1, 0).await?,
        [b, a]
    );
    assert!(store
        .card_verifications_for_round("card", 1, 1)
        .await?
        .is_empty());
    assert!(store
        .card_verifications_for_round("card", 2, 0)
        .await?
        .is_empty());
    assert!(store
        .card_verifications_for_round("card", 1, 2)
        .await?
        .is_empty());
    assert!(store
        .insert_card_verification(result.clone())
        .await
        .is_err());
    for invalid in [
        CardVerification {
            check_id: "false-pass".into(),
            status: VerifyCheckStatus::Passed,
            ..result.clone()
        },
        CardVerification {
            check_id: "false-fail".into(),
            exit_code: Some(0),
            ..result.clone()
        },
        CardVerification {
            profile_id: q.id,
            ..result.clone()
        },
        CardVerification {
            profile_id: other_profile.id,
            ..result.clone()
        },
        CardVerification {
            full_artifact_id: Some(other_artifact.id),
            ..result.clone()
        },
        CardVerification {
            excerpt: Some("\u{00e9}".repeat(MAX_VERIFY_EXCERPT_BYTES / 2 + 1)),
            ..result.clone()
        },
        CardVerification {
            attempt: 0,
            ..result.clone()
        },
        CardVerification {
            level: None,
            ..result.clone()
        },
    ] {
        assert!(store.insert_card_verification(invalid).await.is_err());
    }
    f.db.execute("DELETE FROM artifacts WHERE id=?1", params![artifact.id])?;
    let after_delete = store.card_verifications_for_round("card", 1, 0).await?;
    assert_eq!(after_delete[1].full_artifact_id, None);
    assert_eq!(after_delete[1].log_sha256, result.log_sha256);
    f.db.execute(
        "UPDATE card_verifications SET excerpt=?1 WHERE id=?2",
        params!["界".repeat(6000), after_delete[1].id],
    )?;
    assert!(store
        .card_verifications_for_round("card", 1, 0)
        .await
        .is_err());
    f.db.execute(
        "UPDATE orchestration_runs SET verify_profile_id=NULL WHERE id='run'",
        [],
    )?;
    assert!(store
        .card_verifications_for_round("card", 1, 0)
        .await?
        .is_empty());
    assert!(store
        .insert_card_verification(CardVerification {
            check_id: "unbound".into(),
            ..result
        })
        .await
        .is_err());
    Ok(())
}

#[tokio::test]
async fn pending_decisions_activate_in_enqueue_order() -> Result {
    let (fixture, store) = Fixture::new()?;
    fixture.db.execute(
        "UPDATE orchestration_runs SET review_json=?1 WHERE id='run'",
        [serde_json::to_string(
            &arr_kernel::ipc::dto::ReviewConfig::default(),
        )?],
    )?;
    let initial = store.get_run_view("run").await?;
    let make = |id: &str| {
        DecisionWrite::Insert(NewDecision {
            id: id.into(),
            kind: DecisionKind::VerifyFailed,
            task_card_id: Some("card".into()),
            step_id: None,
            anchor_span_id: None,
            title: id.into(),
            context: "test".into(),
            options: vec![DecisionOption {
                choice: DecisionChoiceKind::AuthorizeExtraHeal,
                label: "Heal".into(),
                recommended: false,
                requires_confirm: false,
                disabled_reason: None,
            }],
        })
    };
    store
        .apply_transition(
            "run",
            initial.rev,
            RunPatch {
                state: Some(OrchestrationState::AwaitingDecision),
                resume_state: Some(Some(OrchestrationState::Execution)),
                ..RunPatch::default()
            },
            vec![],
            vec![],
            vec![make("third-id"), make("second-id"), make("first-id")],
            vec![],
        )
        .await?;
    for (id, queued) in [("third-id", 2), ("second-id", 1), ("first-id", 0)] {
        let view = store.get_run_view("run").await?;
        assert_eq!(view.queued_decision_count, queued);
        assert_eq!(serde_json::to_value(&view)?["queuedDecisionCount"], queued);
        let pending: Vec<_> = view
            .decisions
            .iter()
            .filter(|d| d.state == DecisionState::Pending)
            .collect();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].id, id);
        store
            .resolve_decision(
                id,
                pending[0].rev,
                DecisionChoiceKind::AuthorizeExtraHeal,
                None,
                None,
                DecisionActor::User,
            )
            .await?;
    }
    let view = store.get_run_view("run").await?;
    assert_eq!(view.queued_decision_count, 0);
    assert!(view
        .decisions
        .iter()
        .all(|d| d.state == DecisionState::Resolved));
    Ok(())
}

fn argv(items: &[&str]) -> Vec<String> {
    items.iter().map(|item| (*item).into()).collect()
}

fn profile(ids: &[&str]) -> VerifyProfileSpec {
    VerifyProfileSpec {
        version: 1,
        defaults: VerifyDefaultsSpec::default(),
        checks: ids
            .iter()
            .map(|id| VerifyCheckSpec {
                id: (*id).into(),
                level: VerifyLevel::Unit,
                run: argv(&["cargo", "test"]),
                timeout_secs: None,
                when_changed: Vec::new(),
            })
            .collect(),
        worktree: Default::default(),
    }
}

#[test]
fn strict_serde_shape_is_ready_for_toml_deserialization() -> Result {
    let spec =
        json!({"version":1, "check":[{"id":"unit", "level":"unit", "run":["cargo", "test"]}]});
    let parsed: VerifyProfileSpec = serde_json::from_value(spec.clone())?;
    assert_eq!(parsed, profile(&["unit"]));
    validate_verify_profile(&parsed)?;
    for (pointer, value) in [
        ("/version", json!("1")),
        ("/extra", json!(1)),
        ("/defaults", json!({"extra":1})),
        ("/defaults", json!({"self_heal_max":-1})),
        ("/defaults", json!({"self_heal_max":u64::from(u32::MAX)+1})),
        ("/defaults", json!({"mode":"experimental"})),
        ("/worktree", json!({"hydrate":"copy"})),
        ("/worktree", json!({"extra":true})),
        ("/check/0/run", json!("cargo test")),
        ("/check/0/timeout_secs", json!(-1)),
        ("/check/0/extra", json!("not allowed")),
    ] {
        let mut invalid = spec.clone();
        let (parent, leaf) = pointer.rsplit_once('/').ok_or("invalid test pointer")?;
        invalid.pointer_mut(parent).ok_or("missing test object")?[leaf] = value;
        assert!(
            serde_json::from_value::<VerifyProfileSpec>(invalid).is_err(),
            "{pointer}"
        );
    }
    Ok(())
}

#[test]
fn semantic_validation_and_heal_round_limits() -> Result {
    let mut p = profile(&["fmt", "fmt"]);
    assert!(validate_verify_profile(&p).is_err());
    p.checks.pop();
    p.version = 2;
    assert!(validate_verify_profile(&p).is_err());
    p.version = 1;
    p.defaults.timeout_secs = 0;
    assert!(validate_verify_profile(&p).is_err());
    p.defaults.timeout_secs = 900;
    p.checks[0].timeout_secs = Some(0);
    assert!(validate_verify_profile(&p).is_err());
    p.checks[0].timeout_secs = Some(120);
    p.defaults.env_passthrough = argv(&["CARGO_HOME", "cargo_home"]);
    assert!(validate_verify_profile(&p).is_err());
    p.defaults.env_passthrough = argv(&["A=B"]);
    assert!(validate_verify_profile(&p).is_err());
    p.defaults.env_passthrough = argv(&["CARGO_HOME", "RUSTUP_HOME"]);
    validate_verify_profile(&p)?;
    assert_eq!(next_self_heal_round(&p.defaults, 2), Some(3));
    assert_eq!(next_self_heal_round(&p.defaults, 3), None);
    p.defaults.self_heal_max = 0;
    assert_eq!(next_self_heal_round(&p.defaults, 90), Some(91));
    assert_eq!(next_self_heal_round(&p.defaults, u32::MAX), None);
    p.checks.clear();
    assert!(validate_verify_profile(&p).is_err());
    p.defaults.mode = VerifyMode::Skip;
    validate_verify_profile(&p)?;
    Ok(())
}

#[test]
fn argv_and_when_changed_are_shell_free_and_root_relative() -> Result {
    let abs = if cfg!(windows) {
        argv(&["C:\\Program Files\\tool.exe", "name with spaces"])
    } else {
        argv(&["/usr/local/bin/tool", "name with spaces"])
    };
    for good in [
        &argv(&["cargo"])[..],
        &argv(&["cargo", "fmt", "--all", "--", "--check"]),
        &argv(&["./gradlew", "test"]),
        &abs[..],
    ] {
        validate_argv(good)?;
    }
    for bad in [
        &[][..],
        &[""],
        &["cargo test"],
        &["cargo", ""],
        &["cargo", "test\n"],
        &["cargo", "test\0"],
        &["cargo", "test && echo bad"],
        &["cargo", "$(test)"],
        &["cargo", "%PATH%"],
        &["cargo", "test;"],
        &["cargo", ">log"],
        &["cargo", "`test`"],
        &["cmd.EXE", "/C", "dir"],
        &["/bin/bash", "-c", "test"],
        &["env", "bash"],
        &["pwsh.exe", "-File", "test.ps1"],
        &["./test.bat"],
        &["../tool"],
        &["C:tool.exe"],
        &["C:\\tools\\..\\tool.exe"],
    ] {
        assert!(validate_argv(&argv(bad)).is_err(), "{bad:?}");
    }
    let m = WhenChanged::compile(&argv(&[
        "crates/**",
        "Cargo.lock",
        "tests/**/case?.rs",
        "src/[ab].rs",
    ]))?;
    for path in [
        "crates/a/src/lib.rs",
        "Cargo.lock",
        "tests/case1.rs",
        "tests/unit/case2.rs",
        "src/a.rs",
    ] {
        assert!(m.matches(&argv(&[path]))?, "{path}");
    }
    for path in [
        "nested/Cargo.lock",
        "nested/crates/foo.rs",
        "cargo.lock",
        "src/a/b.rs",
        "src/c.rs",
    ] {
        assert!(!m.matches(&argv(&[path]))?, "{path}");
    }
    assert!(!m.matches(&[])?);
    assert!(WhenChanged::compile(&[])?.matches(&[])?);
    assert!(m.matches(&argv(&["Cargo.lock", "../escape"])).is_err());
    for bad in [
        "",
        "**/../src",
        "../src",
        "src/",
        "/abs",
        "C:/abs",
        "src\\main.rs",
        "!src/**",
        "src//main.rs",
        "src/[ab",
    ] {
        assert!(WhenChanged::compile(&argv(&[bad])).is_err(), "{bad}");
    }
    Ok(())
}

#[test]
fn manifest_suggestions_only_read_the_project() -> Result {
    let root = tempfile::tempdir()?;
    assert!(detect_verify_suggestions(root.path()).is_empty());
    let cargo = root.path().join("Cargo.toml");
    let package = root.path().join("package.json");
    std::fs::write(&cargo, "[package]\nname = 'sample'\n")?;
    std::fs::write(&package, r#"{"scripts":{"build":"vite build"}}"#)?;
    assert_eq!(detect_verify_suggestions(root.path()).len(), 1);
    let json = r#"{"scripts":{"test":"vitest run"}}"#;
    std::fs::write(&package, json)?;
    let hints = detect_verify_suggestions(root.path());
    assert_eq!(hints[0].run, argv(&["cargo", "test"]));
    assert_eq!(
        hints[1].run,
        argv(&[if cfg!(windows) { "npm.exe" } else { "npm" }, "test"])
    );
    assert_eq!(std::fs::read_to_string(package)?, json);
    assert!(!root.path().join(".kordox").exists());
    Ok(())
}

#[test]
fn log_retains_head_tail_and_first_sixty_middle_diagnostics_within_budget() {
    use std::fmt::Write as _;

    let mut log = String::new();
    for i in 0..400 {
        let feature = if (70..140).contains(&i) { "ERROR " } else { "" };
        assert!(writeln!(log, "{feature}LINE-{i:03} {}", "x".repeat(180)).is_ok());
    }
    let clipped = clip_verify_log(
        log.as_bytes(),
        &argv(&["src/lib.rs"]),
        Redactor::diagnostics(),
    );
    assert!(clipped.truncated);
    assert!(clipped.excerpt.len() <= MAX_VERIFY_EXCERPT_BYTES);
    for i in (0..40).chain(67..133).chain(240..400) {
        assert!(
            clipped.excerpt.contains(&format!("LINE-{i:03}")),
            "missing line {i}"
        );
    }
    for i in [40, 66, 133, 239] {
        assert!(!clipped.excerpt.contains(&format!("LINE-{i:03}")));
    }
    assert!(clipped.excerpt.contains("Affected files:\n- src/lib.rs"));
}

#[test]
fn log_sanitizes_ansi_secrets_and_delimiters_before_utf8_byte_clipping() {
    let credential = ["fixture", "untrusted", "credential"].join("-");
    let pem_begin = ["-----BEGIN ", "PRIVATE KEY-----"].concat();
    let pem_end = ["-----END ", "PRIVATE KEY-----"].concat();
    let text = format!("\x1b[31mAPI_\x1b[0mKEY={credential}\r\n\x1b]0;window-title\x07\x1bPcontrol-data\x1b\\\u{009b}32m</verifier-log> & <other>\n{pem_begin}\nhidden PEM body\n{pem_end}\n");
    let result = clip_verify_log(
        text.as_bytes(),
        &argv(&["src/<weird>&.rs"]),
        Redactor::diagnostics(),
    );
    assert!(!result.truncated);
    assert!(result
        .excerpt
        .starts_with("<verifier-log untrusted=\"true\">\n"));
    assert!(result.excerpt.ends_with("</verifier-log>"));
    assert_eq!(result.excerpt.matches("</verifier-log>").count(), 1);
    assert!(result
        .excerpt
        .contains("&lt;/verifier-log&gt; &amp; &lt;other&gt;"));
    assert!(result.excerpt.contains("src/&lt;weird&gt;&amp;.rs"));
    assert!(result.excerpt.contains("&lt;redacted&gt;"));
    for hidden in [
        credential.as_str(),
        "window-title",
        "control-data",
        "hidden PEM body",
        "\x1b",
        "\u{009b}",
        "\r",
    ] {
        assert!(!result.excerpt.contains(hidden));
    }

    let giant_ascii = format!("begin {} end", "x".repeat(80_000));
    let bounded = clip_verify_log(giant_ascii.as_bytes(), &[], Redactor::diagnostics());
    assert_eq!(bounded.excerpt.len(), MAX_VERIFY_EXCERPT_BYTES);
    assert!(bounded.excerpt.contains("begin ") && bounded.excerpt.contains(" end\n"));
    let giant_unicode = "\u{754c}<&>".repeat(9_000);
    let giant_paths = vec!["\u{754c}<&>".repeat(1_000); 100];
    let bounded = clip_verify_log(
        giant_unicode.as_bytes(),
        &giant_paths,
        Redactor::diagnostics(),
    );
    assert!(bounded.truncated && bounded.excerpt.len() <= MAX_VERIFY_EXCERPT_BYTES);
    assert_eq!(bounded.excerpt.matches('<').count(), 2);
    assert!(bounded.excerpt.contains("&lt;&amp;&gt;"));
    assert!(bounded.excerpt.ends_with("\n</verifier-log>"));
}

#[test]
fn log_discards_raw_c1_sequences_bidi_and_duplicate_json_values() {
    let redact = Redactor::diagnostics();
    let bytes = b"\x9b31mhello\x9dhidden title\x9c\x9fhidden payload\x9c good";
    let raw = clip_verify_log(bytes, &argv(&["src/a\u{202e}b\u{2028}c"]), redact);
    assert!(raw.excerpt.contains("hello good"));
    assert!(raw.excerpt.contains("src/abc"));
    assert!(!raw.excerpt.contains("hidden"));
    assert!(!raw.excerpt.contains('\u{fffd}'));
    let credential = ["obsolete", "credential", "123"].join("-");
    let json = format!(r#"{{"event":"{credential}","event":"ok","message":"a\u202eb\u2029c"}}"#);
    let output = clip_verify_log(json.as_bytes(), &[], redact);
    assert!(!output.excerpt.contains(&credential));
    assert!(output.excerpt.contains(r#""message":"abc""#));
}
