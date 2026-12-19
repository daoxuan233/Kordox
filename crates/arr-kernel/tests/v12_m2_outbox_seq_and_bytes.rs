use arr_kernel::{paths::AppPaths, storage::Storage};
use rusqlite::{ffi, params, Connection};

type TestResult = Result<(), Box<dyn std::error::Error>>;

#[test]
fn outbox_byte_limits_and_autoincrement_survive_pruning() -> TestResult {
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
    let append = |summary: &str, now: i64| {
        db.query_row(
            "INSERT INTO companion_outbox (project_id, kind, summary_json, created_at)
             VALUES ('demo-api', 'run.state', ?1, ?2) RETURNING seq",
            params![summary, now],
            |row| row.get::<_, i64>(0),
        )
    };

    let first = append("{}", 1)?;
    let ascii_at_limit = format!("\"{}\"", "a".repeat(2_046));
    assert_eq!(ascii_at_limit.len(), 2_048);
    let historical_max = append(&ascii_at_limit, 2)?;
    assert!(historical_max > first);
    let ascii_too_large = format!("\"{}\"", "a".repeat(2_047));
    assert_eq!(ascii_too_large.len(), 2_049);
    let han = "\u{6c49}".repeat(700);
    assert_eq!(han.chars().count(), 700);
    assert_eq!(han.len(), 2_100);
    for rejected in [ascii_too_large, format!("\"{han}\""), "{".into()] {
        assert!(matches!(
            append(&rejected, 2),
            Err(error) if error.sqlite_error().is_some_and(|e| e.extended_code == ffi::SQLITE_CONSTRAINT_CHECK)
        ));
    }

    // Exercise the DDL independently of the repository's Rust preflight.
    // Both prior rows have aged past the seven-day retention window.
    let retention_ms = 7_i64 * 24 * 60 * 60 * 1_000;
    let now = retention_ms + 3;
    assert_eq!(
        db.execute(
            "DELETE FROM companion_outbox WHERE created_at < ?1",
            [now - retention_ms],
        )?,
        2
    );
    let count: u32 = db.query_row("SELECT count(*) FROM companion_outbox", [], |row| {
        row.get(0)
    })?;
    assert_eq!(count, 0);
    assert!(append("{}", now)? > historical_max);
    Ok(())
}
