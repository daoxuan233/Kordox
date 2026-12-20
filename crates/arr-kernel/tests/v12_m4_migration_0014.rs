//! MT4-1..9: production upgrade, SQL invariants, and run-local cleanup.
use arr_kernel::{
    error::ErrorCode,
    ipc::dto::{DecisionChoiceKind as Choice, DecisionKind as Kind},
    paths::AppPaths,
    storage::{
        repo::{
            contracts, decisions::DecisionActor, evidence, m4_cleanup, memory, merge_queue, race,
            run_event_blobs,
        },
        Storage,
    },
};
use rusqlite::{ffi, params, types::Value, Connection};
use rusqlite_migration::{Migrations, M};

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error>>;
const M4: &str = include_str!("../migrations/0014_v12_m4_k1_k2_memory.sql");

const V13: &[M<'static>] = &[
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

fn paths(dir: &tempfile::TempDir) -> AppPaths {
    AppPaths {
        data_dir: dir.path().into(),
        db_path: dir.path().join("db"),
        log_dir: dir.path().join("log"),
        config_dir: dir.path().join("config"),
        aliases_path: dir.path().join("aliases.json"),
        temp_dir: dir.path().join("temp"),
        sandbox_work_dir: dir.path().join("work"),
    }
}

fn connect(paths: &AppPaths) -> TestResult<Connection> {
    let db = Connection::open(&paths.db_path)?;
    db.pragma_update(None, "foreign_keys", true)?;
    Ok(db)
}

fn v13(paths: &AppPaths) -> TestResult<Connection> {
    let mut db = Connection::open(&paths.db_path)?;
    db.pragma_update(None, "foreign_keys", false)?;
    Migrations::from_slice(V13).to_latest(&mut db)?;
    db.pragma_update(None, "foreign_keys", true)?;
    assert_eq!(scalar(&db, "PRAGMA user_version")?, 13);
    Ok(db)
}

fn scalar(db: &Connection, sql: &str) -> rusqlite::Result<i64> {
    db.query_row(sql, [], |r| r.get(0))
}

fn rows(db: &Connection, sql: &str) -> rusqlite::Result<Vec<Vec<Value>>> {
    let mut stmt = db.prepare(sql)?;
    let n = stmt.column_count();
    let result = stmt.query_map([], |r| (0..n).map(|i| r.get(i)).collect())?;
    result.collect()
}

fn names(db: &Connection, sql: &str) -> rusqlite::Result<Vec<String>> {
    let mut stmt = db.prepare(sql)?;
    let result = stmt.query_map([], |r| r.get(0))?;
    result.collect()
}

fn clean(db: &Connection) -> TestResult {
    assert_eq!(scalar(db, "PRAGMA foreign_keys")?, 1);
    assert_eq!(scalar(db, "PRAGMA defer_foreign_keys")?, 0);
    assert!(rows(db, "PRAGMA foreign_key_check")?.is_empty());
    Ok(())
}

#[track_caller]
fn rejected(db: &Connection, sql: &str, code: i32) {
    let result = db.execute(sql, []);
    assert_eq!(
        result
            .as_ref()
            .err()
            .and_then(|e| e.sqlite_error())
            .map(|e| e.extended_code),
        Some(code),
        "{sql}: {result:?}"
    );
}

fn reject_changes(db: &Connection, table: &str, changes: &[&str]) {
    for change in changes {
        rejected(
            db,
            &format!("UPDATE {table} SET {change}"),
            ffi::SQLITE_CONSTRAINT_CHECK,
        );
    }
}

#[test]
fn mt4_1_empty_database_has_all_rowid_tables_and_batch_link() -> TestResult {
    let dir = tempfile::tempdir()?;
    let paths = paths(&dir);
    let _storage = Storage::init(&paths)?;
    let db = connect(&paths)?;
    assert_eq!(scalar(&db, "PRAGMA user_version")?, 14);
    clean(&db)?;
    assert!(!M4.to_ascii_uppercase().contains("WITHOUT ROWID"));
    for table in [
        "merge_queues",
        "merge_queue_batches",
        "merge_queue_entries",
        "merge_queue_bisections",
        "merge_queue_checks",
        "evidence_bundles",
        "contract_deltas",
        "contract_notices",
        "race_schedules",
        "race_schedule_fires",
        "race_entries",
        "race_reports",
        "model_race_stats",
        "repo_memory_captures",
        "repo_memory_candidates",
        "repo_memory_items",
        "repo_memory_hits",
    ] {
        assert_eq!(
            db.query_row(
                "SELECT wr FROM pragma_table_list WHERE name=?1",
                [table],
                |r| r.get::<_, i64>(0)
            )?,
            0,
            "{table}"
        );
    }
    assert_eq!(
        scalar(
            &db,
            "SELECT count(*) FROM pragma_foreign_key_list('sandbox_merges')
                     WHERE [from]='queue_batch_id' AND [table]='merge_queue_batches' AND [to]='id'"
        )?,
        1
    );
    Ok(())
}

const RUNS: &str = r#"
    INSERT INTO projects (id, name, root_path, created_at) VALUES ('p','test','root',1);
    INSERT INTO sessions (id, project_id, title, status, created_at, updated_at)
        VALUES ('s','p','test','done',1,2);
    INSERT INTO turns (id, session_id, seq, user_prompt, created_at)
        VALUES ('t1','s',1,'one',1), ('t2','s',2,'two',1), ('t3','s',3,'three',1);
    INSERT INTO orchestration_runs (id, project_id, session_id, turn_id, state, route_mode,
        execution_mode, review_json, aliases_revision, created_at, updated_at, ended_at)
        SELECT 'r'||seq,'p','s',id,'completed','auto','sandbox','{}','fixture',1,2,2 FROM turns;
    INSERT INTO task_cards (id, run_id, card_key, seq, title, goal, write_scope_json,
        acceptance_json, stage, r3_limit, created_at, updated_at)
        SELECT 'c'||seq,'r'||seq,'TC-01',1,'test','test','[]','[]','issued',2,1,2 FROM turns;
    INSERT INTO card_worktrees (id, run_id, task_card_id, attempt, path, base_sha,
        harvest_sha, state, created_at, updated_at)
        SELECT 'w'||seq,'r'||seq,'c'||seq,1,'path'||seq,hex(zeroblob(20)),hex(zeroblob(20)),
            'harvested',1,2 FROM turns;
"#;

const OLD_DECISIONS: &str = r#"
    INSERT INTO execution_spans (id, session_id, turn_id, role, provider, executable, model_alias,
        cli_model, effort, exec_node, runner, aliases_revision, state, queued_at, ended_at)
        VALUES ('span','s','t1','controller','test','demo-cli','test','test',
                'medium','local','local','test','done',1,2);
    INSERT INTO orchestration_steps (id,run_id,seq,phase,kind,role,span_id,state,created_at)
        VALUES ('step','r1',1,'assign_tasks','r2_review','controller','span','done',1);
    INSERT INTO decisions (id,run_id,kind,state,task_card_id,step_id,anchor_span_id,
        title,context_json,options_json,choice,choice_json,note,actor,created_at,
        resolved_at,rev,actor_device_id,actor_channel,request_id,actor_sig)
        VALUES ('weak','r1','sandbox_unavailable','resolved','c1','step','span',
            'test','"prior"','[]','run_weak_isolation','{"v":1}','review','user',
            1,2,3,'device','companion_direct','request-1','signature');
    INSERT INTO decisions (id,run_id,kind,state,title,context_json,options_json,choice,
        created_at,resolved_at,queued,request_id) VALUES
        ('wait','r1','capacity_exhausted','resolved','wait','"wait"','[]','wait_and_resume',1,2,0,NULL),
        ('budget','r1','budget_exceeded','resolved','budget','{}','[]','unlimited_this_run',1,2,0,NULL),
        ('queued','r1','plan_invalid','superseded','queued','"queued"','[]',NULL,1,NULL,1,NULL),
        ('pending','r1','recovery_diverged','pending','pending','"pending"','[]',NULL,1,NULL,0,'request-2');
    INSERT INTO review_rounds (id,run_id,gate,round,reviewer_role,reviewer_step_id,
        authorized_by_decision_id,created_at)
        VALUES ('review','r1','r2',1,'controller','step','weak',2);
"#;

const INBOUND: &str = "SELECT m.name || '.' || f.[from] || '->' || f.[to]
    FROM sqlite_master m JOIN pragma_foreign_key_list(m.name) f
    WHERE m.type='table' AND f.[table]='decisions' ORDER BY m.name";
const INDEXES: &str = "SELECT name,sql FROM sqlite_master WHERE type='index'
    AND tbl_name='decisions' AND sql IS NOT NULL ORDER BY name";
const DECISIONS: &str = "SELECT * FROM decisions ORDER BY id";
const DDL: &str = "SELECT sql FROM sqlite_master WHERE type='table' AND name='decisions'";

#[test]
fn mt4_2_preserves_snapshot_and_only_extends_decision_constraints() -> TestResult {
    let dir = tempfile::tempdir()?;
    let paths = paths(&dir);
    let mut db = v13(&paths)?;
    db.execute_batch(RUNS)?;
    db.execute_batch(OLD_DECISIONS)?;
    let tx = db.transaction()?;
    run_event_blobs::put(&tx, "r2", BODY)?;
    tx.commit()?;
    db.execute_batch(AUDIT)?;
    clean(&db)?;

    let columns = rows(&db, "PRAGMA table_xinfo(decisions)")?;
    let indexes = rows(&db, INDEXES)?;
    let decisions = rows(&db, DECISIONS)?;
    let reviews = rows(&db, "SELECT * FROM review_rounds")?;
    let audit = rows(&db, "SELECT * FROM approval_audit")?;
    let blobs = rows(&db, "SELECT * FROM run_event_blobs")?;
    let outgoing = rows(&db, "PRAGMA foreign_key_list(decisions)")?;
    assert_eq!(columns.len(), 22);
    assert_eq!(decisions.len(), 5);
    assert_eq!(reviews.len(), 1);
    assert_eq!(
        names(&db, INDEXES)?,
        [
            "idx_decisions_queued",
            "idx_decisions_run",
            "ux_decisions_one_pending",
            "ux_decisions_request_id",
        ]
    );
    assert_eq!(
        names(
            &db,
            "SELECT [from] FROM pragma_foreign_key_list('decisions') ORDER BY [from]"
        )?,
        ["anchor_span_id", "run_id", "step_id", "task_card_id"]
    );
    assert_eq!(
        names(&db, INBOUND)?,
        ["review_rounds.authorized_by_decision_id->id"]
    );

    // include_str! preserves checkout line endings, but the extensions below use LF.
    let decision_ddl = || {
        db.query_row(DDL, [], |r| {
            Ok(r.get::<_, String>(0)?.replace("\r\n", "\n"))
        })
    };
    let mut expected = decision_ddl()?;
    for (anchor, replacement) in [
        (
            "'sandbox_unavailable')), -- [M3]",
            "'sandbox_unavailable',\n                        'merge_conflict', 'contract_drift', 'race_inconclusive')), -- [M4]",
        ),
        (
            "'unlimited_this_run')), -- [M3]",
            "'unlimited_this_run',\n                        'mediate', 'eject_card', 'requeue_with_notice', 'accept_drift',\n                        'pick_winner')), -- [M4]",
        ),
        (
            "step_id IS NULL)) -- [M3]",
            "step_id IS NULL)),\n    CHECK (kind NOT IN ('merge_conflict', 'contract_drift') OR task_card_id IS NOT NULL), -- [M4]\n    CHECK (kind <> 'race_inconclusive' OR task_card_id IS NULL) -- [M4]",
        ),
    ] {
        assert_eq!(expected.matches(anchor).count(), 1);
        expected = expected.replace(anchor, replacement);
    }

    let _storage = Storage::init(&paths)?;
    assert_eq!(scalar(&db, "PRAGMA user_version")?, 14);
    assert_eq!(decision_ddl()?, expected);
    assert_eq!(rows(&db, "PRAGMA table_xinfo(decisions)")?, columns);
    assert_eq!(rows(&db, INDEXES)?, indexes);
    assert_eq!(rows(&db, DECISIONS)?, decisions);
    assert_eq!(rows(&db, "SELECT * FROM review_rounds")?, reviews);
    assert_eq!(rows(&db, "SELECT * FROM approval_audit")?, audit);
    assert_eq!(rows(&db, "SELECT * FROM run_event_blobs")?, blobs);
    assert_eq!(rows(&db, "PRAGMA foreign_key_list(decisions)")?, outgoing);
    assert_eq!(
        names(&db, INBOUND)?,
        [
            "contract_notices.decision_id->id",
            "merge_queue_bisections.decision_id->id",
            "merge_queue_entries.decision_id->id",
            "repo_memory_captures.decision_id->id",
            "review_rounds.authorized_by_decision_id->id",
        ]
    );
    rejected(
        &db,
        "UPDATE decisions SET state='pending',queued=0 WHERE id='queued'",
        ffi::SQLITE_CONSTRAINT_UNIQUE,
    );
    clean(&db)
}

#[test]
fn mt4_7_unrelated_ddl_is_byte_identical() -> TestResult {
    let dir = tempfile::tempdir()?;
    let paths = paths(&dir);
    let db = v13(&paths)?;
    let query = "SELECT name,sql FROM sqlite_master WHERE type='table' AND name IN
                 ('companion_outbox','task_cards','orchestration_runs') ORDER BY name";
    let before = rows(&db, query)?;
    assert_eq!(before.len(), 3);
    let _storage = Storage::init(&paths)?;
    assert_eq!(rows(&db, query)?, before);
    Ok(())
}

#[test]
fn mt4_9_attach_requires_latest_and_reopen_is_idempotent() -> TestResult {
    let dir = tempfile::tempdir()?;
    let paths = paths(&dir);
    let db = v13(&paths)?;
    assert!(Storage::attach(&paths.db_path).is_err());
    drop(Storage::init(&paths)?);
    drop(Storage::attach(&paths.db_path)?);
    drop(Storage::init(&paths)?);
    assert_eq!(scalar(&db, "PRAGMA user_version")?, 14);
    clean(&db)
}

#[tokio::test]
async fn mt4_3_repository_enforces_kind_choice_pairs_and_round_trips_values() -> TestResult {
    let dir = tempfile::tempdir()?;
    let paths = paths(&dir);
    let storage = Storage::init(&paths)?;
    let db = connect(&paths)?;
    db.execute_batch(RUNS)?;
    let cases: &[(Kind, &str, Option<&str>, &[Choice])] = &[
        (
            Kind::MergeConflict,
            "merge_conflict",
            Some("c1"),
            &[Choice::Mediate, Choice::EjectCard, Choice::Stop],
        ),
        (
            Kind::ContractDrift,
            "contract_drift",
            Some("c1"),
            &[Choice::RequeueWithNotice, Choice::AcceptDrift, Choice::Stop],
        ),
        (
            Kind::RaceInconclusive,
            "race_inconclusive",
            None,
            &[Choice::PickWinner, Choice::Stop],
        ),
        (
            Kind::PlanInvalid,
            "plan_invalid",
            None,
            &[Choice::RetryStep, Choice::Stop],
        ),
    ];
    for &(kind, wire, card, allowed) in cases {
        let options = allowed
            .iter()
            .map(|choice| {
                serde_json::json!({
                    "choice": choice,
                    "label": "opt",
                    "recommended": false,
                    "requiresConfirm": false,
                })
            })
            .collect::<Vec<_>>();
        let options_json = serde_json::to_string(&options)?;
        for &choice in allowed {
            let id = format!("{wire}-{choice:?}");
            db.execute(
                r#"INSERT INTO decisions (id,run_id,kind,state,task_card_id,title,context_json,options_json,created_at)
                   VALUES (?1,'r1',?2,'pending',?3,'test','"context"',?4,1)"#,
                params![id, wire, card, options_json],
            )?;
            for wrong in [
                Choice::Mediate,
                Choice::EjectCard,
                Choice::RequeueWithNotice,
                Choice::AcceptDrift,
                Choice::PickWinner,
                Choice::RetryStep,
            ] {
                if allowed.contains(&wrong) {
                    continue;
                }
                let result = storage
                    .resolve_decision(&id, 0, wrong, None, None, DecisionActor::User)
                    .await;
                assert!(
                    matches!(result, Err(e) if e.code == ErrorCode::InvalidArgument),
                    "{kind:?} accepted {wrong:?}"
                );
            }
            // Rejections must not consume the pending decision or its revision.
            let record = storage
                .resolve_decision(&id, 0, choice, None, None, DecisionActor::User)
                .await?;
            assert_eq!(record.view.kind, kind);
            assert_eq!(record.view.choice, Some(choice));
            let stored: String =
                db.query_row("SELECT choice FROM decisions WHERE id=?1", [&id], |r| {
                    r.get(0)
                })?;
            assert_eq!(serde_json::to_value(choice)?, stored);
        }
    }
    for (kind, card) in [
        ("unknown_kind", "NULL"),
        ("merge_conflict", "NULL"),
        ("contract_drift", "NULL"),
        ("race_inconclusive", "'c1'"),
    ] {
        rejected(&db, &format!(
            "INSERT INTO decisions (id,run_id,kind,state,task_card_id,title,context_json,options_json,created_at)
             VALUES ('bad','r1','{kind}','pending',{card},'test','{{}}','[]',1)"
        ), ffi::SQLITE_CONSTRAINT_CHECK);
    }
    reject_changes(&db, "decisions", &["choice='unknown_choice'"]);
    clean(&db)
}

fn seeded(paths: &AppPaths) -> TestResult<Connection> {
    drop(Storage::init(paths)?);
    let db = connect(paths)?;
    db.execute_batch(RUNS)?;
    Ok(db)
}

const QUEUE: &str = r#"
    INSERT INTO merge_queues (id,project_id,target_key,target_path,base_commit,state,created_at,updated_at)
        VALUES ('q','p','root','root',hex(zeroblob(20)),'active',1,2);
    INSERT INTO merge_queue_batches (id,queue_id,first_seq,last_seq,base_commit,integration_commit,
        batch_digest,files_json,shadow_ref,state,created_at,applied_at)
        VALUES ('batch','q',1,2,hex(zeroblob(20)),hex(zeroblob(20)),hex(zeroblob(32)),
                '[]','refs/kordox/shadows/pre-merge/batch','applied',1,2);
    INSERT INTO merge_queue_entries (id,queue_id,seq,run_id,task_card_id,attempt,card_worktree_id,
        base_sha,harvest_sha,integration_commit,contract_epoch,source,state,batch_id,created_at,updated_at)
        SELECT 'e'||seq,'q',seq,'r'||seq,'c'||seq,1,'w'||seq,hex(zeroblob(20)),hex(zeroblob(20)),
               hex(zeroblob(20)),0,'card','applied','batch',1,2 FROM turns WHERE seq<=2;
"#;

#[test]
fn mt4_4_bisection_limits_window_and_mediation() -> TestResult {
    let dir = tempfile::tempdir()?;
    let db = seeded(&paths(&dir))?;
    db.execute_batch(QUEUE)?;
    db.execute_batch(
        "INSERT INTO merge_queue_bisections (id,queue_id,trigger_entry_id,anchor_commit,prefix_len,
             candidate_ids_json,max_probes,state,created_at)
         VALUES ('split','q','e1',hex(zeroblob(20)),0,'[1]',2,'running',1);",
    )?;
    for k in 1_u32..=16 {
        let probes = 2 * k.next_power_of_two().ilog2() + 2;
        let ids = serde_json::to_string(&(1..=k).collect::<Vec<_>>())?;
        assert_eq!(db.execute(
            "UPDATE merge_queue_bisections SET candidate_ids_json=?1,max_probes=?2,prefix_len=?3",
            params![ids, probes, 16-k],
        )?, 1);
        for wrong in [probes - 1, probes + 1] {
            rejected(
                &db,
                &format!("UPDATE merge_queue_bisections SET max_probes={wrong}"),
                ffi::SQLITE_CONSTRAINT_CHECK,
            );
        }
        reject_changes(
            &db,
            "merge_queue_bisections",
            &["probes_used=max_probes+1", "prefix_len=prefix_len+1"],
        );
    }
    reject_changes(
        &db,
        "merge_queue_bisections",
        &[
            "anchor_commit='short'",
            "candidate_ids_json='{}'",
            "candidate_ids_json='[]'",
            "probes_json='{}'",
            "fallback='unknown'",
            "fallback_probes=-1",
            "result='unknown',state='located',culprit_entry_id='e1'",
            "state='unknown',result='inconclusive'",
            "probes_used=-1",
            "prefix_len=-1",
            "partner_entry_id='e2'",
            "result='pair',state='located',culprit_entry_id='e1'",
            "result='self',state='located'",
            "result='inconclusive'",
            "state='located'",
            "fallback='serial'",
            "fallback_probes=1",
            "state='located',result='self',culprit_entry_id='e1',fallback='serial'",
        ],
    );
    db.execute_batch(
        "UPDATE merge_queue_bisections SET candidate_ids_json='[1,2]',max_probes=4,
         fallback='serial',fallback_probes=2,result='inconclusive',state='inconclusive';",
    )?;
    reject_changes(&db, "merge_queue_bisections", &["fallback_probes=3"]);
    reject_changes(
        &db,
        "merge_queue_entries",
        &[
            "id=''",
            "seq=0",
            "attempt=0",
            "base_sha='short'",
            "harvest_sha='short'",
            "integration_commit='short'",
            "contract_epoch=-1",
            "source='unknown'",
            "state='unknown',batch_id=NULL",
            "conflict_json='{'",
            "integration_pos=1",
            "state='integrating',batch_id=NULL",
            "state='queued',batch_id=NULL,integration_pos=1",
            "state='verifying',batch_id=NULL,integration_pos=17",
            "state='batched',integration_pos=0",
            "batch_id=NULL",
            "integration_commit=NULL",
        ],
    );
    db.execute_batch(
        "UPDATE merge_queue_entries SET state='verifying',batch_id=NULL,integration_pos=seq;",
    )?;
    rejected(&db,
        "INSERT INTO merge_queue_entries (id,queue_id,seq,run_id,task_card_id,attempt,card_worktree_id,
         base_sha,harvest_sha,contract_epoch,source,state,created_at,updated_at)
         VALUES ('missing','q',3,'r3','c3',1,'w3',hex(zeroblob(20)),hex(zeroblob(20)),0,
                 'mediation','queued',1,2)", ffi::SQLITE_CONSTRAINT_TRIGGER);
    reject_changes(
        &db,
        "merge_queues",
        &[
            "id=''",
            "target_key='other'",
            "target_key='wt:other'",
            "state='paused'",
            "target_path=''",
            "base_commit='short'",
            "head_commit='short'",
            "green_commit='short'",
            "verified_commit='short'",
            "contract_epoch=-1",
            "state='unknown'",
            "state='paused',pause_reason='unknown'",
        ],
    );
    reject_changes(
        &db,
        "merge_queue_batches",
        &[
            "id=''",
            "first_seq=0",
            "last_seq=0",
            "base_commit='short'",
            "integration_commit='short'",
            "batch_digest='short'",
            "out_of_scope=2",
            "target_head_before='unknown'",
            "target_state_before='short'",
            "shadow_ref='invalid'",
            "state='unknown',applied_at=NULL",
            "idempotency_key='short'",
            "actor_channel='unknown'",
            "receipt_json='{'",
            "applied_at=NULL",
            "shadow_ref=NULL",
            "rolled_back_at=3",
            "files_json='{'",
        ],
    );
    clean(&db)
}

