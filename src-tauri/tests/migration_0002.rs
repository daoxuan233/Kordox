#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]
#[path = "../../tools/test_support/mod.rs"]
mod test_support;
use test_support::AssertValue as _;

use std::{fs, path::Path};

use arrangement_studio::{
    error::ErrorCode, ipc::dto::WriteIsolationMode, paths::AppPaths,
    sandbox::LEGACY_ISO_REF_NAMESPACE, storage::Storage,
};
use rusqlite::{ffi, params, Connection, OpenFlags};
use rusqlite_migration::{Migrations, M};
use sha2::{Digest, Sha256};

const M1: &str = include_str!("../../crates/arr-kernel/migrations/0001_init.sql");
const M2: &str = include_str!("../../crates/arr-kernel/migrations/0002_m2_orchestration.sql");
const BACKUP: &str = "arrangement.db.pre-0002.bak";
const M1_USAGE: &str = "SELECT id FROM tool_events WHERE shape_type = 'tool' AND title = 'Usage'
    AND target IS NULL AND detail_text IS NULL AND duration_ms IS NULL
    AND usage_raw_json IS NOT NULL AND json_valid(usage_raw_json) ORDER BY id";

fn paths(dir: &Path) -> AppPaths {
    AppPaths {
        db_path: dir.join("arrangement.db"),
        data_dir: dir.to_owned(),
        log_dir: dir.join("log"),
        config_dir: dir.join("config"),
        aliases_path: dir.join("config/aliases.json"),
        temp_dir: dir.join("temp"),
        sandbox_work_dir: dir.join("sandbox-work"),
    }
}

fn version(db: &Connection) -> u32 {
    db.pragma_query_value(None, "user_version", |row| row.get(0))
        .assert_value()
}

fn strings(db: &Connection, sql: &str) -> Vec<String> {
    db.prepare(sql)
        .assert_value()
        .query_map([], |row| row.get(0))
        .assert_value()
        .collect::<rusqlite::Result<_>>()
        .assert_value()
}

fn count(db: &Connection, sql: &str) -> usize {
    usize::try_from(
        db.query_row(sql, [], |row| row.get::<_, i64>(0))
            .assert_value(),
    )
    .assert_value()
}

fn assert_latest(db: &Connection) {
    assert_eq!(version(db), 14);
    assert!(!db
        .prepare("PRAGMA foreign_key_check")
        .assert_value()
        .exists([])
        .assert_value());
}

#[tokio::test]
async fn m2_upgrade_preserves_runs_and_defaults_write_isolation() {
    let dir = tempfile::tempdir().assert_value();
    let paths = paths(dir.path());
    let mut db = Connection::open(&paths.db_path).assert_value();
    Migrations::from_slice(&[M::up(M1), M::up(M2)])
        .to_latest(&mut db)
        .assert_value();
    db.execute_batch(
        r#"INSERT INTO projects (id,name,root_path,created_at) VALUES ('p','project','root',0);
           INSERT INTO sessions (id,project_id,title,status,created_at,updated_at)
                 VALUES ('s','p','session','done',0,0);
           INSERT INTO turns (id,session_id,seq,user_prompt,created_at) VALUES ('t','s',1,'legacy',0);
           INSERT INTO orchestration_runs (id,project_id,session_id,turn_id,state,route_mode,
                 execution_mode,review_json,aliases_revision,created_at,updated_at,ended_at)
                 VALUES ('r','p','s','t','completed','auto','sandbox',
                         '{"master":true,"r1":true,"r2":true,"r3":true,"r3Limit":2}','rev',0,0,1);
           INSERT INTO app_settings (key,value_json,updated_at) VALUES ('drawerWidth','456',0);"#,
    )
    .assert_value();
    let storage = Storage::init(&paths).assert_value();
    assert_latest(&db);
    let run = storage.get_run_view("r").await.assert_value();
    assert_eq!(run.write_isolation, WriteIsolationMode::WriteLock);
    let settings = storage.settings_get().await.assert_value();
    assert_eq!(settings.drawer_width, 456);
    assert_eq!(settings.write_isolation, WriteIsolationMode::WriteLock);
    for table in ["project_worktrees", "sandbox_merges"] {
        assert_eq!(count(&db, &format!("SELECT count(*) FROM {table}")), 0);
    }
}

