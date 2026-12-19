use rusqlite::{ffi, types::Value, Connection};
use rusqlite_migration::{Migrations, M};

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

#[derive(Debug, PartialEq, Eq)]
struct Column {
    ordinal: i64,
    name: String,
    data_type: String,
    not_null: bool,
    default: Option<String>,
    primary_key: i64,
    hidden: i64,
}

struct DecisionShape {
    columns: Vec<Column>,
    indexes: Vec<(String, String)>,
    ddl: String,
    rows: Vec<Vec<Value>>,
}

fn shape(db: &Connection) -> rusqlite::Result<DecisionShape> {
    let columns = db
        .prepare("PRAGMA table_xinfo(decisions)")?
        .query_map([], |row| {
            Ok(Column {
                ordinal: row.get(0)?,
                name: row.get(1)?,
                data_type: row.get(2)?,
                not_null: row.get(3)?,
                default: row.get(4)?,
                primary_key: row.get(5)?,
                hidden: row.get(6)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    let indexes = db
        .prepare(
            "SELECT name, sql FROM sqlite_master WHERE tbl_name = 'decisions'
             AND type = 'index' AND sql IS NOT NULL ORDER BY name",
        )?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let ddl = db.query_row(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'decisions'",
        [],
        |row| row.get(0),
    )?;
    let mut stmt = db.prepare("SELECT * FROM decisions ORDER BY id")?;
    let column_count = stmt.column_count();
    let rows = stmt
        .query_map([], |row| {
            (0..column_count)
                .map(|col| row.get(col))
                .collect::<rusqlite::Result<Vec<Value>>>()
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(DecisionShape {
        columns,
        indexes,
        ddl,
        rows,
    })
}

#[test]
fn decisions_rebuild_preserves_v12_columns_indexes_checks_and_values() -> TestResult {
    let mut db = Connection::open_in_memory()?;
    let migrations = [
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
        M::up(include_str!("../migrations/0012_v12_m2_companion.sql")).foreign_key_check(),
        M::up(include_str!("../migrations/0013_v12_m3_unified_dag.sql")).foreign_key_check(),
    ];
    db.pragma_update(None, "foreign_keys", false)?;
    Migrations::from_slice(&migrations[..12]).to_latest(&mut db)?;
    db.pragma_update(None, "foreign_keys", true)?;
    seed_decisions(&db)?;
    let before = shape(&db)?;
    db.pragma_update(None, "foreign_keys", false)?;
    Migrations::from_slice(&migrations).to_latest(&mut db)?;
    db.pragma_update(None, "foreign_keys", true)?;
    let after = shape(&db)?;

    assert_eq!(before.columns, after.columns);
    assert_eq!(before.indexes.len(), 4);
    assert!(before.indexes.iter().any(|(name, sql)| {
        name == "idx_decisions_queued"
            && sql == "CREATE INDEX idx_decisions_queued ON decisions(run_id) WHERE queued = 1"
    }));
    assert_eq!(before.indexes, after.indexes);
    assert_eq!(before.rows.len(), 2);
    assert_eq!(before.rows, after.rows);

    let last_check = "CHECK (kind <> 'budget_exceeded' OR task_card_id IS NULL)";
    let expected = before.ddl
        .replace(", -- shape kept verbatim", ",")
        .replace(
            "'budget_exceeded')),",
            "'budget_exceeded',\n                        'capacity_exhausted', 'recovery_diverged', 'sandbox_unavailable')), -- [M3]",
        )
        .replace(
            "'raise_budget')),",
            "'raise_budget',\n                        'wait_and_resume', 'run_weak_isolation', 'unlimited_this_run')), -- [M3]",
        )
        .replace(
            last_check,
            &format!("{last_check},\n    CHECK (kind <> 'recovery_diverged' OR (task_card_id IS NULL AND step_id IS NULL)) -- [M3]"),
        );
    assert_eq!(
        expected.replace("\r\n", "\n"),
        after.ddl.replace("\r\n", "\n")
    );
    let reference: String = db.query_row(
        "SELECT authorized_by_decision_id FROM review_rounds WHERE id = 'review'",
        [],
        |row| row.get(0),
    )?;
    assert_eq!(reference, "resolved");
    assert!(!db.prepare("PRAGMA foreign_key_check")?.exists([])?);

    assert_check(db.execute(
        "INSERT INTO decisions (id, run_id, kind, state, title, context_json, options_json, created_at, queued)
         VALUES ('bad-queue', 'r', 'plan_invalid', 'pending', 'example', '{}', '[]', 3, 1)",
        [],
    ));
    for (card, step) in [(Some("card"), None), (None, Some("step"))] {
        assert_check(db.execute(
            "INSERT INTO decisions (id, run_id, kind, state, task_card_id, step_id,
                title, context_json, options_json, created_at)
             VALUES ('bad-recovery', 'r', 'recovery_diverged', 'pending', ?1, ?2, 'example', '{}', '[]', 3)",
            rusqlite::params![card, step],
        ));
    }
    let inbound: Vec<(String, String, String)> = db
        .prepare(
            "SELECT m.name, f.[from], f.[to]
         FROM sqlite_master m JOIN pragma_foreign_key_list(m.name) f
         WHERE m.type = 'table' AND f.[table] = 'decisions'",
        )?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
        .collect::<rusqlite::Result<_>>()?;
    assert_eq!(
        inbound,
        [(
            "review_rounds".into(),
            "authorized_by_decision_id".into(),
            "id".into()
        )]
    );
    assert!(matches!(
        db.execute("DELETE FROM decisions WHERE id = 'resolved'", []),
        Err(error) if error.sqlite_error().is_some_and(|e| e.extended_code == ffi::SQLITE_CONSTRAINT_FOREIGNKEY)
    ));
    Ok(())
}

fn assert_check(result: rusqlite::Result<usize>) {
    assert!(matches!(
        result,
        Err(error) if error.sqlite_error().is_some_and(|e| e.extended_code == ffi::SQLITE_CONSTRAINT_CHECK)
    ));
}

fn seed_decisions(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "INSERT INTO projects (id, name, root_path, created_at) VALUES ('p', 'demo-api', 'demo-api', 1);
         INSERT INTO sessions (id, project_id, title, status, created_at, updated_at)
            VALUES ('s', 'p', 'demo-api', 'done', 1, 2);
         INSERT INTO turns (id, session_id, seq, user_prompt, created_at)
            VALUES ('t', 's', 1, 'example', 1);
         INSERT INTO orchestration_runs (id, project_id, session_id, turn_id, state, route_mode,
            execution_mode, review_json, aliases_revision, created_at, updated_at, ended_at)
            VALUES ('r', 'p', 's', 't', 'completed', 'auto', 'sandbox', '{}', 'example', 1, 2, 2);
         INSERT INTO task_cards (id, run_id, card_key, seq, title, goal, write_scope_json,
            acceptance_json, stage, r3_limit, created_at, updated_at)
            VALUES ('card', 'r', 'TC-01', 1, 'example', 'example', '[]', '[]', 'issued', 2, 1, 2);
         INSERT INTO execution_spans (id, session_id, turn_id, role, provider, executable, model_alias,
            cli_model, effort, exec_node, runner, aliases_revision, state, queued_at, ended_at)
            VALUES ('span', 's', 't', 'controller', 'example', 'demo-cli', 'example', 'example',
                'medium', 'local', 'local', 'example', 'done', 1, 2);
         INSERT INTO orchestration_steps (id, run_id, seq, phase, kind, role, span_id, state, created_at)
            VALUES ('step', 'r', 1, 'assign_tasks', 'r2_review', 'controller', 'span', 'done', 1);
         INSERT INTO decisions (id, run_id, kind, state, task_card_id, step_id, anchor_span_id,
            title, context_json, options_json, choice, choice_json, note, actor, created_at,
            resolved_at, rev, actor_device_id, actor_channel, request_id, actor_sig)
            VALUES ('resolved', 'r', 'r3_fuse', 'resolved', 'card', 'step', 'span',
                'demo-api', '{\"n\":1}', '[\"example\"]', 'accept_current', '{\"n\":2}', 'example',
                'user', 1, 2, 3, 'demo-phone-1', 'companion_direct', 'example-request', 'example');
         INSERT INTO decisions (id, run_id, kind, state, title, context_json, options_json, created_at, queued)
            VALUES ('queued', 'r', 'plan_invalid', 'superseded', 'example', '{}', '[]', 2, 1);
         INSERT INTO review_rounds (id, run_id, gate, round, reviewer_role, reviewer_step_id,
            authorized_by_decision_id, created_at)
            VALUES ('review', 'r', 'r2', 1, 'controller', 'step', 'resolved', 2);",
    )
}