const BODY: &[u8] = br#"{"cards":["c1","c2"]}"#;
const BUNDLE: &str = "INSERT INTO evidence_bundles
    (id,anchor_run_id,batch_id,schema_version,sha256,bytes,mutation_state,created_at)
    VALUES ('bundle','r2','batch',1,?1,?2,?3,2)";

fn seal(db: &mut Connection) -> TestResult<String> {
    let tx = db.transaction()?;
    let sha = run_event_blobs::put(&tx, "r2", BODY)?;
    tx.execute(BUNDLE, params![sha, BODY.len() as i64, "disabled"])?;
    tx.commit()?;
    Ok(sha)
}

#[test]
fn mt4_5_evidence_requires_blob_and_is_immutable() -> TestResult {
    let dir = tempfile::tempdir()?;
    let mut db = seeded(&paths(&dir))?;
    db.execute_batch(QUEUE)?;
    let insert = |mutation| {
        db.execute(BUNDLE, params!["a".repeat(64), BODY.len() as i64, mutation])
            .err()
            .and_then(|e| e.sqlite_error().map(|sql| sql.extended_code))
    };
    assert_eq!(insert("disabled"), Some(ffi::SQLITE_CONSTRAINT_FOREIGNKEY));
    assert_eq!(insert("enabled"), Some(ffi::SQLITE_CONSTRAINT_CHECK));
    for values in [
        "'',1,hex(zeroblob(32)),2,0",
        "'bundle',2,hex(zeroblob(32)),2,0",
        "'bundle',1,'short',2,0",
        "'bundle',1,hex(zeroblob(32)),1,0",
        "'bundle',1,hex(zeroblob(32)),8388609,0",
        "'bundle',1,hex(zeroblob(32)),2,2",
    ] {
        rejected(
            &db,
            &format!(
                "INSERT INTO evidence_bundles
                (id,schema_version,sha256,bytes,adversarial,anchor_run_id,batch_id,created_at)
                VALUES ({values},'r2','batch',2)"
            ),
            ffi::SQLITE_CONSTRAINT_CHECK,
        );
    }
    let sha = seal(&mut db)?;
    for sql in [
        "UPDATE evidence_bundles SET created_at=3",
        "DELETE FROM evidence_bundles",
        "DELETE FROM run_event_blobs WHERE run_id='r2'",
    ] {
        rejected(&db, sql, ffi::SQLITE_CONSTRAINT_TRIGGER);
    }
    assert_eq!(
        run_event_blobs::get(&db, "r2", &sha)?.as_deref(),
        Some(BODY)
    );
    clean(&db)
}

