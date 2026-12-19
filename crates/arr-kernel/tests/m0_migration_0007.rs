use arr_kernel::{
    ipc::dto::{DecisionChoiceKind, DecisionKind, Slot},
    paths::AppPaths,
    storage::{
        repo::{
            approval_audit::{self, AuditEntry, AuditFilter},
            decisions::{DecisionActor, DecisionResolution},
        },
        Storage,
    },
};
use rusqlite::{ffi, params, types::FromSql, Connection};
use serde_json::json;
use sha2::{Digest, Sha256};
use tempfile::TempDir;

type Result<T = ()> = std::result::Result<T, Box<dyn std::error::Error>>;
const V7: &str = include_str!("../migrations/0007_v12_companion_harness.sql");
const SEED: &str = include_str!("fixtures/legacy/v0006_seed.sql");

struct Fixture {
    db: Connection,
    paths: AppPaths,
    _dir: TempDir,
}

impl Fixture {
    fn v6() -> Result<Self> {
        let dir = tempfile::tempdir()?;
        let p = dir.path();
        let paths = AppPaths {
            db_path: p.join("db"),
            data_dir: p.into(),
            log_dir: p.join("log"),
            config_dir: p.join("config"),
            aliases_path: p.join("aliases.json"),
            temp_dir: p.join("temp"),
            sandbox_work_dir: p.join("work"),
        };
        let db = Connection::open(&paths.db_path)?;
        db.pragma_update(None, "foreign_keys", false)?;
        for ddl in [
            include_str!("../migrations/0001_init.sql"),
            include_str!("../migrations/0002_m2_orchestration.sql"),
            include_str!("../migrations/0003_m4_worktrees.sql"),
            include_str!("../migrations/0004_v11_policy_cli_workflow.sql"),
            include_str!("../migrations/0005_open_transport_ids.sql"),
            include_str!("../migrations/0006_v12_cnp_devices.sql"),
        ] {
            db.execute_batch(ddl)?;
        }
        db.pragma_update(None, "foreign_keys", true)?;
        db.execute_batch(SEED)?;
        db.pragma_update(None, "user_version", 6)?;
        Ok(Self {
            db,
            paths,
            _dir: dir,
        })
    }

    fn migrated() -> Result<(Self, Storage)> {
        let f = Self::v6()?;
        let store = Storage::init(&f.paths)?;
        Ok((f, store))
    }

    fn v7() -> Result<Self> {
        let f = Self::v6()?;
        f.db.pragma_update(None, "foreign_keys", false)?;
        f.db.execute_batch(V7)?;
        f.db.pragma_update(None, "foreign_keys", true)?;
        f.db.pragma_update(None, "user_version", 7)?;
        Ok(f)
    }

    fn scalar<T: FromSql>(&self, sql: &str) -> rusqlite::Result<T> {
        self.db.query_row(sql, [], |r| r.get(0))
    }
}

fn constraint(result: rusqlite::Result<usize>, expected: i32) {
    assert!(
        matches!(&result, Err(e) if e.sqlite_error().is_some_and(|err| err.extended_code == expected)),
        "expected SQLite constraint {expected}, got {result:?}"
    );
}

#[test]
fn migration_0007_on_v0006_fixture() -> Result {
    let f = Fixture::v6()?;
    assert_eq!(f.scalar::<u32>("PRAGMA user_version")?, 6);
    assert!(Storage::attach(&f.paths.db_path).is_err());
    let _host = Storage::init(&f.paths)?;
    f.db.execute(
        "INSERT INTO companion_devices(id,display_name,pubkey,fingerprint,created_at)
        VALUES ('phone','Phone','key','fp',1)",
        [],
    )?;
    assert_eq!(
        f.scalar::<u32>("SELECT max_task_budget_tokens FROM companion_devices")?,
        200_000
    );
    let v7 = Fixture::v7()?;
    let insert = "INSERT INTO run_events(run_id,seq,kind,payload_json,idempotency_key,created_at)
        VALUES ('run',?1,'example','{}','key',1)";
    // The v13 append-only trigger checks the key before the unique index does.
    for (fixture, expected) in [
        (&v7, ffi::SQLITE_CONSTRAINT_UNIQUE),
        (&f, ffi::SQLITE_CONSTRAINT_TRIGGER),
    ] {
        fixture.db.execute(insert, [1])?;
        constraint(fixture.db.execute(insert, [2]), expected);
    }
    assert_eq!(
        f.scalar::<u32>(
            "SELECT count(*) FROM pragma_index_list('run_events')
             WHERE name='ux_run_events_idempotency' AND [unique]=1"
        )?,
        1
    );
    assert_eq!(
        f.scalar::<u32>("SELECT count(*) FROM audit_logs WHERE action='policy_initialized'")?,
        1
    );
    Ok(())
}

#[test]
fn host_upgrades_v6_to_current_schema() -> Result {
    let (f, _s) = Fixture::migrated()?;
    assert_eq!(f.scalar::<u32>("PRAGMA user_version")?, 14);
    Ok(())
}

