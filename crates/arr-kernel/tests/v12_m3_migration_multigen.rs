use arr_kernel::{paths::AppPaths, storage::Storage};
use rusqlite::Connection;
use rusqlite_migration::{Migrations, M};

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
    ))
    .foreign_key_check(),
    M::up(include_str!(
        "../migrations/0011_v12_m1_verify_workflow.sql"
    ))
    .foreign_key_check(),
    M::up(include_str!("../migrations/0012_v12_m2_companion.sql")).foreign_key_check(),
];

#[test]
fn upgrades_in_flight_legacy_and_dag_runs_from_v11_and_v12(
) -> Result<(), Box<dyn std::error::Error>> {
    let budget = r#"{ "v": 1, "maxTokens": 125, "maxCostMicros": 430 }"#;
    for version in [11_usize, 12] {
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
        assert_eq!(
            db.pragma_query_value(None, "user_version", |row| row.get::<_, u32>(0))?,
            u32::try_from(version)?
        );
        db.execute_batch(
            "INSERT INTO projects (id, name, root_path, created_at) VALUES ('p', 'project', 'root', 1);
             INSERT INTO sessions (id, project_id, title, status, created_at, updated_at)
                VALUES ('s', 'p', 'session', 'running', 1, 1);
             INSERT INTO turns (id, session_id, seq, user_prompt, created_at)
                VALUES ('t1', 's', 1, 'legacy', 1), ('t2', 's', 2, 'dag', 2);
             INSERT INTO orchestration_runs (id, project_id, session_id, turn_id, state, route_mode,
                execution_mode, review_json, aliases_revision, created_at, updated_at, pins_json)
                VALUES ('legacy', 'p', 's', 't1', 'planning', 'auto', 'sandbox', '{}', 'fixture', 1, 1,
                        '{\"_runtime\":{\"version\":1}}'),
                       ('dag', 'p', 's', 't2', 'execution', 'auto', 'sandbox', '{}', 'fixture', 2, 2,
                        '{\"workflow\":{},\"workflowProgress\":{\"version\":1}}');
             INSERT INTO execution_spans (id, session_id, turn_id, role, provider, executable, model_alias,
                cli_model, effort, exec_node, runner, aliases_revision, state, queued_at, ended_at)
                VALUES ('span', 's', 't1', 'controller', 'example', 'demo-cli', 'example', 'example',
                        'medium', 'local', 'local', 'fixture', 'done', 1, 2);",
        )?;
        if version == 12 {
            db.execute(
                "UPDATE orchestration_runs SET budget_json = ?1 WHERE id = 'dag'",
                [budget],
            )?;
            db.execute_batch(
                "UPDATE orchestration_runs SET state = 'awaiting_decision', resume_state = 'execution' WHERE id = 'dag';
                 INSERT INTO decisions (id, run_id, kind, state, title, context_json, options_json, created_at)
                    VALUES ('budget', 'dag', 'budget_exceeded', 'pending', 'budget', '{}', '[]', 2);",
            )?;
        }

        let _storage = Storage::init(&paths)?;
        assert_eq!(
            db.pragma_query_value(None, "user_version", |row| row.get::<_, u32>(0))?,
            14
        );
        let integrity: Vec<String> = db
            .prepare("PRAGMA integrity_check")?
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        assert_eq!(integrity, ["ok"]);
        assert!(!db.prepare("PRAGMA foreign_key_check")?.exists([])?);
        let mut stmt = db.prepare(
            "SELECT id, events_schema, event_authority, engine, budget_v2_json, budget_json, pins_json
             FROM orchestration_runs ORDER BY id",
        )?;
        let mut rows = stmt.query([])?;
        for id in ["dag", "legacy"] {
            let row = rows.next()?.ok_or("missing migrated run")?;
            assert_eq!(row.get::<_, String>(0)?, id);
            assert_eq!(row.get::<_, i64>(1)?, 0);
            assert_eq!(row.get::<_, String>(2)?, "none");
            assert_eq!(row.get::<_, Option<String>>(3)?, None);
            assert_eq!(row.get::<_, Option<String>>(4)?, None);
            let expected_budget = (version == 12 && id == "dag").then_some(budget.as_bytes());
            assert_eq!(
                row.get::<_, Option<String>>(5)?
                    .as_deref()
                    .map(str::as_bytes),
                expected_budget
            );
            let pins: String = row.get(6)?;
            assert_eq!(
                pins,
                if id == "dag" {
                    r#"{"workflow":{},"workflowProgress":{"version":1}}"#
                } else {
                    r#"{"_runtime":{"version":1}}"#
                }
            );
        }
        assert!(rows.next()?.is_none());
        assert!(db
            .prepare(
                "SELECT 1 FROM execution_spans WHERE id = 'span' AND cli_session_ref IS NULL
             AND cli_session_binding_json IS NULL AND resumed_from_span_id IS NULL
             AND failure_class IS NULL AND failure_evidence_json IS NULL
             AND quota_scope IS NULL AND sandbox_json IS NULL",
            )?
            .exists([])?);
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM decisions WHERE id = 'budget' AND state = 'pending'
                 AND kind = 'budget_exceeded'",
                [],
                |row| row.get::<_, u32>(0)
            )?,
            u32::from(version == 12)
        );
    }
    Ok(())
}