const AUDIT: &str = "INSERT INTO approval_audit (seq,action,target_id,tier,actor_kind,
    channel,outcome,prev_hash,entry_hash,occurred_at)
    VALUES (1,'race.schedule.consent','schedule','t2','user','desktop','succeeded',
            hex(zeroblob(32)),lower(hex(zeroblob(32))),1);";

const SCHEDULE: &str = r#"
    INSERT INTO race_schedules (id,project_id,spec_json,days_mask,window_start_min,window_end_min,
        time_zone,budget_v2_json,schedule_digest,consented_digest,consent_audit_seq,state,created_at,updated_at)
        VALUES ('schedule','p','{"seats":["one","two"]}',127,1380,420,'UTC','{"v":2}',
                hex(zeroblob(32)),hex(zeroblob(32)),1,'active',1,2);
    INSERT INTO race_schedule_fires (schedule_id,window_key,schedule_digest,run_id,state,created_at,fired_at)
        VALUES ('schedule','2026-01-01',hex(zeroblob(32)),'r1','fired',1,2);
"#;

#[test]
fn mt4_6_schedule_shapes_consent_and_fire_constraints() -> TestResult {
    let dir = tempfile::tempdir()?;
    let db = seeded(&paths(&dir))?;
    db.execute_batch(SCHEDULE)?;
    reject_changes(
        &db,
        "race_schedules",
        &[
            "id=''",
            "state='unknown'",
            "spec_json='{}'",
            "spec_json='[]'",
            "spec_json='{'",
            r#"spec_json='{"seats":{}}'"#,
            r#"spec_json='{"seats":null}'"#,
            r#"spec_json='{"seats":[1]}'"#,
            r#"spec_json='{"seats":[1,2,3,4,5]}'"#,
            "refresh_json='{}'",
            "budget_v2_json='{}'",
            r#"budget_v2_json='{"v":"2"}'"#,
            "consented_digest=NULL",
            "consented_digest=''",
            "consented_digest=replace(hex(zeroblob(32)),'0','A')",
            "consent_audit_seq=NULL",
            "consented_digest=printf('%064d',1)",
            "schedule_digest=replace(hex(zeroblob(32)),'0','A')",
            "days_mask=0",
            "days_mask=128",
            "window_start_min=1440",
            "window_end_min=-1",
            "window_start_min=window_end_min",
            "time_zone=''",
        ],
    );
    // Isolate the character-set check from active digest equality.
    reject_changes(
        &db,
        "race_schedules",
        &[
            "state='draft',consented_digest=replace(hex(zeroblob(32)),'0','A')",
            "state='draft',consented_digest=replace(hex(zeroblob(32)),'0','g')",
            "state='draft',schedule_digest=replace(hex(zeroblob(32)),'0','G')",
        ],
    );
    reject_changes(
        &db,
        "race_schedule_fires",
        &[
            "schedule_digest='short'",
            "state='unknown',fired_at=NULL",
            "state='claimed'",
            "state='missed',fired_at=NULL",
            "fired_at=NULL",
            "window_key='2026-1-1'",
            "state='skipped_budget',fired_at=NULL",
        ],
    );
    db.execute_batch(
        r#"UPDATE race_schedules SET state='draft',consented_digest=NULL,consent_audit_seq=NULL,
              spec_json='{"seats":[1,2,3,4]}';
           UPDATE race_schedule_fires SET state='missed',run_id=NULL,fired_at=NULL;"#,
    )?;
    clean(&db)
}

