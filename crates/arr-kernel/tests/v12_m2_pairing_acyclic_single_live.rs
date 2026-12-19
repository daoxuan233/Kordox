use arr_kernel::{paths::AppPaths, storage::Storage};
use rusqlite::{ffi, params, Connection, TransactionBehavior};

type TestResult = Result<(), Box<dyn std::error::Error>>;

#[test]
fn pairings_have_one_live_slot_and_only_point_to_devices() -> TestResult {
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
    let mut db = Connection::open(&paths.db_path)?;
    db.pragma_update(None, "foreign_keys", true)?;
    let edges: Vec<(String, String)> = db
        .prepare(
            "SELECT s.name, fk.[table] FROM sqlite_master AS s
             JOIN pragma_foreign_key_list(s.name) AS fk
             WHERE s.type = 'table' AND s.name GLOB 'companion_*' ORDER BY s.name, fk.[table]",
        )?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    assert_eq!(
        edges,
        [
            "companion_pairings",
            "companion_push_subscriptions",
            "companion_sessions"
        ]
        .map(|table| (table.to_owned(), "companion_devices".to_owned()))
    );

    let first = "A".repeat(22);
    let second = "B".repeat(22);
    let digest = hex::encode([1_u8; 32]);
    let create_pending =
        "INSERT INTO companion_pairings (id, psk_sha256, state, created_at, expires_at)
                          VALUES (?1, ?2, 'pending', 1, 10)";
    db.execute(create_pending, params![first, digest])?;
    assert_constraint(
        db.execute(create_pending, params![second, digest]),
        ffi::SQLITE_CONSTRAINT_UNIQUE,
    );
    assert_eq!(
        db.execute(
            "UPDATE companion_pairings SET state = 'handshaken', sas_shown_at = 2
             WHERE id = ?1 AND state = 'pending'",
            [&first],
        )?,
        1
    );
    assert_constraint(
        db.execute(create_pending, params![second, digest]),
        ffi::SQLITE_CONSTRAINT_UNIQUE,
    );
    assert_constraint(
        db.execute(
            "UPDATE companion_pairings SET state = 'confirmed', confirmed_at = 3 WHERE id = ?1",
            [&first],
        ),
        ffi::SQLITE_CONSTRAINT_CHECK,
    );

    let link = "UPDATE companion_pairings SET state = 'confirmed', device_id = 'demo-phone-1',
                    confirmed_at = 3 WHERE id = ?1 AND state = 'handshaken'";
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    assert_constraint(
        tx.execute(link, [&first]),
        ffi::SQLITE_CONSTRAINT_FOREIGNKEY,
    );
    tx.execute(
        "INSERT INTO companion_devices (id, display_name, pubkey, fingerprint, created_at)
         VALUES ('demo-phone-1', 'demo-phone-1', ?1, 'example', 3)",
        [hex::encode([1_u8; 32])],
    )?;
    assert_eq!(tx.execute(link, [&first])?, 1);
    tx.commit()?;

    db.execute(create_pending, params![second, digest])?;
    assert_constraint(
        db.execute(
            "UPDATE companion_pairings SET state = 'confirmed', device_id = 'demo-phone-1',
                confirmed_at = 4 WHERE id = ?1",
            [&second],
        ),
        ffi::SQLITE_CONSTRAINT_UNIQUE,
    );
    assert!(!db.prepare("PRAGMA foreign_key_check")?.exists([])?);
    Ok(())
}

fn assert_constraint(result: rusqlite::Result<usize>, expected: i32) {
    assert!(
        matches!(result, Err(error) if error.sqlite_error().is_some_and(|e| e.extended_code == expected)),
        "expected SQLite constraint {expected}"
    );
}
