use arr_kernel::{
    error::ErrorCode,
    paths::AppPaths,
    storage::{
        repo::{quota_cooldowns, rollout_traces, run_event_blobs, run_events},
        Storage,
    },
};
use rusqlite::{params, Connection, TransactionBehavior};
use serde_json::json;
use sha2::{Digest, Sha256};

fn run_fixture(
    dir: &tempfile::TempDir,
) -> Result<(Storage, Connection), Box<dyn std::error::Error>> {
    let paths = AppPaths {
        data_dir: dir.path().into(),
        db_path: dir.path().join("db"),
        log_dir: dir.path().join("log"),
        config_dir: dir.path().join("config"),
        aliases_path: dir.path().join("aliases.json"),
        temp_dir: dir.path().join("temp"),
        sandbox_work_dir: dir.path().join("work"),
    };
    let storage = Storage::init(&paths)?;
    let db = Connection::open(&paths.db_path)?;
    db.pragma_update(None, "foreign_keys", true)?;
    db.execute_batch(
        "INSERT INTO projects (id, name, root_path, created_at) VALUES ('p', 'project', 'root', 1);
         INSERT INTO sessions (id, project_id, title, status, created_at, updated_at)
            VALUES ('s', 'p', 'session', 'done', 1, 2);
         INSERT INTO turns (id, session_id, seq, user_prompt, created_at) VALUES ('t', 's', 1, 'test', 1);
         INSERT INTO orchestration_runs (id, project_id, session_id, turn_id, state, route_mode,
            execution_mode, review_json, aliases_revision, created_at, updated_at, ended_at)
            VALUES ('r', 'p', 's', 't', 'completed', 'auto', 'sandbox', '{}', 'fixture', 1, 2, 2);",
    )?;
    Ok((storage, db))
}