fn fixture(path: &Path) -> Connection {
    let mut db = Connection::open(path).assert_value();
    db.execute_batch(
        "PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;",
    )
    .assert_value();
    Migrations::from_slice(&[M::up(M1)])
        .to_latest(&mut db)
        .assert_value();
    let tx = db.transaction().assert_value();
    tx.execute_batch(
        "INSERT INTO projects (id, name, root_path, created_at) VALUES ('p', 'Fixture', '/fixture', 0);
         INSERT INTO sessions (id, project_id, title, status, created_at, updated_at)
         VALUES ('session', 'p', 'Fixture', 'done', 0, 1);",
    )
    .assert_value();
    for n in 1..=36 {
        let span = format!("s{n}");
        let turn = format!("t{n}");
        let raw = b"stdout\n\xff";
        let sha = hex::encode(Sha256::digest(raw));
        tx.execute(
            "INSERT INTO turns (id, session_id, seq, user_prompt, reply_text, reply_span_id, created_at)
             VALUES (?1, 'session', ?2, 'prompt', 'reply', ?3, 0)",
            params![turn, n, span],
        )
        .assert_value();
        tx.execute(
            "INSERT INTO execution_spans (id, session_id, turn_id, role, provider, executable,
             model_alias, cli_model, effort, exec_node, runner, aliases_revision, state, queued_at,
             dispatched_at, started_at, ended_at, transcript_lines, transcript_sha256)
             VALUES (?1, 'session', ?2, 'controller', 'openai', 'codex', 'sol', 'fixture',
             'high', 'local', 'local', 'm1', 'done', 0, 1, 2, 3, 4, ?3)",
            params![span, turn, sha],
        )
        .assert_value();
        tx.execute(
            "INSERT INTO agent_transcripts VALUES
             (?1, 0, 'meta', 'launch', NULL, 0, 0), (?1, 1, 'stdout', 'stdout', NULL, 0, 1),
             (?1, 2, 'stderr', 'not hashed', NULL, 0, 2), (?1, 3, 'stdout', '', X'FF', 1, 3)",
            [&span],
        )
        .assert_value();
        tx.execute(
            "INSERT INTO tool_events (id, span_id, shape_type, title, target, duration_ms,
             usage_raw_json, occurred_at) VALUES (?1, ?2, 'tool', 'Usage', 'tool target', 0, ?3, 2)",
            params![format!("tool-{n}"), span, r#"{"cached":12}"#],
        )
        .assert_value();
        if n % 3 == 0 {
            // M1 complete_span stores one such row, with no target, detail or duration.
            tx.execute(
                "INSERT INTO tool_events (id, span_id, shape_type, title, tokens_in, tokens_out,
                 usage_raw_json, source_seq, occurred_at) VALUES (?1, ?2, 'tool', 'Usage', 21, 4, ?3, 3, 3)",
                params![format!("usage-{n}"), span, r#"{"cached":12}"#],
            )
            .assert_value();
        }
    }
    tx.execute_batch(
        "INSERT INTO tool_events (id, span_id, shape_type, title, usage_raw_json, occurred_at) VALUES
         ('bad-json', 's1', 'tool', 'Usage', 'broken', 2),
         ('no-json', 's1', 'tool', 'Usage', NULL, 2),
         ('file-usage', 's1', 'file', 'Usage', '{}', 2),
         ('other-title', 's1', 'tool', 'usage', '{}', 2);
         INSERT INTO tool_events (id, span_id, shape_type, title, usage_raw_json, duration_ms, detail_text, occurred_at)
         VALUES ('has-duration', 's2', 'tool', 'Usage', '{}', 0, NULL, 2),
                ('has-detail', 's2', 'tool', 'Usage', '{}', NULL, '', 2);",
    )
    .assert_value();
    tx.commit().assert_value();
    db
}