const CROSS_RUN: &str = r#"
    INSERT INTO sandbox_merges (id,run_id,task_card_id,attempt,target_path,merged_files_json,created_at,queue_batch_id)
        SELECT 'merge'||seq,run_id,task_card_id,attempt,'root','[]',2,batch_id FROM merge_queue_entries;
    INSERT INTO merge_queue_entries (id,queue_id,seq,run_id,task_card_id,attempt,card_worktree_id,
        base_sha,harvest_sha,contract_epoch,source,supersedes_entry_id,state,decision_id,created_at,updated_at)
        VALUES ('out','q',3,'r1','c1',2,'w1',hex(zeroblob(20)),hex(zeroblob(20)),0,
                'card',NULL,'ejected','weak',1,2),
               ('mediation','q',4,'r3','c3',1,'w3',hex(zeroblob(20)),hex(zeroblob(20)),0,
                'mediation','out','queued',NULL,1,2);
    INSERT INTO merge_queue_bisections (id,queue_id,trigger_entry_id,anchor_commit,prefix_len,
        candidate_ids_json,max_probes,probes_used,result,culprit_entry_id,partner_entry_id,
        decision_id,mediation_run_id,state,created_at)
        VALUES ('pair','q','out',hex(zeroblob(20)),0,'["out","e2"]',4,2,'pair','out','e2',
                'weak','r3','mediating',1);
    INSERT INTO merge_queue_checks (id,queue_id,entry_id,bisection_id,probe_index,integration_commit,
        suite,check_id,state,started_at)
        VALUES ('probe','q',NULL,'pair',0,hex(zeroblob(20)),'profile','check','failed',1),
               ('check','q','e1',NULL,NULL,hex(zeroblob(20)),'profile','check','passed',1);
    INSERT INTO contract_deltas (id,project_id,run_id,task_card_id,attempt,base_sha,harvest_sha,lang,
        path,symbol,kind,change,after_sha256,coverage,created_at)
        VALUES ('delta','p','r1','c1',1,hex(zeroblob(20)),hex(zeroblob(20)),'rust',
                'src/lib.rs','run','fn','added',hex(zeroblob(32)),'full',1);
    INSERT INTO contract_notices (id,delta_id,target_run_id,target_task_card_id,reason,status,created_at,updated_at)
        VALUES ('notice','delta','r2','c2','depends_on','pending',1,2);
    INSERT INTO race_entries (id,run_id,seat_id,node_id,provider,model_family,task_card_id,
        card_worktree_id,queue_entry_id,created_at,updated_at)
        VALUES ('winner','r1','seat','node','provider','family','c1','w1','e1',1,2);
    INSERT INTO race_reports (run_id,winner_entry_id,outcome,valid_tests,flaky_tests,invalid_tests,
        report_json,report_sha256,created_at)
        VALUES ('r1','winner','winner',3,0,0,'{}',hex(zeroblob(32)),2);
    INSERT INTO model_race_stats (id,project_id,path_prefix,provider,model_family,outcome,valid_tests,
        race_run_id,race_entry_id,recorded_at)
        VALUES ('stat','p','src','provider','family','win',3,'r1','winner',2);
    INSERT INTO repo_memory_captures (id,project_id,decision_id,run_id,task_card_id,note_sha256,state,
        created_at,updated_at)
        VALUES ('capture','p','weak','r1','c1',hex(zeroblob(32)),'captured',1,2);
    INSERT INTO repo_memory_candidates (id,capture_id,ordinal,kind,title,rationale,path_prefix,payload_json,
        payload_sha256,validation,resolution,resolved_at,resolved_channel,created_at)
        VALUES ('candidate','capture',1,'soft_rule','rule','reason','src','{}',
                hex(zeroblob(32)),'valid','repo',2,'desktop',1);
    INSERT INTO repo_memory_items (id,project_id,rule_id,candidate_id,kind,scope_prefix,file_path,
        content_sha256,sync_state,state,created_at)
        VALUES ('item','p','R-ABCD','candidate','soft_rule','src','.kordox/rules/R-ABCD.md',
                hex(zeroblob(32)),'pending_sync','active',2);
    INSERT INTO repo_memory_hits (id,item_id,run_id,task_card_id,kind,created_at)
        VALUES ('hit','item','r1','c1','review_citation',2);