#[tokio::test]
async fn host_upgrades_v8_remote_names_without_losing_history() -> Result {
    let f = Fixture::v7()?;
    f.db.pragma_update(None, "foreign_keys", false)?;
    f.db.execute_batch(include_str!("../migrations/0008_v12_m1_harness.sql"))?;
    f.db.pragma_update(None, "foreign_keys", true)?;
    f.db.pragma_update(None, "user_version", 8)?;
    f.db.execute_batch(include_str!("fixtures/legacy/v0008_remote_seed.sql"))?;

    // Seed an actual v8 signed-chain entry using the historical code from the fixture.
    let detail: String =
        f.scalar("SELECT json_object('code', error_code) FROM cli_probes WHERE id='probe'")?;
    let canonical = format!(
        r#"{{"action":"remote.failure","actor_device_id":null,"actor_kind":"system","channel":"system","detail":{detail},"occurred_at":4,"outcome":"rejected","request_id":null,"target_id":"p","tier":"t0","webauthn_used":false}}"#
    );
    let prev = "0".repeat(64);
    let hash = hex::encode(Sha256::digest(format!(
        "kordox.approval_audit.v1\x1f{prev}\x1f{canonical}"
    )));
    f.db.execute(
        "INSERT INTO approval_audit(action,target_id,tier,actor_kind,channel,outcome,
            detail_json,occurred_at,prev_hash,entry_hash)
         VALUES('remote.failure','p','t0','system','system','rejected',?1,4,?2,?3)",
        params![detail, prev, hash],
    )?;

    for _ in 0..2 {
        let store = Storage::init(&f.paths)?;
        assert_eq!(f.scalar::<u32>("PRAGMA user_version")?, 14);
        assert_eq!(
            f.scalar::<u32>("SELECT count(*) FROM pragma_foreign_key_check")?,
            0
        );
        let project = store
            .get_project("p")
            .await?
            .ok_or("missing project")?
            .project;
        assert_eq!(project.remote_project_id.as_deref(), Some("remote-project"));
        let rows = store.list_project_refs("p").await?;
        assert_eq!(rows[0].remote_job_id.as_deref(), Some("job-1"));
        let span = store.get_span("span").await?.ok_or("missing span")?.view;
        assert_eq!(span.remote_job_id.as_deref(), Some("job-1"));
        assert_eq!(span.error_code.as_deref(), Some("REMOTE_RESULT_UNKNOWN"));
        assert_eq!(
            f.scalar::<i64>("SELECT external_approval_only FROM execution_spans WHERE id='span'")?,
            0
        );
        assert_eq!(
            f.scalar::<String>("SELECT error_code FROM execution_spans WHERE id='confirm-span'")?,
            "CONFIRMATION_REQUIRED"
        );
        assert_eq!(
            f.scalar::<i64>(
                "SELECT external_approval_only FROM execution_spans WHERE id='confirm-span'"
            )?,
            1
        );
        assert_eq!(
            f.scalar::<String>("SELECT error_code FROM orchestration_runs WHERE id='run'")?,
            "CONFIRMATION_REQUIRED"
        );
        assert_eq!(
            f.scalar::<i64>(
                "SELECT external_approval_only FROM orchestration_runs WHERE id='run'"
            )?,
            1
        );
        assert_eq!(
            f.scalar::<String>("SELECT context_json FROM decisions WHERE id='manual'")?,
            r#""REMOTE_UNAVAILABLE""#
        );
        assert_eq!(
            f.scalar::<String>("SELECT json_extract(choice_json,'$.failure.code') FROM decisions WHERE id='manual'")?,
            "REMOTE_AUTH_FAILED"
        );
        let logs = store.list_audit_logs(None, 50).await?;
        let log = logs
            .iter()
            .find(|log| log.id == "historical")
            .ok_or("audit log")?;
        assert_eq!(
            log.entry.payload,
            Some(json!({
                "errors": ["CONFIRMATION_REQUIRED", "REMOTE_RESULT_UNKNOWN"], "code": "REMOTE_AUTH_FAILED",
            }))
        );
        let chain = store.verify_approval_audit_chain().await?;
        assert_eq!(chain.first_broken_seq, None);
        assert_eq!(chain.head_hash.as_deref(), Some(hash.as_str()));
        let audits = store
            .list_approval_audit(AuditFilter::default(), None, 5)
            .await?;
        assert_eq!(audits[0].entry.detail.to_string(), detail);
        assert_eq!(
            audits[0].normalized_detail,
            Some(json!({"code": "REMOTE_AUTH_FAILED"}))
        );
    }
    let backup = Connection::open(
        f.paths
            .db_path
            .with_file_name("arrangement.db.pre-0009.bak"),
    )?;
    assert_eq!(
        backup.pragma_query_value(None, "user_version", |r| r.get::<_, u32>(0))?,
        8
    );
    let before_message: String = backup.query_row(
        "SELECT json_extract(choice_json,'$.message') FROM decisions WHERE id='manual'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(
        f.scalar::<String>(
            "SELECT json_extract(choice_json,'$.message') FROM decisions WHERE id='manual'"
        )?,
        before_message
    );
    Ok(())
}