#[derive(Debug, PartialEq, Eq)]
struct M1Audit {
    spans: usize,
    transcript_rows: Vec<String>,
    shas: Vec<(String, String, String)>,
    tool_ids: Vec<String>,
    legacy_ids: Vec<String>,
}

fn audit(db: &Connection) -> M1Audit {
    let mut spans = db
        .prepare("SELECT id, transcript_sha256 FROM execution_spans WHERE transcript_sha256 IS NOT NULL ORDER BY id")
        .assert_value();
    let mut stdout = db
        .prepare("SELECT line, raw_bytes FROM agent_transcripts WHERE span_id=?1 AND stream='stdout' ORDER BY seq")
        .assert_value();
    let shas = spans
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .assert_value()
        .map(|item| {
            let (id, saved) = item.assert_value();
            let mut sha = Sha256::new();
            let mut rows = stdout.query([&id]).assert_value();
            while let Some(row) = rows.next().assert_value() {
                match row.get::<_, Option<Vec<u8>>>(1).assert_value() {
                    Some(bytes) => sha.update(bytes),
                    None => {
                        sha.update(row.get::<_, String>(0).assert_value().as_bytes());
                        sha.update(b"\n");
                    }
                }
            }
            (id, saved, hex::encode(sha.finalize()))
        })
        .collect();
    M1Audit {
        spans: count(db, "SELECT count(*) FROM execution_spans"),
        transcript_rows: strings(
            db,
            "SELECT json_array(span_id, seq, stream, line, quote(raw_bytes), lossy_utf8, received_at)
             FROM agent_transcripts ORDER BY span_id, seq",
        ),
        shas,
        tool_ids: strings(db, "SELECT id FROM tool_events ORDER BY id"),
        legacy_ids: strings(db, M1_USAGE),
    }
}

fn assert_upgrade(paths: &AppPaths, before: &M1Audit) {
    let backup = paths.data_dir.join(BACKUP);
    assert!(!backup.exists());
    assert_eq!(before.spans, 36);
    assert!(!before.shas.is_empty());
    for (id, stored, recomputed) in &before.shas {
        assert_eq!(stored, recomputed, "M1 stdout SHA for {id}");
    }

    drop(Storage::init(paths).assert_value());
    let backup_bytes = fs::read(&backup).assert_value();
    let rollback_db =
        Connection::open_with_flags(&backup, OpenFlags::SQLITE_OPEN_READ_ONLY).assert_value();
    assert_eq!(version(&rollback_db), 1);
    assert_eq!(&audit(&rollback_db), before);
    drop(rollback_db);

    let db = Connection::open(&paths.db_path).assert_value();
    assert_latest(&db);
    assert_eq!(&audit(&db), before);
    assert_eq!(
        strings(&db, "SELECT legacy_tool_event_id FROM span_usage WHERE origin='m1_tool_event' ORDER BY legacy_tool_event_id"),
        before.legacy_ids,
    );
    assert_eq!(
        count(&db, "SELECT count(*) FROM v_tool_events"),
        before.tool_ids.len() - before.legacy_ids.len(),
    );
    assert_eq!(
        count(&db, "SELECT count(*) FROM v_tool_events v JOIN span_usage u ON v.id = u.legacy_tool_event_id"),
        0,
    );
    println!(
        "user_version=14 foreign_key_check=0 spans={} tool_events={} span_usage={} v_tool_events={} transcripts={} equal_sha256={} backup_version=1",
        before.spans, before.tool_ids.len(), before.legacy_ids.len(),
        before.tool_ids.len() - before.legacy_ids.len(), before.transcript_rows.len(), before.shas.len(),
    );

    drop(Storage::init(paths).assert_value());
    assert_eq!(fs::read(backup).assert_value(), backup_bytes);
}

