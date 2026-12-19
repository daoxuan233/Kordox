use arr_kernel::{
    paths::AppPaths,
    storage::{
        repo::approval_audit::{self, AuditEntry},
        Storage,
    },
};
use rusqlite::{params, Connection};
use rusqlite_migration::{Migrations, M};
use serde_json::json;
use sha2::{Digest, Sha256};

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

const PREFIX: &[M<'static>] = &[
    M::up(include_str!("../migrations/0001_init.sql")),
    M::up(include_str!("../migrations/0002_m2_orchestration.sql")),
    M::up(include_str!("../migrations/0003_m4_worktrees.sql")),
    M::up(include_str!(
        "../migrations/0004_v11_policy_cli_workflow.sql"
    )),
    M::up(include_str!("../migrations/0005_open_transport_ids.sql")).foreign_key_check(),
    M::up(include_str!("../migrations/0006_v12_cnp_devices.sql")).foreign_key_check(),
    M::up(include_str!("../migrations/0007_v12_companion_harness.sql")).foreign_key_check(),
    M::up(include_str!("../migrations/0008_v12_m1_harness.sql")).foreign_key_check(),
    M::up(include_str!("../migrations/0009_v12_m1_remote_rename.sql")).foreign_key_check(),
    M::up(include_str!(
        "../migrations/0010_v12_m1_verify_result_metadata.sql"
    )),
    M::up(include_str!(
        "../migrations/0011_v12_m1_verify_workflow.sql"
    ))
    .foreign_key_check(),
];

#[tokio::test]
async fn upgrades_v6_v9_and_v11_and_preserves_the_audit_chain() -> TestResult {
    for version in [6, 9, 11] {
        let dir = tempfile::tempdir()?;
        let paths = AppPaths {
            data_dir: dir.path().into(),
            db_path: dir.path().join("db"),
            log_dir: dir.path().join("log"),
            config_dir: dir.path().join("config"),
            aliases_path: dir.path().join("aliases.json"),
            temp_dir: dir.path().join("temp"),
            sandbox_work_dir: dir.path().join("work"),
        };
        let mut db = Connection::open(&paths.db_path)?;
        db.pragma_update(None, "foreign_keys", false)?;
        Migrations::from_slice(&PREFIX[..version]).to_latest(&mut db)?;
        db.pragma_update(None, "foreign_keys", true)?;
        let original_version: u32 =
            db.pragma_query_value(None, "user_version", |row| row.get(0))?;
        assert_eq!(usize::try_from(original_version)?, version);
        db.execute_batch(
            "INSERT INTO projects (id, name, root_path, created_at) VALUES ('p', 'demo-api', 'demo-api', 1);
             INSERT INTO sessions (id, project_id, title, status, created_at, updated_at)
                VALUES ('s', 'p', 'demo-api', 'done', 1, 2);
             INSERT INTO turns (id, session_id, seq, user_prompt, created_at)
                VALUES ('t', 's', 1, 'example', 1);
             INSERT INTO orchestration_runs (id, project_id, session_id, turn_id, state, route_mode,
                execution_mode, review_json, aliases_revision, created_at, updated_at, ended_at)
                VALUES ('r', 'p', 's', 't', 'completed', 'auto', 'sandbox', '{}', 'example', 1, 2, 2);
             INSERT INTO decisions (id, run_id, kind, state, title, context_json, options_json, created_at)
                VALUES ('d', 'r', 'plan_invalid', 'superseded', 'example', '{}', '[]', 1);",
        )?;
        if version == 11 {
            db.execute("UPDATE decisions SET queued = 1 WHERE id = 'd'", [])?;
        }

        // v6 is older than both the device table and the chain. v9 and v11
        // must preserve a real existing chain and normalize a legacy device.
        let prior_head = if version >= 9 {
            db.execute(
                "INSERT INTO companion_devices
                    (id, display_name, pubkey, fingerprint, require_webauthn_t2, created_at)
                 VALUES ('demo-phone-1', 'demo-phone-1', ?1, 'example', 0, 1)",
                [hex::encode([1_u8; 32])],
            )?;
            Some(seed_audit(&mut db)?)
        } else {
            None
        };

        let storage = Storage::init(&paths)?;
        let upgraded_version: u32 =
            db.pragma_query_value(None, "user_version", |row| row.get(0))?;
        assert_eq!(upgraded_version, 14);
        let integrity: Vec<String> = db
            .prepare("PRAGMA integrity_check")?
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        assert_eq!(integrity, ["ok"], "v{version} integrity");
        assert!(!db.prepare("PRAGMA foreign_key_check")?.exists([])?);

        let settings_count: u32 =
            db.query_row("SELECT count(*) FROM companion_settings", [], |row| {
                row.get(0)
            })?;
        assert_eq!(settings_count, 1);
        let (state, queued): (String, bool) = db.query_row(
            "SELECT state, queued FROM decisions WHERE id = 'd'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_eq!(state, "superseded");
        assert_eq!(queued, version == 11);
        if version >= 9 {
            let (required, sign_spki): (i64, Option<String>) = db.query_row(
                "SELECT require_webauthn_t2, sign_pub_spki FROM companion_devices
                 WHERE id = 'demo-phone-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!((required, sign_spki), (1, None));
        }

        let report = storage.verify_approval_audit_chain().await?;
        assert_eq!(report.first_broken_seq, None, "v{version} audit chain");
        let expected_rows = if prior_head.is_some() { 2 } else { 1 };
        assert_eq!(report.head_seq, Some(expected_rows));
        assert_eq!(report.checked, u64::try_from(expected_rows)?);
        assert!(report.head_hash.is_some());
        if let Some(prior_head) = prior_head {
            assert_eq!(report.head_hash, Some(prior_head));
        }
    }
    Ok(())
}

fn seed_audit(db: &mut Connection) -> TestResult<String> {
    // The canonical first entry is constructed as it was in the legacy store.
    let canonical = concat!(
        r#"{"action":"audit_chain_initialized","actor_device_id":null,"actor_kind":"system","#,
        r#""channel":"system","detail":{"archived_devices":0},"occurred_at":1,"outcome":"succeeded","#,
        r#""request_id":null,"target_id":"schema:0007","tier":"t0","webauthn_used":false}"#,
    );
    let prev = "0".repeat(64);
    let genesis_hash = hex::encode(Sha256::digest(format!(
        "kordox.approval_audit.v1\x1f{prev}\x1f{canonical}"
    )));
    let tx = db.transaction()?;
    tx.execute(
        "INSERT INTO approval_audit (action, target_id, tier, actor_kind, channel, outcome,
            detail_json, occurred_at, prev_hash, entry_hash)
         VALUES ('audit_chain_initialized', 'schema:0007', 't0', 'system', 'system', 'succeeded',
            '{\"archived_devices\":0}', 1, ?1, ?2)",
        params![prev, genesis_hash],
    )?;
    let seq = approval_audit::append(
        &tx,
        &AuditEntry {
            action: "example".into(),
            target_id: "r".into(),
            tier: "t0".into(),
            actor_kind: "system".into(),
            actor_device_id: None,
            channel: "system".into(),
            webauthn_used: false,
            request_id: None,
            outcome: "succeeded".into(),
            detail: json!({"value": 0.30000000000000004}),
            occurred_at: 2,
        },
    )?;
    let head = tx.query_row(
        "SELECT entry_hash FROM approval_audit WHERE seq = ?1",
        [seq],
        |row| row.get(0),
    )?;
    tx.commit()?;
    Ok(head)
}
