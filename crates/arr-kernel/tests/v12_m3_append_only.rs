use arr_kernel::{paths::AppPaths, storage::Storage};
use rusqlite::{ffi, Connection};

#[test]
fn immutability_does_not_prevent_run_delete_cascades() -> Result<(), Box<dyn std::error::Error>> {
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
    db.pragma_update(None, "recursive_triggers", false)?;
    db.execute_batch(
        "INSERT INTO projects (id, name, root_path, created_at) VALUES ('p', 'project', 'root', 1);
         INSERT INTO sessions (id, project_id, title, status, created_at, updated_at)
            VALUES ('s', 'p', 'session', 'done', 1, 2);
         INSERT INTO turns (id, session_id, seq, user_prompt, created_at) VALUES ('t', 's', 1, 'test', 1);
         INSERT INTO orchestration_runs (id, project_id, session_id, turn_id, state, route_mode,
            execution_mode, review_json, aliases_revision, created_at, updated_at, ended_at)
            VALUES ('r', 'p', 's', 't', 'completed', 'auto', 'sandbox', '{}', 'fixture', 1, 2, 2);",
    )?;
    db.execute(
        "INSERT INTO run_events (run_id, seq, kind, payload_json, idempotency_key, created_at)
                VALUES ('r', 1, 'snapshot', '{}', 'key', 2)",
        [],
    )?;
    let sha = "0".repeat(64);
    db.execute(
        "INSERT INTO run_event_blobs (run_id, sha256, bytes, body, created_at)
                VALUES ('r', ?1, 1, x'61', 2)",
        [&sha],
    )?;
    for sql in [
        "UPDATE run_events SET payload_json = '{\"changed\":true}'",
        "UPDATE run_event_blobs SET body = x'62'",
        "DELETE FROM run_events",
        "DELETE FROM run_event_blobs",
        "INSERT OR REPLACE INTO run_events (run_id, seq, kind, payload_json, created_at)
            VALUES ('r', 1, 'snapshot', '{}', 3)",
        "INSERT OR REPLACE INTO run_events (run_id, seq, kind, payload_json, idempotency_key, created_at)
            VALUES ('r', 2, 'snapshot', '{}', 'key', 3)",
    ] {
        assert_trigger(db.execute(sql, []));
    }
    assert_trigger(db.execute(
        "INSERT OR REPLACE INTO run_event_blobs (run_id, sha256, bytes, body, created_at)
            VALUES ('r', ?1, 1, x'62', 3)",
        [&sha],
    ));

    db.execute_batch(
        "INSERT INTO execution_spans (id, session_id, turn_id, role, provider, executable, model_alias,
            cli_model, effort, exec_node, runner, aliases_revision, state, queued_at, ended_at)
         VALUES ('span', 's', 't', 'controller', 'example', 'demo-cli', 'example', 'example',
            'medium', 'local', 'local', 'fixture', 'done', 1, 2);
         UPDATE execution_spans SET cli_session_ref = 'session', cli_session_binding_json = '{}';",
    )?;
    assert_eq!(
        db.execute(
            "UPDATE execution_spans SET cli_session_ref = cli_session_ref",
            []
        )?,
        1
    );
    for sql in [
        "UPDATE execution_spans SET cli_session_ref = 'replacement'",
        "UPDATE execution_spans SET cli_session_binding_json = '{\"changed\":true}'",
        "UPDATE execution_spans SET cli_session_ref = NULL, cli_session_binding_json = NULL",
    ] {
        assert_trigger(db.execute(sql, []));
    }
    assert_eq!(
        db.execute("DELETE FROM orchestration_runs WHERE id = 'r'", [])?,
        1
    );
    for table in ["run_events", "run_event_blobs"] {
        let count: i64 = db.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
            row.get(0)
        })?;
        assert_eq!(count, 0, "{table}");
    }
    Ok(())
}

fn assert_trigger(result: rusqlite::Result<usize>) {
    assert!(matches!(
        result,
        Err(error) if error.sqlite_error().is_some_and(|e| e.extended_code == ffi::SQLITE_CONSTRAINT_TRIGGER)
    ));
}