#[test]
fn empty_database_migrates_without_backup() {
    let dir = tempfile::tempdir().assert_value();
    let paths = paths(dir.path());
    let _storage = Storage::init(&paths).assert_value();
    assert!(!paths.data_dir.join("arrangement.db.pre-0008.bak").exists());
    assert!(!paths.data_dir.join("arrangement.db.pre-0009.bak").exists());
    let db = Connection::open(&paths.db_path).assert_value();
    assert_latest(&db);
    assert!(!dir.path().join(BACKUP).exists());
    for table in [
        "orchestration_runs",
        "task_cards",
        "orchestration_steps",
        "decisions",
        "review_rounds",
        "span_usage",
        "sandbox_outputs",
        "legacy_isolation_refs",
        "v_tool_events",
    ] {
        assert_eq!(count(&db, &format!("SELECT count(*) FROM {table}")), 0);
    }
    println!("empty: user_version=14 foreign_key_check=0 M2 tables=8 view=1 backup=absent");
}

#[test]
fn m1_wal_fixture_upgrades_with_exact_usage_backfill_and_standalone_backup() {
    let dir = tempfile::tempdir().assert_value();
    let paths = paths(dir.path());
    let m1 = fixture(&paths.db_path);
    assert_eq!(version(&m1), 1);
    assert!(
        fs::metadata(dir.path().join("arrangement.db-wal"))
            .assert_value()
            .len()
            > 0
    );
    let before = audit(&m1);
    assert_eq!(before.legacy_ids.len(), 12);
    assert_eq!(before.tool_ids.len(), 54);
    assert_upgrade(&paths, &before);

    let db = Connection::open(&paths.db_path).assert_value();
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM span_usage WHERE tokens_in=21 AND tokens_out=4
                    AND tokens_cached=12 AND source_seq=3 AND occurred_at=3
                    AND json_extract(usage_raw_json, '$.cached')=12"
        ),
        12,
    );
}

#[test]
#[ignore = "requires the isolated M1 desktop acceptance database in M2_M1_DESKTOP_DB"]
fn m1_desktop_acceptance_copy() {
    let source = std::env::var_os("M2_M1_DESKTOP_DB").assert_value();
    let dir = tempfile::tempdir().assert_value();
    let paths = paths(dir.path());
    let src = Connection::open_with_flags(source, OpenFlags::SQLITE_OPEN_READ_ONLY).assert_value();
    assert_eq!(version(&src), 1);
    let before = audit(&src);
    src.execute("VACUUM INTO ?1", [paths.db_path.to_str().assert_value()])
        .assert_value();
    assert_upgrade(&paths, &before);
}

#[test]
fn invalid_backfill_rolls_back_and_retry_preserves_existing_backup() {
    let dir = tempfile::tempdir().assert_value();
    let paths = paths(dir.path());
    let db = fixture(&paths.db_path);
    db.execute(
        "UPDATE tool_events SET usage_raw_json = '{\"cached\":-1}' WHERE id = 'usage-3'",
        [],
    )
    .assert_value();
    let error = Storage::init(&paths).err().assert_value();
    assert_eq!(error.code, ErrorCode::DbError);
    assert_eq!(version(&db), 1);
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM sqlite_schema WHERE name = 'orchestration_runs'"
        ),
        0
    );
    let backup = dir.path().join(BACKUP);
    let saved = fs::read(&backup).assert_value();
    db.execute(
        "UPDATE tool_events SET usage_raw_json = '{}' WHERE id = 'usage-3'",
        [],
    )
    .assert_value();
    drop(Storage::init(&paths).assert_value());
    assert_latest(&db);
    assert_eq!(fs::read(backup).assert_value(), saved);
}