"#;

fn cross_run(paths: &AppPaths) -> TestResult<Connection> {
    let mut db = seeded(paths)?;
    db.execute_batch(OLD_DECISIONS)?;
    db.execute_batch(QUEUE)?;
    seal(&mut db)?;
    db.execute_batch(SCHEDULE)?;
    db.execute_batch(CROSS_RUN)?;
    clean(&db)?;
    Ok(db)
}

#[test]
fn mt4_8_cross_run_batch_survives_both_deletions() -> TestResult {
    let dir = tempfile::tempdir()?;
    let mut db = cross_run(&paths(&dir))?;
    let batch = rows(&db, "SELECT * FROM merge_queue_batches")?;
    let entries = merge_queue::batch_entries(&db, "batch")?;
    let r2 = rows(&db, "SELECT * FROM merge_queue_entries WHERE run_id='r2'")?;
    let evidence = rows(&db, "SELECT * FROM evidence_bundles")?;
    let index = evidence::for_batch(&db, "batch")?.ok_or("missing evidence")?;
    assert_eq!(index.anchor_run_id, "r2");
    assert_eq!(batch.len(), 1);
    assert_eq!(entries.len(), 2);
    assert_eq!(r2.len(), 1);
    assert_eq!(contracts::pending_for_card(&db, "c2")?.len(), 1);
    assert_eq!(
        memory::active_rules(&db, "p")?[0].candidate_id.as_deref(),
        Some("candidate")
    );
    let mut fire = race::schedule_fire(&db, "schedule", "2026-01-01")?.ok_or("missing fire")?;
    assert_eq!(fire.run_id.as_deref(), Some("r1"));
    assert_eq!(scalar(&db, "SELECT count(*) FROM merge_queue_checks")?, 2);
    assert_eq!(
        scalar(
            &db,
            "SELECT count(*) FROM model_race_stats
                           WHERE race_run_id='r1' AND race_entry_id='winner'"
        )?,
        1
    );

    m4_cleanup::delete_run(&mut db, "r1")?;
    clean(&db)?;
    for table in [
        "merge_queue_checks",
        "merge_queue_bisections",
        "contract_deltas",
        "contract_notices",
        "race_entries",
        "race_reports",
        "repo_memory_captures",
        "repo_memory_candidates",
        "decisions",
        "review_rounds",
        "orchestration_steps",
    ] {
        assert_eq!(
            scalar(&db, &format!("SELECT count(*) FROM {table}"))?,
            0,
            "{table}"
        );
    }
    for table in [
        "merge_queue_entries",
        "card_worktrees",
        "task_cards",
        "sandbox_merges",
    ] {
        assert_eq!(
            scalar(
                &db,
                &format!("SELECT count(*) FROM {table} WHERE run_id='r1'")
            )?,
            0,
            "{table}"
        );
    }
    assert_eq!(
        names(&db, "SELECT id FROM orchestration_runs ORDER BY id")?,
        ["r2", "r3"]
    );
    assert_eq!(
        names(
            &db,
            "SELECT id FROM merge_queue_entries WHERE supersedes_entry_id IS NULL ORDER BY id"
        )?,
        ["e2", "mediation"]
    );
    assert_eq!(
        names(
            &db,
            "SELECT id FROM model_race_stats WHERE race_run_id IS NULL AND race_entry_id IS NULL"
        )?,
        ["stat"]
    );
    assert_eq!(
        names(&db, "SELECT id FROM repo_memory_hits WHERE run_id IS NULL")?,
        ["hit"]
    );
    let rules = memory::active_rules(&db, "p")?;
    assert_eq!(rules.len(), 1);
    assert_eq!(rules[0].id, "item");
    assert!(rules[0].candidate_id.is_none());
    fire.run_id = None;
    assert_eq!(
        race::schedule_fire(&db, "schedule", "2026-01-01")?,
        Some(fire)
    );
    assert_eq!(rows(&db, "SELECT * FROM merge_queue_batches")?, batch);
    assert_eq!(
        rows(&db, "SELECT * FROM merge_queue_entries WHERE run_id='r2'")?,
        r2
    );
    assert_eq!(rows(&db, "SELECT * FROM evidence_bundles")?, evidence);
    assert_eq!(
        run_event_blobs::get(&db, "r2", &index.sha256)?.as_deref(),
        Some(BODY)
    );
    assert_eq!(
        names(
            &db,
            "SELECT id FROM sandbox_merges WHERE queue_batch_id='batch'"
        )?,
        ["merge2"]
    );
    rejected(
        &db,
        "DELETE FROM evidence_bundles",
        ffi::SQLITE_CONSTRAINT_TRIGGER,
    );

    m4_cleanup::delete_run(&mut db, "r2")?;
    clean(&db)?;
    assert!(evidence::for_batch(&db, "batch")?.is_none());
    assert!(run_event_blobs::get(&db, "r2", &index.sha256)?.is_none());
    assert!(merge_queue::batch_entries(&db, "batch")?.is_empty());
    assert_eq!(rows(&db, "SELECT * FROM merge_queue_batches")?, batch);
    assert_eq!(names(&db, "SELECT id FROM orchestration_runs")?, ["r3"]);
    assert_eq!(
        names(&db, "SELECT id FROM merge_queue_entries")?,
        ["mediation"]
    );
    assert_eq!(scalar(&db, "SELECT count(*) FROM sandbox_merges")?, 0);
    Ok(())
}

