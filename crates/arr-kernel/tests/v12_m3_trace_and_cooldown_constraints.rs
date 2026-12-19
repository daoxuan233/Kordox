use arr_kernel::{paths::AppPaths, storage::Storage};
use rusqlite::{ffi, params, Connection};

#[test]
fn rejects_invalid_trace_and_cooldown_rows_at_byte_boundaries(
) -> Result<(), Box<dyn std::error::Error>> {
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
    let _storage = Storage::init(&paths)?;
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
    let insert_trace = |id: Option<&str>, sha: &str, format: i64, redaction: i64, bytes: i64| {
        db.execute(
            "INSERT INTO rollout_traces (id, run_id, format_version, redaction_version, sha256, bytes, created_at)
             VALUES (?1, 'r', ?2, ?3, ?4, ?5, 1)",
            params![id, format, redaction, sha, bytes],
        )
    };
    let sha = "a".repeat(64);
    assert!(matches!(
        insert_trace(None, &sha, 1, 1, 0),
        Err(error) if error.sqlite_error().is_some_and(|e| e.extended_code == ffi::SQLITE_CONSTRAINT_NOTNULL)
    ));
    for bad in ["a".repeat(63), "a".repeat(65), "\u{e9}".repeat(64)] {
        assert_check(insert_trace(Some("bad-sha"), &bad, 1, 1, 0));
    }
    assert_check(insert_trace(Some(""), &sha, 1, 1, 0));
    assert_check(insert_trace(Some(&"\u{e9}".repeat(33)), &sha, 1, 1, 0));
    assert_check(insert_trace(Some("bad-format"), &sha, 0, 1, 0));
    assert_check(insert_trace(Some("bad-redaction"), &sha, 1, 0, 0));
    assert_check(insert_trace(Some("bad-bytes"), &sha, 1, 1, -1));
    assert_eq!(insert_trace(Some("a"), &sha, 1, 1, 0)?, 1);
    assert_eq!(insert_trace(Some(&"\u{e9}".repeat(32)), &sha, 1, 1, 1)?, 1);
    db.execute("DELETE FROM orchestration_runs WHERE id = 'r'", [])?;
    let detached: i64 = db.query_row(
        "SELECT count(*) FROM rollout_traces WHERE run_id IS NULL",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(detached, 2);

    let insert_cooldown = |key: &str, class: &str, strikes: i64| {
        db.execute(
            "INSERT INTO quota_cooldowns (scope_key, provider, class, strikes, observed_at)
             VALUES (?1, 'test', ?2, ?3, 1)",
            params![key, class, strikes],
        )
    };
    for invalid in ["".into(), "x".repeat(129), "\u{e9}".repeat(65)] {
        assert_check(insert_cooldown(&invalid, "rate_limited", 1));
    }
    assert_check(insert_cooldown("scope", "provider_unavailable", 1));
    assert_check(insert_cooldown("scope", "rate_limited", 0));
    assert_eq!(insert_cooldown("a", "rate_limited", 1)?, 1);
    assert_eq!(
        insert_cooldown(&"\u{e9}".repeat(64), "quota_exhausted", 2)?,
        1
    );
    Ok(())
}

fn assert_check(result: rusqlite::Result<usize>) {
    assert!(matches!(
        result,
        Err(error) if error.sqlite_error().is_some_and(|e| e.extended_code == ffi::SQLITE_CONSTRAINT_CHECK)
    ));
}