#[test]
fn every_m2_check_rejects_invalid_values_and_pending_decisions_are_unique() {
    let dir = tempfile::tempdir().assert_value();
    let paths = paths(dir.path());
    drop(fixture(&paths.db_path));
    let _storage = Storage::init(&paths).assert_value();
    let db = Connection::open(&paths.db_path).assert_value();
    db.execute_batch(
        "PRAGMA foreign_keys = ON;
         INSERT INTO orchestration_runs (id, project_id, session_id, turn_id, state, route_mode,
             execution_mode, review_json, aliases_revision, created_at, updated_at)
         VALUES ('run', 'p', 'session', 't1', 'planning', 'auto', 'sandbox', '{}', 'm2', 0, 0);
         INSERT INTO task_cards (id, run_id, card_key, seq, title, goal, write_scope_json,
             acceptance_json, stage, r3_limit, created_at, updated_at)
         VALUES ('card', 'run', 'TC-01', 1, 'title', 'goal', '[]', '[]', 'issued', 2, 0, 0);
         INSERT INTO orchestration_steps (id, run_id, seq, phase, kind, role, task_card_id,
             span_id, state, created_at)
         VALUES ('step', 'run', 1, 'execution', 'execution', 'codex', 'card', 's1', 'done', 0);
         INSERT INTO decisions (id, run_id, kind, state, title, context_json, options_json, created_at)
         VALUES ('decision', 'run', 'step_failure', 'pending', 'title', '{}', '[]', 0);
         INSERT INTO review_rounds (id, run_id, gate, round, reviewer_role, reviewer_step_id, created_at)
         VALUES ('review', 'run', 'r2', 1, 'claude', 'step', 0);
         INSERT INTO sandbox_outputs (id, run_id, task_card_id, step_id, attempt, rel_path,
             change_kind, in_scope, sha256, bytes, stored_rel, created_at)
         VALUES ('output', 'run', 'card', 'step', 1, 'src/new.txt', 'added', 1, NULL, 0, NULL, 0);",
    )
    .assert_value();
    db.execute(
        "INSERT INTO legacy_isolation_refs (project_id, ref_name, base_sha, origin, state,
             created_at, updated_at)
         VALUES ('p', ?1, hex(zeroblob(20)), 'recorded', 'held', 0, 0);",
        [format!("{LEGACY_ISO_REF_NAMESPACE}s1")],
    )
    .assert_value();

    let groups: &[(&str, &[&str])] = &[
        (
            "orchestration_runs",
            &[
                "state = 'bogus'",
                "resume_state = 'completed'",
                "route_mode = 'bogus'",
                "execution_mode = 'bogus'",
                "triage_level = 'l1'",
                "triage_score_x10 = 101",
                "triage_band = 'bogus'",
                "triage_reasons_json = 'bad'",
                "route_json = 'bad'",
                "pins_json = 'bad'",
                "review_json = 'bad'",
                "replan_count = 2",
                "state = 'completed'",
                "state = 'awaiting_decision'",
            ],
        ),
        (
            "task_cards",
            &[
                "card_key = 'TC-1'",
                "seq = 0",
                "revision = 0",
                "write_scope_json = 'bad'",
                "acceptance_json = 'bad'",
                "depends_on_json = 'bad'",
                "effort_hint = 'bogus'",
                "stage = 'bogus'",
                "r2_result = 'bogus'",
                "exec_state = 'bogus'",
                "attempts = -1",
                "r3_limit = 3",
                "r3_extra_rounds = 3",
            ],
        ),
        (
            "orchestration_steps",
            &[
                "seq = 0",
                "phase = 'bogus'",
                "kind = 'bogus'",
                "role = 'bogus'",
                "round = -1",
                "attempt = 0",
                "state = 'bogus'",
                "output_json = 'bad'",
                "state = 'skipped'",
                "kind = 'execution', task_card_id = NULL",
            ],
        ),
        (
            "decisions",
            &[
                "kind = 'bogus'",
                "state = 'bogus'",
                "context_json = 'bad'",
                "options_json = 'bad'",
                "choice = 'bogus'",
                "choice_json = 'bad'",
                "note = replace(hex(zeroblob(1001)), '00', 'ab')",
                "actor = 'bogus'",
                "state = 'resolved'",
                "kind = 'r3_fuse'",
            ],
        ),
        (
            "review_rounds",
            &[
                "gate = 'bogus'",
                "round = 0",
                "reviewer_role = 'bogus'",
                "verdict = 'bogus'",
                "points_json = 'bad'",
                "gate = 'r1'",
                "gate = 'r3'",
            ],
        ),
        (
            "span_usage",
            &[
                "tokens_in = -1",
                "tokens_out = -1",
                "tokens_cached = -1",
                "usage_raw_json = 'bad'",
                "origin = 'bogus'",
            ],
        ),
        (
            "sandbox_outputs",
            &[
                "attempt = 0",
                "rel_path = '../escape'",
                "change_kind = 'bogus'",
                "in_scope = 2",
                "sha256 = 'short'",
                "bytes = -1",
            ],
        ),
        (
            "legacy_isolation_refs",
            &[
                "ref_name = 'refs/heads/main'",
                "base_sha = 'short'",
                "origin = 'bogus'",
                "state = 'bogus'",
            ],
        ),
    ];
    let mut checked = 0;
    for &(table, cases) in groups {
        for change in cases {
            assert_rejected(
                &db,
                &format!("UPDATE {table} SET {change}"),
                ffi::SQLITE_CONSTRAINT_CHECK,
            );
            checked += 1;
        }
    }
    assert_eq!(checked, M2.matches("CHECK (").count());
    for path in [
        "''",
        "'/absolute'",
        "'C:drive'",
        "char(92) || 'windows'",
        "hex(zeroblob(257))",
    ] {
        assert_rejected(
            &db,
            &format!("UPDATE sandbox_outputs SET rel_path = {path}"),
            ffi::SQLITE_CONSTRAINT_CHECK,
        );
    }
    assert_rejected(
        &db,
        "INSERT INTO decisions (id, run_id, kind, state, title, context_json, options_json, created_at)
         VALUES ('second', 'run', 'step_failure', 'pending', 'title', '{}', '[]', 0)",
        ffi::SQLITE_CONSTRAINT_UNIQUE,
    );
    assert_latest(&db);
    println!("DDL rejects {checked} CHECK violations, 5 additional path violations and duplicate pending decision");
}