#[test]
fn mt4_8_rejected_cleanup_rolls_back_all_dependent_changes() -> TestResult {
    let dir = tempfile::tempdir()?;
    let mut db = cross_run(&paths(&dir))?;
    db.execute_batch(
        "INSERT INTO project_worktrees (run_id,branch,base_sha,created_at)
         VALUES ('r1','branch',hex(zeroblob(20)),1);
         UPDATE merge_queues SET target_key='wt:r1',target_worktree_id='r1';",
    )?;
    let before = rows(&db, DECISIONS)?;
    assert!(m4_cleanup::delete_run(&mut db, "r1").is_err());
    clean(&db)?;
    assert_eq!(rows(&db, DECISIONS)?, before);
    assert_eq!(merge_queue::batch_entries(&db, "batch")?.len(), 2);
    assert_eq!(contracts::pending_for_card(&db, "c2")?.len(), 1);
    db.pragma_update(None, "foreign_keys", false)?;
    assert!(m4_cleanup::delete_run(&mut db, "r2").is_err());
    db.pragma_update(None, "foreign_keys", true)?;
    clean(&db)
}

#[test]
fn mt4_8_append_only_rows_and_capture_transitions() -> TestResult {
    let dir = tempfile::tempdir()?;
    let db = cross_run(&paths(&dir))?;
    for sql in [
        "UPDATE model_race_stats SET outcome='loss'",
        "UPDATE repo_memory_hits SET detail_json='{}'",
        "UPDATE repo_memory_captures SET state='distilling'",
        "UPDATE repo_memory_captures SET state='proposed'",
        "INSERT INTO repo_memory_captures (id,project_id,decision_id,run_id,note_sha256,state,
            created_at,updated_at) VALUES ('bad','p','wait','r1',hex(zeroblob(32)),'distilling',1,2)",
    ] {
        rejected(&db, sql, ffi::SQLITE_CONSTRAINT_TRIGGER);
    }
    db.execute_batch("UPDATE repo_memory_captures SET state='distilling',distill_run_id='r3'")?;
    reject_changes(
        &db,
        "merge_queue_checks",
        &[
            "entry_id=NULL,bisection_id=NULL",
            "probe_index=1",
            "probe_index=-1",
            "integration_commit='short'",
            "suite='unknown'",
            "check_id=''",
            "state='unknown'",
            "duration_ms=-1",
            "log_sha256='short'",
            "log_bytes=-1",
            "excerpt=hex(zeroblob(8193))",
            "sandbox_json='{'",
        ],
    );
    reject_changes(
        &db,
        "contract_deltas",
        &[
            "attempt=0",
            "base_sha='short'",
            "harvest_sha='short'",
            "lang='unknown'",
            "path='../file'",
            "symbol=''",
            "kind='unknown'",
            "change='unknown',before_sha256=hex(zeroblob(32))",
            "change='removed'",
            "change='changed',before_sha256='short'",
            "after_sha256='short'",
            "signature_after=hex(zeroblob(513))",
            "coverage='unknown'",
            "before_sha256=hex(zeroblob(32))",
        ],
    );
    reject_changes(
        &db,
        "contract_notices",
        &[
            "reason='unknown'",
            "status='unknown'",
            "status='drift'",
            "status='delivered'",
        ],
    );
    reject_changes(
        &db,
        "race_entries",
        &[
            "seat_id=''",
            "node_id=''",
            "provider=''",
            "model_family=''",
            "effort='unknown'",
            "harvest_sha='short'",
            "harvest_sha=hex(zeroblob(20)),frozen_tests_sha256='short'",
            "frozen_tests_count=-1",
            "gate_state='unknown'",
            "valid_opponent_tests=-1",
            "rank=0",
            "score_permille=1001",
            "diff_lines=-1",
            "cost_tokens=-1",
            "duration_ms=-1",
            "frozen_tests_sha256=hex(zeroblob(32))",
        ],
    );
    reject_changes(
        &db,
        "race_reports",
        &[
            "outcome='stopped'",
            "outcome='unknown',winner_entry_id=NULL",
            "schedule_id='schedule'",
            "window_ended=2",
            "valid_tests=-1",
            "flaky_tests=-1",
            "invalid_tests=-1",
            "matrix_sha256='short'",
            "report_json='{'",
            "report_sha256='short'",
        ],
    );
    reject_changes(
        &db,
        "repo_memory_captures",
        &[
            "note_sha256='short'",
            "state='unknown'",
            "failure=hex(zeroblob(257))",
        ],
    );
    reject_changes(
        &db,
        "repo_memory_candidates",
        &[
            "ordinal=3",
            "kind='unknown'",
            "title=''",
            "rationale=''",
            "path_prefix='/absolute'",
            "payload_json='{'",
            "payload_sha256='short'",
            "invalid_reason=hex(zeroblob(129))",
            "resolution='unknown'",
            "resolved_channel='system'",
            "request_id='short'",
            "resolved_channel=NULL",
            "resolved_at=NULL",
            "validation='invalid'",
            "validation='invalid',invalid_reason='invalid'",
        ],
    );
    reject_changes(
        &db,
        "repo_memory_items",
        &[
            "rule_id='bad'",
            "kind='unknown'",
            "scope_prefix='../other'",
            "file_path='.kordox/rules/R-..md'",
            "content_sha256='short'",
            "sync_state='unknown'",
            "state='unknown'",
            "hit_count=-1",
            "state='retired'",
            "sync_state='synced'",
            "file_path='other.md'",
            "kind='ast_grep_rule'",
            "kind='regression_test',retire_suggested_at=1",
        ],
    );
    // Append-only tables must be tested at insertion, not via their UPDATE guards.
    for values in [
        "'../other','p','m',NULL,'win',0,1,0",
        "'src','','m',NULL,'win',0,1,0",
        "'src','p','',NULL,'win',0,1,0",
        "'src','p','m','unknown','win',0,1,0",
        "'src','p','m',NULL,'unknown',0,1,0",
        "'src','p','m',NULL,'win',1001,1,0",
        "'src','p','m',NULL,'win',0,-1,0",
        "'src','p','m',NULL,'win',0,1,-1",
    ] {
        rejected(
            &db,
            &format!(
                "INSERT INTO model_race_stats (id,project_id,path_prefix,provider,model_family,
                effort,outcome,score_permille,valid_tests,cost_tokens,recorded_at)
                VALUES ('bad','p',{values},1)"
            ),
            ffi::SQLITE_CONSTRAINT_CHECK,
        );
    }
    for values in ["'unknown','{}'", "'test_failure','{'"] {
        rejected(
            &db,
            &format!(
                "INSERT INTO repo_memory_hits (id,item_id,kind,detail_json,created_at)
                VALUES ('bad','item',{values},1)"
            ),
            ffi::SQLITE_CONSTRAINT_CHECK,
        );
    }
    clean(&db)
}
