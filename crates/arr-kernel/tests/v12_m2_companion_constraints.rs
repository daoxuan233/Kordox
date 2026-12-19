use arr_kernel::{paths::AppPaths, storage::Storage};
use rusqlite::{ffi, params, Connection};

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

#[test]
fn companion_checks_and_mandatory_webauthn_hold_at_the_db_boundary() -> TestResult {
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
    db.execute(
        "INSERT INTO companion_devices (id, display_name, pubkey, fingerprint, created_at)
         VALUES ('demo-phone-1', 'demo-phone-1', ?1, 'example', 1)",
        [hex::encode([1_u8; 32])],
    )?;

    for column in ["sign_pub_spki", "webauthn_pub_spki"] {
        let sql = format!("UPDATE companion_devices SET {column} = ?1 WHERE id = 'demo-phone-1'");
        for (len, allowed) in [(63, false), (64, true), (256, true), (257, false)] {
            // Synthetic bytes exercise storage limits, not SPKI decoding.
            let result = db.execute(&sql, ["A".repeat(len)]);
            if allowed {
                assert_eq!(result?, 1);
            } else {
                assert_check(result);
            }
        }
        assert_check(db.execute(&sql, [format!("{}aa", "\u{6c49}".repeat(85))]));
    }
    assert_check(db.execute("UPDATE companion_devices SET webauthn_alg = -8", []));
    assert_eq!(
        db.execute("UPDATE companion_devices SET webauthn_alg = -7", [])?,
        1
    );
    for value in [Some(0_i64), None] {
        assert_locked(db.execute(
            "INSERT INTO companion_devices
                (id, display_name, pubkey, fingerprint, require_webauthn_t2, created_at)
             VALUES ('demo-phone-2', 'demo-phone-2', ?1, 'example', ?2, 1)",
            params![hex::encode([2_u8; 32]), value],
        ));
        assert_locked(db.execute(
            "UPDATE companion_devices SET require_webauthn_t2 = ?1",
            [value],
        ));
    }

    check_push_boundaries(&db)?;
    assert_check(db.execute("UPDATE companion_devices SET revoke_reason = 'desktop'", []));
    assert_eq!(
        db.execute(
            "UPDATE companion_devices SET revoked_at = 2, revoke_reason = 'desktop'",
            [],
        )?,
        1
    );

    check_relay(&db)?;
    check_budget_version(&db)?;
    Ok(())
}

fn check_relay(db: &Connection) -> TestResult {
    let enabled: bool = db.query_row(
        "SELECT relay_enabled FROM companion_settings WHERE id = 1",
        [],
        |row| row.get(0),
    )?;
    assert!(!enabled);
    let url = "wss://relay.example.com";
    let set = |kind: Option<&str>, url: Option<&str>, consent: Option<i64>| {
        db.execute(
            "UPDATE companion_settings SET relay_enabled = 1, relay_kind = ?1,
                relay_url = ?2, relay_consented_at = ?3 WHERE id = 1",
            params![kind, url, consent],
        )
    };
    assert_check(set(None, Some(url), Some(1)));
    assert_check(set(Some("official"), None, Some(1)));
    assert_check(set(Some("official"), Some(url), None));
    assert_eq!(set(Some("official"), Some(url), Some(1))?, 1);
    Ok(())
}

fn check_push_boundaries(db: &Connection) -> TestResult {
    db.execute(
        "INSERT INTO companion_push_subscriptions
            (id, device_id, endpoint, p256dh, auth_secret, created_at)
         VALUES ('push', 'demo-phone-1', 'https://push.example.com/example', ?1, ?2, 1)",
        params!["A".repeat(86), "B".repeat(22)],
    )?;
    for (column, min, max) in [("p256dh", 86, 88), ("auth_secret", 22, 24)] {
        let sql = format!("UPDATE companion_push_subscriptions SET {column} = ?1");
        for len in [min - 1, min, max, max + 1] {
            let result = db.execute(&sql, ["A".repeat(len)]);
            if (min..=max).contains(&len) {
                assert_eq!(result?, 1);
            } else {
                assert_check(result);
            }
        }
    }
    Ok(())
}

fn check_budget_version(db: &Connection) -> TestResult {
    db.execute_batch(
        "INSERT INTO projects (id, name, root_path, created_at) VALUES ('p', 'demo-api', 'demo-api', 1);
         INSERT INTO sessions (id, project_id, title, status, created_at, updated_at)
            VALUES ('s', 'p', 'demo-api', 'done', 1, 2);
         INSERT INTO turns (id, session_id, seq, user_prompt, created_at)
            VALUES ('t', 's', 1, 'example', 1);
         INSERT INTO orchestration_runs (id, project_id, session_id, turn_id, state, route_mode,
            execution_mode, review_json, aliases_revision, created_at, updated_at, ended_at)
            VALUES ('r', 'p', 's', 't', 'completed', 'auto', 'sandbox', '{}', 'example', 1, 2, 2);",
    )?;
    let set = "UPDATE orchestration_runs SET budget_json = ?1 WHERE id = 'r'";
    assert_check(db.execute(set, [r#"{"v":2,"maxTokens":0}"#]));
    assert_eq!(db.execute(set, [r#"{"v":1,"maxTokens":0}"#])?, 1);
    Ok(())
}

fn assert_check(result: rusqlite::Result<usize>) {
    assert!(matches!(
        result,
        Err(error) if error.sqlite_error().is_some_and(|e| e.extended_code == ffi::SQLITE_CONSTRAINT_CHECK)
    ));
}

fn assert_locked(result: rusqlite::Result<usize>) {
    let Err(rusqlite::Error::SqliteFailure(code, message)) = result else {
        panic!("expected the companion WebAuthn trigger to abort");
    };
    assert_eq!(code.extended_code, ffi::SQLITE_CONSTRAINT_TRIGGER);
    assert_eq!(
        message.as_deref(),
        Some("require_webauthn_t2 is locked on in M2")
    );
}