fn assert_rejected(db: &Connection, sql: &str, expected_code: i32) {
    let error = db.execute(sql, []).err().assert_value_with(sql);
    assert_eq!(
        error.sqlite_error().assert_value().extended_code,
        expected_code,
        "{sql}: {error}"
    );
}

#[test]
fn duplicate_legacy_usage_keeps_latest_with_id_as_tiebreaker() {
    let dir = tempfile::tempdir().assert_value();
    let paths = paths(dir.path());
    let db = fixture(&paths.db_path);
    db.execute_batch(
        "INSERT INTO tool_events (id, span_id, shape_type, title, usage_raw_json, occurred_at)
         VALUES ('zz-older', 's3', 'tool', 'Usage', '{}', 2),
                ('aa-newer', 's3', 'tool', 'Usage', '{}', 4),
                ('zz-newer', 's3', 'tool', 'Usage', '{\"cached\":\"12\"}', 4);",
    )
    .assert_value();
    drop(Storage::init(&paths).assert_value());
    assert_latest(&db);
    assert_eq!(
        strings(&db, "SELECT legacy_tool_event_id FROM span_usage WHERE span_id = 's3' AND tokens_cached IS NULL"),
        ["zz-newer"],
    );
    assert_eq!(
        strings(
            &db,
            "SELECT id FROM v_tool_events WHERE span_id = 's3' ORDER BY id"
        ),
        ["aa-newer", "tool-3", "usage-3", "zz-older"],
    );
}