#[tokio::test]
async fn repositories_share_the_callers_transaction_and_public_trace_writes_are_atomic(
) -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let (storage, mut db) = run_fixture(&dir)?;

    let trace = rollout_traces::RolloutTrace {
        id: "trace".into(),
        run_id: Some("r".into()),
        format_version: 1,
        redaction_version: 1,
        sha256: "a".repeat(64),
        bytes: 20,
        created_at: 3,
    };
    let mut cooldown = quota_cooldowns::QuotaCooldown {
        scope_key: "unknown:test".into(),
        provider: "test".into(),
        class: "rate_limited".into(),
        until_ms: Some(100),
        strikes: 1,
        observed_at: 2,
        source_span_id: None,
    };
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let payload = json!("\u{e9}".repeat(8191));
    let oversize = json!("\u{e9}".repeat(8192));
    assert!(matches!(
        run_events::append(&tx, "r", "step.done", 1, &oversize, Some("first"), 2),
        Err(run_events::AppendError::PayloadTooLarge { bytes: 16386 })
    ));
    assert_eq!(
        run_events::append(&tx, "r", "step.done", 1, &payload, Some("first"), 2)?,
        1
    );
    let first = run_events::by_idempotency(&tx, "r", "first")?.ok_or("missing event")?;
    assert_eq!(first.seq, 1);
    assert_eq!(first.payload, payload);
    assert!(run_events::by_idempotency(&tx, "r", "missing")?.is_none());
    assert!(run_events::append(&tx, "r", "step.done", 1, &json!({}), Some("first"), 2).is_err());
    assert!(run_events::latest_snapshot(&tx, "r")?.is_none());
    for (kind, seq) in [("snapshot", 2), ("snapshot", 3), ("step.done", 4)] {
        assert_eq!(
            run_events::append(&tx, "r", kind, 1, &json!({}), None, 3)?,
            seq
        );
    }
    let page = run_events::list_after(&tx, "r", 1, 2)?;
    assert_eq!(page.iter().map(|e| e.seq).collect::<Vec<_>>(), [2, 3]);
    assert_eq!(
        run_events::latest_snapshot(&tx, "r")?
            .ok_or("missing snapshot")?
            .seq,
        3
    );

    let data = b"snapshot contents";
    let sha = run_event_blobs::put(&tx, "r", data)?;
    assert_eq!(sha, hex::encode(Sha256::digest(data)));
    assert_eq!(run_event_blobs::put(&tx, "r", data)?, sha);
    assert_eq!(
        run_event_blobs::get(&tx, "r", &sha)?.as_deref(),
        Some(data.as_slice())
    );
    assert!(run_event_blobs::get(&tx, "missing", &sha)?.is_none());
    assert!(run_event_blobs::put(&tx, "r", &vec![0; 8_388_609]).is_err());
    let corrupt = hex::encode(Sha256::digest(b"abc"));
    tx.execute(
        "INSERT INTO run_event_blobs (run_id, sha256, bytes, body, created_at)
         VALUES ('r', ?1, 2, ?2, 3)",
        params![corrupt, b"xy".as_slice()],
    )?;
    assert_eq!(
        run_event_blobs::get(&tx, "r", &corrupt).unwrap_err().code,
        ErrorCode::DbError
    );
    assert_eq!(
        run_event_blobs::put(&tx, "r", b"abc").unwrap_err().code,
        ErrorCode::DbError
    );

    quota_cooldowns::upsert(&tx, &cooldown)?;
    assert_eq!(
        quota_cooldowns::get(&tx, &cooldown.scope_key)?.as_ref(),
        Some(&cooldown)
    );
    cooldown.until_ms = None;
    cooldown.strikes = 2;
    quota_cooldowns::upsert(&tx, &cooldown)?;
    assert!(quota_cooldowns::list_by_provider(&tx, "other")?.is_empty());
    assert_eq!(
        quota_cooldowns::list_by_provider(&tx, "test")?.as_slice(),
        std::slice::from_ref(&cooldown)
    );
    quota_cooldowns::clear(&tx, &cooldown.scope_key)?;
    assert!(quota_cooldowns::get(&tx, &cooldown.scope_key)?.is_none());
    quota_cooldowns::upsert(&tx, &cooldown)?;
    let mut invalid = cooldown.clone();
    invalid.class = "unknown".into();
    assert!(quota_cooldowns::upsert(&tx, &invalid).is_err());

    rollout_traces::insert(&tx, &trace)?;
    assert_eq!(
        rollout_traces::list_by_run(&tx, "r")?.as_slice(),
        std::slice::from_ref(&trace)
    );
    assert!(rollout_traces::insert(&tx, &trace).is_err());
    tx.rollback()?;

    for table in [
        "run_events",
        "run_event_blobs",
        "quota_cooldowns",
        "rollout_traces",
    ] {
        let count: i64 = db.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
            row.get(0)
        })?;
        assert_eq!(count, 0, "{table}");
    }
    let mut invalid_trace = trace.clone();
    invalid_trace.run_id = Some("missing".into());
    assert_eq!(
        storage
            .insert_rollout_trace(invalid_trace)
            .await
            .unwrap_err()
            .code,
        ErrorCode::DbError
    );
    assert!(rollout_traces::list_by_run(&db, "missing")?.is_empty());
    storage.insert_rollout_trace(trace.clone()).await?;
    assert!(storage.insert_rollout_trace(trace.clone()).await.is_err());
    assert_eq!(rollout_traces::list_by_run(&db, "r")?, [trace]);
    Ok(())
}

#[test]
fn blob_put_rejects_same_length_corruption_on_conflict() -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let (_storage, mut db) = run_fixture(&dir)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let sha = hex::encode(Sha256::digest(b"abc"));
    tx.execute(
        "INSERT INTO run_event_blobs (run_id, sha256, bytes, body, created_at)
         VALUES ('r', ?1, 3, x'78797a', 3)",
        [&sha],
    )?;
    let error = run_event_blobs::put(&tx, "r", b"abc").unwrap_err();
    assert_eq!(error.code, ErrorCode::DbError);
    assert_eq!(error.message, "Run event blob integrity check failed");
    Ok(())
}
