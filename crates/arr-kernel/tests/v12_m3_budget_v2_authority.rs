use arr_kernel::{paths::AppPaths, storage::Storage};
use rusqlite::{ffi, Connection};

#[test]
fn mt3_4_real_v1_upgrade_freezes_original_bytes_after_v2_write_and_restart(
) -> Result<(), Box<dyn std::error::Error>> {
    use arr_kernel::storage::repo::settings::budget::{load, store, Dimension};
    use rusqlite_migration::{Migrations, M};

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
    let migrations = [
        M::up(include_str!("../migrations/0001_init.sql")),
        M::up(include_str!("../migrations/0002_m2_orchestration.sql")),
        M::up(include_str!("../migrations/0003_m4_worktrees.sql")),
        M::up(include_str!(
            "../migrations/0004_v11_policy_cli_workflow.sql"
        )),
        M::up(include_str!("../migrations/0005_open_transport_ids.sql")),
        M::up(include_str!("../migrations/0006_v12_cnp_devices.sql")),
        M::up(include_str!("../migrations/0007_v12_companion_harness.sql")),
        M::up(include_str!("../migrations/0008_v12_m1_harness.sql")),
        M::up(include_str!("../migrations/0009_v12_m1_remote_rename.sql")),
        M::up(include_str!(
            "../migrations/0010_v12_m1_verify_result_metadata.sql"
        )),
        M::up(include_str!(
            "../migrations/0011_v12_m1_verify_workflow.sql"
        )),
        M::up(include_str!("../migrations/0012_v12_m2_companion.sql")),
    ];
    Migrations::from_slice(&migrations).to_latest(&mut db)?;
    let v1 = r#"{ "v":1, "maxTokens":100, "source":"companion", "deviceId":"d", "warnedAt":8, "raised":[] }"#;
    db.execute_batch(
        "INSERT INTO projects(id,name,root_path,created_at) VALUES('p','p','root',1);
         INSERT INTO sessions(id,project_id,title,status,created_at,updated_at) VALUES('s','p','s','done',1,1);
         INSERT INTO turns(id,session_id,seq,user_prompt,created_at) VALUES('t','s',1,'test',1);"
    )?;
    db.execute(
        "INSERT INTO orchestration_runs(id,project_id,session_id,turn_id,state,route_mode,
         execution_mode,review_json,aliases_revision,created_at,updated_at,ended_at,budget_json)
         VALUES('r','p','s','t','completed','auto','sandbox','{}','fixture',1,2,2,?1)",
        [v1],
    )?;
    let before: u32 = db.pragma_query_value(None, "user_version", |r| r.get(0))?;
    assert_eq!(before, 12);
    drop(db);

    let storage = Storage::init(&paths)?;
    let mut db = Connection::open(&paths.db_path)?;
    let version: u32 = db.pragma_query_value(None, "user_version", |r| r.get(0))?;
    assert_eq!(version, 14);
    assert!(!db
        .prepare("SELECT 1 FROM orchestration_runs WHERE budget_v2_json IS NOT NULL")?
        .exists([])?);
    let original = load(&db, "r")?.ok_or("missing upcast")?;
    assert_eq!(original.limits.max_tokens, 100);
    assert_eq!(original.limits.max_cost_micros, 0);
    assert_eq!(original.device_id.as_deref(), Some("d"));
    let tx = db.transaction()?;
    let mut v2 = original;
    v2.raise(Dimension::Tokens, 125, "desktop", 10, 1)?;
    store(&tx, "r", &v2)?;
    tx.commit()?;
    drop(db);
    drop(storage);

    let _restarted = Storage::init(&paths)?;
    let db = Connection::open(&paths.db_path)?;
    assert_eq!(load(&db, "r")?, Some(v2));
    let old: String = db.query_row(
        "SELECT budget_json FROM orchestration_runs WHERE id='r'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(old.as_bytes(), v1.as_bytes());
    Ok(())
}

#[test]
fn v2_only_accepts_its_own_version_and_limits() -> Result<(), Box<dyn std::error::Error>> {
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
    let old_budget = r#"{ "v": 1, "maxTokens": 100, "maxCostMicros": 50 }"#;
    db.execute(
        "UPDATE orchestration_runs SET budget_json = ?1",
        [old_budget],
    )?;

    let update_v2 =
        |value: &str| db.execute("UPDATE orchestration_runs SET budget_v2_json = ?1", [value]);
    let v2 = r#"{"v":2,"maxTokens":0,"maxCostMicros":0}"#;
    for invalid in [
        old_budget,
        "{}",
        r#"{"v":2,"maxTokens":2}"#,
        r#"{"v":2,"maxTokens":-1,"maxCostMicros":0}"#,
        r#"{"v":2,"maxTokens":0,"maxCostMicros":-1}"#,
        r#"{"v":2,"maxTokens":"1","maxCostMicros":0}"#,
    ] {
        assert_check(update_v2(invalid));
    }
    let prefix = r#"{"v":2,"maxTokens":1,"maxCostMicros":1,"note":""#;
    let suffix = "\"}";
    let remaining = 4096 - prefix.len() - suffix.len();
    let budget = format!(
        "{prefix}{}{suffix}{}",
        "\u{e9}".repeat(remaining / 2),
        " ".repeat(remaining % 2)
    );
    assert_eq!(budget.len(), 4096);
    assert_eq!(update_v2(&budget)?, 1);
    assert_check(update_v2(&format!("{budget} ")));
    assert_check(db.execute("UPDATE orchestration_runs SET budget_json = ?1", [v2]));
    assert_check(db.execute("UPDATE orchestration_runs SET engine = 'graph'", []));
    assert_check(db.execute(
        "UPDATE orchestration_runs SET engine = 'other', event_authority = 'primary'",
        [],
    ));
    assert_eq!(
        db.execute(
            "UPDATE orchestration_runs SET engine = 'graph', event_authority = 'primary'",
            [],
        )?,
        1
    );
    assert_check(db.execute(
        "UPDATE orchestration_runs SET event_authority = 'shadow'",
        [],
    ));
    assert_eq!(
        db.query_row(
            "SELECT budget_json FROM orchestration_runs WHERE id = 'r'",
            [],
            |row| row.get::<_, String>(0)
        )?
        .as_bytes(),
        old_budget.as_bytes()
    );
    Ok(())
}

fn assert_check(result: rusqlite::Result<usize>) {
    assert!(matches!(
        result,
        Err(error) if error.sqlite_error().is_some_and(|e| e.extended_code == ffi::SQLITE_CONSTRAINT_CHECK)
    ));
}