#[test]
fn migration_0008_verification_capabilities_and_context_constraints() -> Result {
    let (f, _store) = Fixture::migrated()?;
    f.db.execute_batch(
        "INSERT INTO verify_profiles(id,project_id,source,config_sha256,config_toml,created_at)
         VALUES('profile','p','detected',lower(hex(zeroblob(32))),'',1);
         INSERT INTO card_verifications(id,task_card_id,attempt,verify_round,profile_id,check_id,state,started_at)
         VALUES('verification','card',1,0,'profile','check','passed',1);
         INSERT INTO exe_caps(executable_id,device_id,caps_json,probe_version)
         VALUES('codex','local','{}',1);
         INSERT INTO context_bundles(id,run_id,manifest_json,total_bytes,chunk_count,created_at,expires_at)
         VALUES(lower(hex(zeroblob(32))),'run','{}',0,0,1,2);
         INSERT INTO bundle_transfers(bundle_id,device_id,state,updated_at)
         VALUES(lower(hex(zeroblob(32))),'node','sending',1);",
    )?;
    assert_eq!(
        f.scalar::<String>("SELECT state FROM card_verifications")?,
        "passed"
    );
    assert_eq!(f.scalar::<String>("SELECT caps_json FROM exe_caps")?, "{}");
    assert_eq!(
        f.scalar::<i64>("SELECT total_bytes FROM context_bundles")?,
        0
    );
    assert_eq!(
        f.scalar::<String>("SELECT acked_json FROM bundle_transfers")?,
        "[]"
    );
    for (sql, expected) in [
        ("UPDATE card_verifications SET attempt=0", ffi::SQLITE_CONSTRAINT_CHECK),
        ("UPDATE card_verifications SET profile_id='missing'", ffi::SQLITE_CONSTRAINT_FOREIGNKEY),
        ("INSERT INTO card_verifications(id,task_card_id,attempt,verify_round,profile_id,check_id,state,started_at)
          SELECT 'second',task_card_id,attempt,verify_round,profile_id,check_id,state,started_at FROM card_verifications",
            ffi::SQLITE_CONSTRAINT_UNIQUE),
        ("UPDATE exe_caps SET caps_json='not JSON'", ffi::SQLITE_CONSTRAINT_CHECK),
        ("INSERT INTO exe_caps SELECT * FROM exe_caps", ffi::SQLITE_CONSTRAINT_PRIMARYKEY),
        ("UPDATE context_bundles SET total_bytes=-1", ffi::SQLITE_CONSTRAINT_CHECK),
        ("INSERT INTO context_bundles SELECT 'short', run_id, manifest_json, total_bytes, chunk_count,
          created_at, expires_at FROM context_bundles", ffi::SQLITE_CONSTRAINT_CHECK),
        ("UPDATE bundle_transfers SET bundle_id=lower(hex(randomblob(32)))", ffi::SQLITE_CONSTRAINT_FOREIGNKEY),
        ("UPDATE bundle_transfers SET state='unknown'", ffi::SQLITE_CONSTRAINT_CHECK),
    ] {
        constraint(f.db.execute(sql, []), expected);
    }
    Ok(())
}

#[tokio::test]
async fn migration_0008_preserves_live_v7_fixture_and_rebuilds_decision_constraints() -> Result {
    let f = Fixture::v7()?;
    f.db.pragma_update(None, "journal_mode", "wal")?;
    f.db.execute_batch(
        "UPDATE orchestration_runs SET state='awaiting_decision', resume_state='execution',
             review_json='{\"master\":true,\"r1\":true,\"r2\":true,\"r3\":true,\"r3Limit\":2}',
             ended_at=NULL WHERE id='run';
         UPDATE review_rounds SET points_json='[{\"severity\":\"minor\",\"text\":\"ok\"}]' WHERE id='round';
         INSERT INTO execution_spans(id, session_id, turn_id, role, provider, executable,
             model_alias, cli_model, effort, exec_node, runner, aliases_revision, state, queued_at)
         VALUES ('span','s','t','controller','anthropic','claude','opus','opus','high','local',
             'local','v1','done',3);
         UPDATE orchestration_steps SET span_id='span' WHERE id='proposal';
         UPDATE decisions SET actor_device_id='phone', actor_sig='signature', request_id='old-request',
             actor_channel='companion_direct', note='historic', choice_json='{\"keep\":true}', rev=7
             WHERE id='manual';
         INSERT INTO decisions(id,run_id,kind,state,step_id,task_card_id,anchor_span_id,title,
             context_json,options_json,created_at,rev)
         VALUES ('pending','run','app_restarted','pending','proposal','card','span','Resume',
             '\"context\"','[]',9,2);",
    )?;
    assert_eq!(f.scalar::<u32>("PRAGMA user_version")?, 7);
    assert!(Storage::attach(&f.paths.db_path).is_err());
    let storage = Storage::init(&f.paths)?;
    assert_eq!(f.scalar::<u32>("PRAGMA user_version")?, 14);
    assert_eq!(
        f.scalar::<u32>("SELECT count(*) FROM pragma_foreign_key_check")?,
        0
    );
    let backup = Connection::open_with_flags(
        f.paths
            .db_path
            .with_file_name("arrangement.db.pre-0008.bak"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )?;
    assert_eq!(
        backup.pragma_query_value(None, "user_version", |r| r.get::<_, u32>(0))?,
        7
    );
    assert_eq!(
        backup.query_row(
            "SELECT count(*) FROM decisions WHERE state='pending'",
            [],
            |r| r.get::<_, u32>(0)
        )?,
        1
    );

    let view = storage.get_run_view("run").await?;
    assert_eq!(
        view.isolation,
        Some(json!({"mode": "worktree", "legacySeed": true}))
    );
    assert_eq!(view.steps[0].slot, Some(Slot::Planner));
    assert_eq!(view.steps[0].span_id.as_deref(), Some("span"));
    assert_eq!(view.reviews[0].reviewer_slot, Some(Slot::Reviewer));
    assert_eq!(
        view.reviews[0].authorized_by_decision_id.as_deref(),
        Some("auto")
    );
    assert_eq!(view.task_cards[0].id, "card");
    assert_eq!(view.task_cards[0].verify_round, Some(0));
    let span = storage.get_span("span").await?.ok_or("span lost")?;
    assert_eq!(span.view.slot, Some(Slot::Planner));
    let manual = storage
        .decision_by_request_id("old-request")
        .await?
        .ok_or("receipt lost")?;
    assert_eq!(manual.view.rev, 7);
    assert_eq!(manual.view.choice, Some(DecisionChoiceKind::Stop));
    assert_eq!(manual.view.note.as_deref(), Some("historic"));
    assert_eq!(manual.attribution.actor_device_id.as_deref(), Some("phone"));
    assert_eq!(manual.attribution.actor_channel, "companion_direct");
    assert_eq!(manual.attribution.actor_sig.as_deref(), Some("signature"));
    assert_eq!(
        f.scalar::<String>("SELECT choice_json FROM decisions WHERE id='manual'")?,
        "{\"keep\":true}"
    );
    let pending = view
        .decisions
        .iter()
        .find(|d| d.id == "pending")
        .ok_or("pending decision lost")?;
    assert_eq!(pending.kind, DecisionKind::AppRestarted);
    assert_eq!(pending.rev, 2);
    assert_eq!(pending.task_card_id.as_deref(), Some("card"));
    assert_eq!(pending.anchor_span_id.as_deref(), Some("span"));
    assert_eq!(pending.step_id.as_deref(), Some("proposal"));

    constraint(
        f.db.execute(
            "INSERT INTO decisions(id,run_id,kind,state,title,context_json,options_json,created_at)
                     VALUES ('second','run','seat_confirm','pending','Seat','\"\"','[]',10)",
            [],
        ),
        ffi::SQLITE_CONSTRAINT_UNIQUE,
    );
    constraint(
        f.db.execute(
            "UPDATE decisions SET request_id='old-request' WHERE id='auto'",
            [],
        ),
        ffi::SQLITE_CONSTRAINT_UNIQUE,
    );
    for kind in ["verify_failed", "harvest_findings"] {
        constraint(
            f.db.execute(
                "UPDATE decisions SET kind=?1, task_card_id=NULL WHERE id='pending'",
                [kind],
            ),
            ffi::SQLITE_CONSTRAINT_CHECK,
        );
    }
    f.db.execute(
        "UPDATE decisions SET kind='verify_failed' WHERE id='pending'",
        [],
    )?;
    storage
        .resolve_decision(
            "pending",
            2,
            DecisionChoiceKind::AuthorizeExtraHeal,
            None,
            None,
            DecisionActor::User,
        )
        .await?;
    let view = storage.get_run_view("run").await?;
    let decision = view
        .decisions
        .iter()
        .find(|d| d.id == "pending")
        .ok_or("resolved decision lost")?;
    assert_eq!(decision.kind, DecisionKind::VerifyFailed);
    assert_eq!(
        decision.choice,
        Some(DecisionChoiceKind::AuthorizeExtraHeal)
    );
    Ok(())
}

#[test]
fn migration_0008_harvest_integrity_is_not_overridable() -> Result {
    let f = Fixture::v7()?;
    let _host = Storage::init(&f.paths)?;
    f.db.execute(
        "INSERT INTO card_worktrees(id,run_id,task_card_id,attempt,path,base_sha,state,created_at,updated_at)
         VALUES ('tree','run','card',1,'/tree',hex(zeroblob(20)),'harvested',10,11)", [],
    )?;
    let insert = "INSERT INTO harvest_findings(id,card_worktree_id,check_id,class,fingerprint,resolution,created_at)
                  VALUES (?1,'tree','path_integrity',?2,hex(zeroblob(32)),'accepted',12)";
    constraint(
        f.db.execute(insert, ["integrity", "integrity"]),
        ffi::SQLITE_CONSTRAINT_CHECK,
    );
    f.db.execute(insert, ["risk", "risk"])?;
    constraint(
        f.db.execute(
            "UPDATE harvest_findings SET class='integrity' WHERE id='risk'",
            [],
        ),
        ffi::SQLITE_CONSTRAINT_CHECK,
    );
    f.db.execute_batch(
        "INSERT INTO verify_profiles(id,project_id,source,config_sha256,config_toml,created_at)
         VALUES ('profile','p','user_settings',hex(zeroblob(32)),'',13);
         UPDATE orchestration_runs SET verify_profile_id='profile' WHERE id='run';
         DELETE FROM verify_profiles WHERE id='profile';",
    )?;
    assert_eq!(
        f.scalar::<Option<String>>(
            "SELECT verify_profile_id FROM orchestration_runs WHERE id='run'"
        )?,
        None
    );
    Ok(())
}

#[test]
fn foreign_key_check_clean() -> Result {
    let (f, _s) = Fixture::migrated()?;
    assert_eq!(
        f.scalar::<u32>("SELECT count(*) FROM pragma_foreign_key_check")?,
        0
    );
    constraint(
        f.db.execute(
            "INSERT INTO device_executors(device_id,driver_id,models_json)
        VALUES ('retired','orphan','[]')",
            [],
        ),
        ffi::SQLITE_CONSTRAINT_FOREIGNKEY,
    );
    Ok(())
}

#[tokio::test]
async fn legacy_sandbox_merges_preserved_as_applied() -> Result {
    let (f, s) = Fixture::migrated()?;
    let m = s.sandbox_merge("old").await?.ok_or("merge lost")?;
    assert_eq!(m.state, "applied");
    assert_eq!(m.actor_channel, "desktop");
    assert_eq!(m.target_worktree_id.as_deref(), Some("run"));
    assert_eq!(m.merged_files, ["src/lib.rs"]);
    assert_eq!(m.commit_sha, Some("2".repeat(40)));
    assert_eq!(m.created_at, 8);
    assert!(m.idempotency_key.is_none() && m.updated_at.is_none() && m.receipt.is_none());
    assert!(m.forced_out_of_scope.is_empty());
    f.db.execute(
        "UPDATE sandbox_merges SET state='failed', idempotency_key='0000000000000001',
        payload_digest=hex(zeroblob(32)), expected_outputs_digest=hex(zeroblob(32)),
        expected_target_head='NON_GIT', expected_target_state=hex(zeroblob(32)),
        forced_out_of_scope_json='[\"x\"]', receipt_json='{\"ok\":false}', shadow_ref='ref',
        actor_device_id='phone', actor_channel='companion_relay', updated_at=10",
        [],
    )?;
    let m = s.sandbox_merge("old").await?.ok_or("merge lost")?;
    assert_eq!(m.state, "failed");
    assert_eq!(m.idempotency_key.as_deref(), Some("0000000000000001"));
    assert_eq!(m.payload_digest, Some("0".repeat(64)));
    assert_eq!(m.expected_outputs_digest, Some("0".repeat(64)));
    assert_eq!(m.expected_target_head.as_deref(), Some("NON_GIT"));
    assert_eq!(m.expected_target_state, Some("0".repeat(64)));
    assert_eq!(m.forced_out_of_scope, ["x"]);
    assert_eq!(m.receipt, Some(json!({"ok": false})));
    assert_eq!(m.shadow_ref.as_deref(), Some("ref"));
    assert_eq!(m.actor_device_id.as_deref(), Some("phone"));
    assert_eq!(m.actor_channel, "companion_relay");
    assert_eq!(m.updated_at, Some(10));
    Ok(())
}

#[tokio::test]
async fn retired_transport_devices_archived_with_executors() -> Result {
    let f = Fixture::v6()?;
    let kind: String = f.scalar("SELECT transport_kind FROM devices WHERE id='retired'")?;
    let s = Storage::init(&f.paths)?;
    let rows = s.list_archived_devices().await?;
    assert_eq!(rows.len(), 2);
    let a = &rows[0];
    assert_eq!(a.id, "retired");
    assert!(a.archived_at > 0);
    assert_eq!(a.reason, "transport_retired_v0.2");
    assert_eq!(
        a.row,
        json!({"id":"retired","display_name":"Old","os":"macos","arch":"aarch64",
        "transport_kind":kind,"endpoint":{"kind":kind,"node":"old"},
        "pubkey":"old-key","enabled":0,"last_seen_at":4})
    );
    assert_eq!(a.executors.len(), 2);
    assert!(a.executors.contains(
        &json!({"driver_id":"codex","resolved_path":"/old/codex","version":"0.1",
        "models":{"models":["m0"],"providers":[]},"last_probed_at":3})
    ));
    assert!(a.executors.contains(
        &json!({"driver_id":"gemini","resolved_path":null,"version":null,
        "models":[],"last_probed_at":null})
    ));
    assert_eq!(rows[1].id, "unused");
    assert!(rows[1].executors.is_empty());
    assert_eq!(
        f.scalar::<u32>("SELECT count(*) FROM device_executors WHERE device_id='retired'")?,
        0
    );
    constraint(
        f.db.execute(
            "INSERT INTO devices(id,display_name,os,arch,transport_kind,endpoint_json)
        SELECT 'again','Old','linux','a',json_extract(row_json,'$.transport_kind'),'{}'
        FROM devices_legacy_archive WHERE id='retired'",
            [],
        ),
        ffi::SQLITE_CONSTRAINT_CHECK,
    );
    Ok(())
}

#[tokio::test]
async fn surviving_device_executors_intact() -> Result {
    let (_f, s) = Fixture::migrated()?;
    let mut ids: Vec<_> = s.list_devices().await?.into_iter().map(|d| d.id).collect();
    ids.sort();
    assert_eq!(ids, ["lan", "local", "ssh"]);
    let probes = s.list_device_executors("ssh").await?;
    assert_eq!(probes.len(), 1);
    let p = &probes[0].probe;
    assert_eq!(p.driver_id, "codex");
    assert_eq!(p.resolved_path, "/bin/codex");
    assert_eq!(p.version.as_deref(), Some("1.0"));
    assert_eq!(p.models, ["m1"]);
    assert_eq!(p.providers, ["p1"]);
    assert_eq!(p.last_probed_at, 4);
    Ok(())
}

#[test]
fn system_decisions_backfilled_channel() -> Result {
    let (f, _s) = Fixture::migrated()?;
    assert_eq!(
        f.scalar::<String>("SELECT actor_channel FROM decisions WHERE id='auto'")?,
        "system"
    );
    assert_eq!(
        f.scalar::<String>("SELECT actor_channel FROM decisions WHERE id='manual'")?,
        "desktop"
    );
    Ok(())
}

#[tokio::test]
async fn request_id_unique_global() -> Result {
    let (f, s) = Fixture::migrated()?;
    f.db.execute_batch(
        "INSERT INTO turns(id,session_id,seq,user_prompt,created_at) VALUES ('t2','s',2,'Next',9);
         INSERT INTO orchestration_runs (id,project_id,session_id,turn_id,state,route_mode,execution_mode,
             review_json,aliases_revision,created_at,updated_at)
         VALUES ('other','p','s','t2','planning','auto','sandbox','{}','v1',9,9);",
    )?;
    f.db.execute(
        "INSERT INTO decisions (id,run_id,kind,state,title,context_json,options_json,created_at)
        VALUES ('fresh','other','plan_invalid','pending','Now','\"context\"','[]',9)",
        [],
    )?;
    use arr_kernel_api::{
        companion::PathTag, ActorContext, SessionEvidence, TestOnly, VerifiedCompanion,
    };
    s.resolve_decision_with_attribution_for_test(
        TestOnly::new(),
        "fresh",
        0,
        DecisionResolution {
            choice: DecisionChoiceKind::Stop,
            choice_json: None,
            note: None,
            actor: DecisionActor::User,
        },
        &ActorContext::companion_for_test(VerifiedCompanion {
            device_id: "phone".into(),
            request_id: "request".into(),
            sig: "sig".into(),
            session: SessionEvidence {
                session_id: [1; 16],
                path: PathTag::Lan,
            },
            webauthn: None,
        }),
    )
    .await?;
    let r = s
        .decision_by_request_id("request")
        .await?
        .ok_or("missing decision")?;
    assert_eq!(r.view.id, "fresh");
    assert_eq!(r.attribution.actor_sig.as_deref(), Some("sig"));
    assert_eq!(r.attribution.actor_device_id.as_deref(), Some("phone"));
    assert_eq!(r.attribution.actor_channel, "companion_direct");
    assert_eq!(r.attribution.request_id.as_deref(), Some("request"));
    assert!(s.decision_by_request_id("other").await?.is_none());
    constraint(
        f.db.execute(
            "UPDATE decisions SET request_id='request' WHERE id='auto'",
            [],
        ),
        ffi::SQLITE_CONSTRAINT_UNIQUE,
    );
    assert_eq!(
        f.scalar::<u32>("SELECT count(*) FROM decisions WHERE request_id IS NULL")?,
        2
    );
    Ok(())
}

fn merge(
    f: &Fixture,
    id: &str,
    key: Option<&str>,
    state: &str,
    target: &str,
) -> rusqlite::Result<usize> {
    f.db.execute(
        "INSERT INTO sandbox_merges(id,run_id,task_card_id,attempt,target_path,merged_files_json,
        created_at,state,idempotency_key) VALUES (?1,'run','card',1,?2,'[]',9,?3,?4)",
        params![id, target, state, key],
    )
}

#[test]
fn idempotency_key_partial_unique() -> Result {
    let (f, _s) = Fixture::migrated()?;
    let key = Some("0123456789abcdef");
    merge(&f, "first", key, "failed", "/a")?;
    constraint(
        merge(&f, "duplicate", key, "applied", "/b"),
        ffi::SQLITE_CONSTRAINT_UNIQUE,
    );
    merge(&f, "null", None, "applied", "/target")?;
    constraint(
        merge(&f, "short", Some("bad"), "applied", "/c"),
        ffi::SQLITE_CONSTRAINT_CHECK,
    );
    Ok(())
}

#[test]
fn inflight_merge_unique_per_target() -> Result {
    let (f, _s) = Fixture::migrated()?;
    merge(&f, "first", None, "applying", "/target")?;
    constraint(
        merge(&f, "again", None, "applying", "/target"),
        ffi::SQLITE_CONSTRAINT_UNIQUE,
    );
    merge(&f, "other", None, "applying", "/other")?;
    f.db.execute(
        "UPDATE sandbox_merges SET state='applied' WHERE id='first'",
        [],
    )?;
    merge(&f, "next", None, "applying", "/target")?;
    Ok(())
}

#[test]
fn review_rounds_accepts_codex_and_preserves_rows_indexes() -> Result {
    let (f, _s) = Fixture::migrated()?;
    assert_eq!(f.scalar::<u32>("SELECT count(*) FROM review_rounds WHERE id='round' AND run_id='run'
        AND gate='r1' AND round=1 AND reviewer_role='gemini' AND reviewer_step_id='review'
        AND subject_step_id='proposal' AND task_card_id='card' AND verdict='pass' AND points_json='[\"ok\"]'
        AND authorized_by_decision_id='auto' AND created_at=5 AND decided_at=6")?, 1);
    assert_eq!(
        f.scalar::<u32>(
            "SELECT count(*) FROM pragma_index_list('review_rounds')
        WHERE name IN ('idx_review_rounds_run','ux_review_rounds_item')"
        )?,
        2
    );
    let insert = "INSERT INTO review_rounds (id,run_id,gate,round,reviewer_role,reviewer_step_id,subject_step_id,created_at)
        VALUES (?1,'run','r1',1,?2,'second','proposal',9)";
    f.db.execute(insert, ["codex", "codex"])?;
    constraint(
        f.db.execute(insert, ["duplicate", "controller"]),
        ffi::SQLITE_CONSTRAINT_UNIQUE,
    );
    f.db.execute(
        "UPDATE review_rounds SET reviewer_role='controller' WHERE id='codex'",
        [],
    )?;
    Ok(())
}

#[test]
fn task_cards_risk_flags_default_empty_array() -> Result {
    let (f, _s) = Fixture::migrated()?;
    assert_eq!(
        f.scalar::<String>("SELECT risk_flags_json FROM task_cards WHERE id='card'")?,
        "[]"
    );
    constraint(
        f.db.execute("UPDATE task_cards SET risk_flags_json='{}'", []),
        ffi::SQLITE_CONSTRAINT_CHECK,
    );
    Ok(())
}

#[test]
fn audit_genesis_written_once() -> Result {
    let f = Fixture::v6()?;
    // Stop after DDL, as if the host had not yet had a chance to initialize the ledger.
    f.db.pragma_update(None, "foreign_keys", false)?;
    f.db.execute_batch(V7)?;
    f.db.pragma_update(None, "user_version", 7)?;
    assert!(Storage::attach(&f.paths.db_path).is_err());
    assert_eq!(f.scalar::<u32>("SELECT count(*) FROM approval_audit")?, 0);
    for _ in 0..2 {
        drop(Storage::init(&f.paths)?);
    }
    assert_eq!(f.scalar::<u32>("SELECT count(*) FROM approval_audit")?, 1);
    assert_eq!(f.scalar::<u32>("SELECT count(*) FROM approval_audit WHERE seq=1 AND action='audit_chain_initialized'
        AND target_id='schema:0007' AND tier='t0' AND actor_kind='system' AND channel='system'
        AND prev_hash=hex(zeroblob(32)) AND outcome='succeeded' AND json_extract(detail_json,'$.archived_devices')=2")?, 1);
    Ok(())
}

#[test]
fn audit_chain_link_trigger_rejects_wrong_prev() -> Result {
    let (f, _s) = Fixture::migrated()?;
    constraint(
        f.db.execute(
            "INSERT INTO approval_audit(action,target_id,tier,actor_kind,channel,outcome,
        prev_hash,entry_hash,occurred_at) VALUES ('test','t','t0','system','system','succeeded',
        hex(zeroblob(32)),hex(zeroblob(32)),1)",
            [],
        ),
        ffi::SQLITE_CONSTRAINT_TRIGGER,
    );
    Ok(())
}

#[test]
fn audit_append_only_triggers() -> Result {
    let (f, _s) = Fixture::migrated()?;
    constraint(
        f.db.execute("UPDATE approval_audit SET action='edit' WHERE seq=1", []),
        ffi::SQLITE_CONSTRAINT_TRIGGER,
    );
    constraint(
        f.db.execute("DELETE FROM approval_audit WHERE seq=1", []),
        ffi::SQLITE_CONSTRAINT_TRIGGER,
    );
    constraint(
        f.db.execute(
            "REPLACE INTO approval_audit(seq,action,target_id,tier,actor_kind,channel,outcome,\
             prev_hash,entry_hash,occurred_at) VALUES (1,'edit','schema:0007','t0','system',\
             'system','succeeded',(SELECT entry_hash FROM approval_audit ORDER BY seq DESC LIMIT 1),\
             lower(hex(randomblob(32))),2)",
            [],
        ),
        ffi::SQLITE_CONSTRAINT_TRIGGER,
    );
    constraint(
        f.db.execute(
            "INSERT OR REPLACE INTO approval_audit(action,target_id,tier,actor_kind,channel,\
             outcome,prev_hash,entry_hash,occurred_at) VALUES ('edit','schema:0007','t0',\
             'system','system','succeeded',(SELECT entry_hash FROM approval_audit ORDER BY seq DESC LIMIT 1),\
             (SELECT entry_hash FROM approval_audit WHERE seq=1),2)",
            [],
        ),
        ffi::SQLITE_CONSTRAINT_TRIGGER,
    );
    Ok(())
}

fn entry(i: i64) -> AuditEntry {
    AuditEntry {
        action: "decision.resolve".into(),
        target_id: "t".into(),
        tier: "t1".into(),
        actor_kind: "user".into(),
        actor_device_id: (i % 2 == 0).then(|| "phone".into()),
        channel: if i % 2 == 0 {
            "companion_relay"
        } else {
            "desktop"
        }
        .into(),
        webauthn_used: false,
        request_id: None,
        outcome: "succeeded".into(),
        detail: json!({"z": [{"z":null,"a":true}], "a":[-0.0,1.0,1e-7,1e-6,1e20,1e21]}),
        occurred_at: i,
    }
}

#[tokio::test]
async fn audit_chain_verifies_20_entries() -> Result {
    let (mut f, s) = Fixture::migrated()?;
    let tx = f.db.transaction()?;
    assert_eq!(approval_audit::append(&tx, &entry(2))?, 2);
    tx.rollback()?;
    for i in 2..=20 {
        let mut e = entry(i);
        if i == 20 {
            e.detail = json!({"\u{e000}":f64::MAX, "\u{10000}":[f64::from_bits(1),"\"123\""]});
        }
        assert_eq!(s.append_approval_audit(e).await?, i);
    }
    assert_eq!(
        f.scalar::<String>("SELECT detail_json FROM approval_audit WHERE seq=20")?,
        "{\"\u{10000}\":[5e-324,\"\\\"123\\\"\"],\"\u{e000}\":1.7976931348623157e+308}"
    );
    let report = s.verify_approval_audit_chain().await?;
    assert_eq!(
        (report.checked, report.head_seq, report.first_broken_seq),
        (20, Some(20), None)
    );
    assert_eq!(
        report.head_hash,
        Some(f.scalar("SELECT entry_hash FROM approval_audit WHERE seq=20")?)
    );
    // Independent byte vector: don't use the production serializer or hash helper as the oracle.
    let detail =
        r#"{"a":[0,1,1e-7,0.000001,100000000000000000000,1e+21],"z":[{"a":true,"z":null}]}"#;
    let canonical = format!(
        r#"{{"action":"decision.resolve","actor_device_id":"phone","actor_kind":"user","channel":"companion_relay","detail":{detail},"occurred_at":2,"outcome":"succeeded","request_id":null,"target_id":"t","tier":"t1","webauthn_used":false}}"#
    );
    let genesis: String = f.scalar("SELECT entry_hash FROM approval_audit WHERE seq=1")?;
    let digest = Sha256::digest(format!(
        "kordox.approval_audit.v1\x1f{genesis}\x1f{canonical}"
    ));
    assert_eq!(
        f.scalar::<String>("SELECT entry_hash FROM approval_audit WHERE seq=2")?,
        hex::encode(digest)
    );
    assert_eq!(
        f.scalar::<String>("SELECT detail_json FROM approval_audit WHERE seq=2")?,
        detail
    );
    let filter = || AuditFilter {
        channel: Some("companion_relay".into()),
        device_id: Some("phone".into()),
        tier: Some("t1".into()),
        outcome: Some("succeeded".into()),
        action: None,
    };
    let page = s.list_approval_audit(filter(), None, 2).await?;
    assert_eq!(page.iter().map(|r| r.seq).collect::<Vec<_>>(), [20, 18]);
    let next = s
        .list_approval_audit(filter(), Some(page[1].seq), 2)
        .await?;
    assert_eq!(next.iter().map(|r| r.seq).collect::<Vec<_>>(), [16, 14]);
    for missing in [
        AuditFilter {
            channel: Some("system".into()),
            ..filter()
        },
        AuditFilter {
            device_id: Some("other".into()),
            ..filter()
        },
        AuditFilter {
            tier: Some("t3".into()),
            ..filter()
        },
        AuditFilter {
            outcome: Some("rejected".into()),
            ..filter()
        },
    ] {
        assert!(s.list_approval_audit(missing, None, 2).await?.is_empty());
    }
    Ok(())
}

#[tokio::test]
async fn audit_tamper_detected_at_seq_7() -> Result {
    let (f, s) = Fixture::migrated()?;
    for i in 2..=20 {
        s.append_approval_audit(entry(i)).await?;
    }
    f.db.execute_batch("DROP TRIGGER approval_audit_no_update")?;
    assert_eq!(
        f.db.execute(
            "UPDATE approval_audit SET action='modified' WHERE seq=7",
            []
        )?,
        1
    );
    let report = s.verify_approval_audit_chain().await?;
    assert_eq!(
        (report.checked, report.head_seq, report.first_broken_seq),
        (7, Some(6), Some(7))
    );
    f.db.execute(
        "UPDATE approval_audit SET action='decision.resolve' WHERE seq=7",
        [],
    )?;
    f.db.execute_batch(
        "DROP TRIGGER approval_audit_no_delete; DELETE FROM approval_audit WHERE seq=20",
    )?;
    assert_eq!(
        s.verify_approval_audit_chain().await?.first_broken_seq,
        Some(20)
    );
    Ok(())
}

#[test]
#[ignore = "internal planning document excluded from public repository"]
fn migration_file_has_no_hygiene_hits() -> Result {
    Ok(())
}
