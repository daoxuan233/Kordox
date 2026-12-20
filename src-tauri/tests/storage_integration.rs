#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]
#[path = "../../tools/test_support/mod.rs"]
mod test_support;
use test_support::AssertValue as _;

use std::{sync::Arc, time::Instant};

use arrangement_studio::{
    clock::now_utc_ms,
    error::ErrorCode,
    ipc::dto::{
        Effort, ParserCapabilities, ProgramKind, ProjectUpdateReq, RemoteProjectPatch, Role,
        RunnerKind, SessionStatus, SessionUpdateReq, SettingsUpdateReq, ShapeType, SpanState,
        ThemePreference, TranscriptStream, WriteIsolationMode,
    },
    paths::AppPaths,
    runner::contract::RawLine,
    storage::{
        repo::{
            artifacts::Artifact,
            audit_logs::AuditEntry,
            cli_probes::CliProbe,
            spans::{NewSpan, SpanCompletion, SpanRecord},
            tool_events::ToolEvent,
            transcripts::TranscriptEntry,
        },
        Storage,
    },
};
use rusqlite::{ffi, Connection};
use serde_json::json;
use sha2::{Digest, Sha256};
use tempfile::TempDir;
use tokio::sync::Barrier;

fn setup() -> (TempDir, AppPaths, Storage) {
    let root = tempfile::tempdir().assert_value();
    let data_dir = root.path().join("data");
    let paths = AppPaths {
        db_path: data_dir.join("arrangement.db"),
        data_dir,
        log_dir: root.path().join("log"),
        config_dir: root.path().join("config"),
        aliases_path: root.path().join("config/model-aliases.json"),
        temp_dir: root.path().join("temp"),
        sandbox_work_dir: root.path().join("sandbox-work"),
    };
    let storage = Storage::init(&paths).assert_value();
    (root, paths, storage)
}

async fn create_span(storage: &Storage, session_id: &str, runner: RunnerKind) -> SpanRecord {
    let turn = storage
        .append_turn(session_id, "fixture prompt".into(), vec!["notes.md".into()])
        .await
        .assert_value();
    storage
        .create_span(NewSpan {
            slot: None,
            seat: None,
            turn_id: turn.id,
            parent_span_id: None,
            role: Role::Controller,
            provider: "openai".into(),
            executable: "codex".into(),
            model_alias: "sol".into(),
            cli_model: "gpt-6.2-sol".into(),
            effort: Effort::High,
            exec_node: "test-node".into(),
            runner,
            aliases_revision: "fixture-v1".into(),
            parser_caps: ParserCapabilities {
                duration: true,
                ..Default::default()
            },
        })
        .await
        .assert_value()
}

async fn seed_span(storage: &Storage) -> SpanRecord {
    let project = storage
        .create_project("Fixture".into(), "/fixture".into())
        .await
        .assert_value();
    let session = storage
        .create_session(&project.id, "Thread".into())
        .await
        .assert_value();
    create_span(storage, &session.id, RunnerKind::Local).await
}

fn raw(seq: u64, stream: TranscriptStream, bytes: &[u8]) -> TranscriptEntry {
    TranscriptEntry::from_raw(
        seq,
        RawLine {
            stream,
            bytes: bytes.to_vec(),
            received_at: 123,
        },
    )
}

fn count_lines(paths: &AppPaths) -> i64 {
    let conn = Connection::open(&paths.db_path).assert_value();
    conn.query_row("SELECT count(*) FROM agent_transcripts", [], |row| {
        row.get(0)
    })
    .assert_value()
}

#[tokio::test]
async fn wal_foreign_keys_idempotent_migration_and_runner_check() {
    let (_root, paths, storage) = setup();
    let err = storage
        .create_session("missing project", "Orphan".into())
        .await
        .err()
        .assert_value();
    assert_eq!(err.code, ErrorCode::DbError);
    assert!(err
        .message
        .contains(&ffi::SQLITE_CONSTRAINT_FOREIGNKEY.to_string()));
    let span = seed_span(&storage).await;
    let conn = Connection::open(&paths.db_path).assert_value();
    let journal_mode: String = conn
        .pragma_query_value(None, "journal_mode", |row| row.get(0))
        .assert_value();
    assert_eq!(journal_mode, "wal");
    let err = conn
        .execute(
            "UPDATE execution_spans SET runner = '!invalid' WHERE id = ?1",
            [&span.view.id],
        )
        .err()
        .assert_value();
    assert_eq!(
        err.sqlite_error().assert_value().extended_code,
        ffi::SQLITE_CONSTRAINT_CHECK
    );
    assert_eq!(
        conn.execute(
            "UPDATE execution_spans SET runner = 'custom-test' WHERE id = ?1",
            [&span.view.id]
        )
        .assert_value(),
        1
    );
    drop(conn);
    drop(storage);

    for _ in 0..2 {
        let db = Storage::init(&paths).assert_value();
        assert_eq!(db.list_projects(false).await.assert_value().len(), 1);
        assert_eq!(
            db.get_span(&span.view.id)
                .await
                .assert_value()
                .assert_value()
                .view
                .runner,
            RunnerKind::from("custom-test")
        );
        let conn = Connection::open(&paths.db_path).assert_value();
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .assert_value();
        assert_eq!(version, 14);
    }
}

#[tokio::test]
async fn unknown_tool_metrics_are_sql_null_not_zero() {
    let (_root, paths, db) = setup();
    let span = seed_span(&db).await.view;
    let unknown = ToolEvent {
        shape_type: ShapeType::Tool,
        title: "unknown".into(),
        target: None,
        duration_ms: None,
        tokens_in: None,
        tokens_out: None,
        usage_raw: None,
        detail_text: None,
        source_seq: None,
        occurred_at: 1,
    };
    let measured = ToolEvent {
        title: "measured".into(),
        duration_ms: Some(0),
        tokens_in: Some(12),
        tokens_out: Some(0),
        usage_raw: Some(json!({"cached": 3})),
        source_seq: Some(0),
        occurred_at: 2,
        ..unknown.clone()
    };
    db.append_tool_events(&span.id, vec![unknown, measured])
        .await
        .assert_value();
    let events = db.list_tool_events(&span.id).await.assert_value();
    assert_eq!(events.len(), 2);
    let unknown = &events[0].event;
    assert_eq!(
        (unknown.duration_ms, unknown.tokens_in, unknown.tokens_out),
        (None, None, None)
    );
    assert!(unknown.usage_raw.is_none());
    let measured = &events[1].event;
    assert_eq!(
        (
            measured.duration_ms,
            measured.tokens_in,
            measured.tokens_out
        ),
        (Some(0), Some(12), Some(0))
    );
    assert_eq!(measured.usage_raw, Some(json!({"cached": 3})));
    let conn = Connection::open(&paths.db_path).assert_value();
    let all_null: bool = conn
        .query_row(
            "SELECT duration_ms IS NULL AND tokens_in IS NULL AND tokens_out IS NULL
         FROM tool_events WHERE id = ?1",
            [&events[0].id],
            |row| row.get(0),
        )
        .assert_value();
    assert!(all_null);
}

#[tokio::test]
async fn restart_interrupts_active_spans_and_recomputes_only_affected_sessions() {
    let (_root, paths, db) = setup();
    let queued = seed_span(&db).await.view;
    let project_id = db
        .get_session(&queued.session_id)
        .await
        .assert_value()
        .assert_value()
        .summary
        .project_id;
    let remote_session = db
        .create_session(&project_id, "Remote".into())
        .await
        .assert_value();
    let running = create_span(&db, &remote_session.id, RunnerKind::from("test-remote"))
        .await
        .view;
    db.mark_span_dispatched(&running.id).await.assert_value();
    db.set_span_remote(&running.id, "remote-task-1", Some("running"))
        .await
        .assert_value();
    let running = db.mark_span_running(&running.id, None).await.assert_value();
    let waiting = create_span(&db, &remote_session.id, RunnerKind::from("test-remote"))
        .await
        .view;
    db.mark_span_running(&waiting.id, Some(42))
        .await
        .assert_value();
    let waiting = db.mark_span_waiting_user(&waiting.id).await.assert_value();
    let completed_session = db
        .create_session(&project_id, "Completed".into())
        .await
        .assert_value();
    let done = create_span(&db, &completed_session.id, RunnerKind::Local)
        .await
        .view;
    let done = db
        .finish_span(
            &done.id,
            SpanCompletion {
                state: SpanState::Done,
                exit_code: Some(0),
                error_code: None,
                external_approval_only: false,
                error_message: None,
                final_text: Some("ok".into()),
            },
        )
        .await
        .assert_value();
    let done_before = db
        .get_session(&completed_session.id)
        .await
        .assert_value()
        .assert_value()
        .summary;
    drop(db);
    let conn = Connection::open(&paths.db_path).assert_value();
    conn.execute(
        "UPDATE sessions SET updated_at = 1 WHERE id <> ?1",
        [&completed_session.id],
    )
    .assert_value();
    drop(conn);

    let started = now_utc_ms();
    let db = Storage::init(&paths).assert_value();
    let ended = now_utc_ms();
    for old in [&queued, &running.view, &waiting.view] {
        let recovered = db.get_span(&old.id).await.assert_value().assert_value();
        let view = &recovered.view;
        assert_eq!(view.state, SpanState::Interrupted);
        assert_eq!(view.error_code.as_deref(), Some("APP_RESTARTED"));
        assert!((started..=ended).contains(&view.ended_at.assert_value()));
        assert_eq!(view.started_at, old.started_at);
        assert_eq!(view.rev, old.rev + 1);
        assert_eq!(view.remote_job_id, old.remote_job_id);
        assert_eq!(
            view.remote_state.as_deref(),
            old.remote_job_id.as_ref().map(|_| "unknown")
        );
        let session = db
            .get_session(&view.session_id)
            .await
            .assert_value()
            .assert_value()
            .summary;
        assert_eq!(session.status, SessionStatus::Interrupted);
        assert!((started..=ended).contains(&session.updated_at));
        assert_eq!(session.last_error_code.as_deref(), Some("APP_RESTARTED"));
        assert_eq!(session.active_span_count, 0);
    }
    let recovered_running = db
        .get_span(&running.view.id)
        .await
        .assert_value()
        .assert_value();
    assert!(running.dispatched_at.is_some());
    assert_eq!(recovered_running.dispatched_at, running.dispatched_at);
    assert_eq!(recovered_running.last_heartbeat, running.last_heartbeat);
    let done_after = db
        .get_span(&done.view.id)
        .await
        .assert_value()
        .assert_value()
        .view;
    assert_eq!(done_after.state, SpanState::Done);
    assert_eq!(done_after.rev, done.view.rev);
    let finished = db
        .get_session(&completed_session.id)
        .await
        .assert_value()
        .assert_value()
        .summary;
    assert_eq!(finished.status, SessionStatus::Done);
    assert_eq!(finished.updated_at, done_before.updated_at);
    drop(db);
    let db = Storage::init(&paths).assert_value();
    assert_eq!(
        db.get_span(&queued.id)
            .await
            .assert_value()
            .assert_value()
            .view
            .rev,
        queued.rev + 1
    );
}

#[tokio::test]
async fn transcript_hash_uses_exact_stdout_bytes_and_transaction_rolls_back() {
    let (_root, paths, db) = setup();
    let span = seed_span(&db).await.view;
    use TranscriptStream::{Meta, Stderr, Stdout};
    let count = db
        .append_transcript(
            &span.id,
            vec![
                raw(5, Stdout, b"tail"),
                raw(2, Stderr, b"diagnostic\n"),
                raw(1, Stdout, b"first\r\n"),
                raw(0, Meta, b"{}"),
                raw(4, Stdout, b"\n"),
                raw(3, Stdout, b"\xff\r\n"),
            ],
        )
        .await
        .assert_value();
    assert_eq!(count, 6);
    let err = db
        .append_transcript(
            &span.id,
            vec![raw(6, Stdout, b"no\n"), raw(1, Stdout, b"duplicate\n")],
        )
        .await
        .err()
        .assert_value();
    assert_eq!(err.code, ErrorCode::DbError);
    assert_eq!(count_lines(&paths), 6);
    assert_eq!(
        db.get_span(&span.id)
            .await
            .assert_value()
            .assert_value()
            .view
            .transcript_lines,
        6
    );
    let page = db.transcript_page(&span.id, None, 4).await.assert_value();
    assert_eq!(page.lines[0].seq, 0);
    assert_eq!(page.lines[1].text.as_bytes(), b"first\r");
    assert!(!page.lines[1].lossy);
    assert!(page.lines[3].lossy);
    assert_eq!(page.last_seq, 3);
    assert!(!page.eof);
    let page = db
        .transcript_page(&span.id, Some(page.last_seq), 4)
        .await
        .assert_value();
    assert_eq!(page.lines.len(), 2);
    assert_eq!(page.last_seq, 5);
    assert!(page.eof);

    let expected = hex::encode(Sha256::digest(b"first\r\n\xff\r\n\ntail"));
    let completion = db
        .finish_span(
            &span.id,
            SpanCompletion {
                state: SpanState::Done,
                exit_code: Some(0),
                error_code: None,
                external_approval_only: false,
                error_message: None,
                final_text: None,
            },
        )
        .await
        .assert_value();
    assert_eq!(
        completion.view.transcript_sha256.as_deref(),
        Some(expected.as_str())
    );
    let err = db
        .append_transcript(&span.id, vec![raw(6, Stdout, b"late\n")])
        .await
        .err()
        .assert_value();
    assert_eq!(err.code, ErrorCode::RunNotActive);
    drop(db);
    let db = Storage::init(&paths).assert_value();
    assert_eq!(
        db.recompute_transcript_sha(&span.id).await.assert_value(),
        expected
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn eight_producers_write_exactly_eight_thousand_rows() {
    let (_root, paths, db) = setup();
    let span_id = seed_span(&db).await.view.id;
    let barrier = Arc::new(Barrier::new(9));
    let producers: Vec<_> = (0..8)
        .map(|producer| {
            let (db, span_id, barrier) = (db.clone(), span_id.clone(), Arc::clone(&barrier));
            tokio::spawn(async move {
                barrier.wait().await;
                for line in 0..1_000 {
                    let seq = producer * 1_000 + line;
                    db.append_transcript(
                        &span_id,
                        vec![raw(seq, TranscriptStream::Stdout, b"line\n")],
                    )
                    .await
                    .assert_value();
                }
            })
        })
        .collect();
    barrier.wait().await;
    for _ in 0..16 {
        assert!(
            db.transcript_page(&span_id, None, 10)
                .await
                .assert_value()
                .lines
                .len()
                <= 10
        );
    }
    for producer in producers {
        producer.await.assert_value();
    }
    assert_eq!(count_lines(&paths), 8_000);
    assert_eq!(
        db.get_span(&span_id)
            .await
            .assert_value()
            .assert_value()
            .view
            .transcript_lines,
        8_000
    );
}

#[tokio::test]
async fn settings_merge_persist_and_keep_unspecified_fields() {
    let (_root, paths, db) = setup();
    let defaults = serde_json::to_value(db.settings_get().await.assert_value()).assert_value();
    assert_eq!(
        defaults,
        json!({
            "theme": "system", "sidebarCollapsed": false,
            "drawerWidth": 360, "debugDirectTarget": false,
            "features": {
                "astGrep": {"source": "bundled"},
                "evidenceReport": {"enabled": true},
                "routingLearning": {"auto": false, "mode": "suggest", "suggest": true},
            },
            "review": {"master": true, "r1": true, "r2": true, "r3": true, "r3Limit": 2},
            "routeMode": "auto", "routePins": {}, "writeIsolation": "write_lock",
        })
    );
    let theme: SettingsUpdateReq = serde_json::from_value(json!({"theme": "dark"})).assert_value();
    let layout = serde_json::from_value(
        json!({"drawerWidth": 480, "sidebarCollapsed": true, "writeIsolation": "git_worktree"}),
    )
    .assert_value();
    let (theme_result, layout_result) =
        tokio::join!(db.settings_update(theme), db.settings_update(layout));
    assert_eq!(theme_result.assert_value().theme, ThemePreference::Dark);
    assert_eq!(layout_result.assert_value().drawer_width, 480);
    let debug =
        serde_json::from_value(json!({"debugDirectTarget": true, "sidebarCollapsed": false}))
            .assert_value();
    let settings = db.settings_update(debug).await.assert_value();
    assert_eq!(settings.theme, ThemePreference::Dark);
    assert!(!settings.sidebar_collapsed);
    assert!(settings.debug_direct_target);
    assert_eq!(settings.drawer_width, 480);
    assert_eq!(settings.write_isolation, WriteIsolationMode::GitWorktree);
    drop(db);
    let db = Storage::init(&paths).assert_value();
    assert_eq!(
        serde_json::to_value(db.settings_get().await.assert_value()).assert_value(),
        serde_json::to_value(settings).assert_value()
    );
}

#[tokio::test]
async fn repositories_round_trip_project_mapping_reply_artifact_audit_and_probe() {
    let (_root, _paths, db) = setup();
    let span = seed_span(&db).await.view;
    let session = db
        .get_session(&span.session_id)
        .await
        .assert_value()
        .assert_value()
        .summary;
    let mut project_patch = ProjectUpdateReq {
        id: session.project_id.clone(),
        name: None,
        ui_collapsed: Some(true),
        sort_order: Some(-1),
        remote_project_id: RemoteProjectPatch::Set("remote-project".into()),
    };
    let project = db
        .update_project(project_patch.clone())
        .await
        .assert_value();
    assert_eq!(project.remote_project_id.as_deref(), Some("remote-project"));
    project_patch.remote_project_id = RemoteProjectPatch::Unchanged;
    assert!(db
        .update_project(project_patch.clone())
        .await
        .assert_value()
        .remote_project_id
        .is_some());
    project_patch.remote_project_id = RemoteProjectPatch::Clear;
    assert!(db
        .update_project(project_patch)
        .await
        .assert_value()
        .remote_project_id
        .is_none());
    db.set_project_archived(&project.id, true)
        .await
        .assert_value();
    assert!(db.list_projects(false).await.assert_value().is_empty());
    assert!(db
        .get_project_by_root("/fixture")
        .await
        .assert_value()
        .assert_value()
        .archived_at
        .is_some());
    db.set_project_archived(&project.id, false)
        .await
        .assert_value();

    db.set_turn_reply(&span.turn_id, Some("result".into()), Some(span.id.clone()))
        .await
        .assert_value();
    let detail = db.session_detail(&session.id).await.assert_value();
    assert_eq!(detail.turns.len(), 1);
    assert_eq!(detail.turns[0].seq, 1);
    assert_eq!(detail.turns[0].refs, ["notes.md"]);
    assert_eq!(detail.turns[0].spans[0].id, span.id);
    assert_eq!(detail.session.last_reply_preview.as_deref(), Some("result"));
    db.update_session(SessionUpdateReq {
        id: session.id.clone(),
        title: Some("Renamed".into()),
        archived: Some(true),
    })
    .await
    .assert_value();
    assert!(db
        .list_sessions(Some(&project.id), false)
        .await
        .assert_value()
        .is_empty());
    assert_eq!(
        db.list_sessions(Some(&project.id), true)
            .await
            .assert_value()[0]
            .summary
            .title,
        "Renamed"
    );

    let artifact = db
        .record_artifact(Artifact {
            project_id: project.id.clone(),
            session_id: Some(session.id.clone()),
            span_id: Some(span.id),
            rel_path: "notes.md".into(),
            kind: "file".into(),
            sha256: hex::encode(Sha256::digest(b"abc")),
            bytes: 3,
            observed_at: 123,
        })
        .await
        .assert_value();
    assert_eq!(
        db.latest_artifact(&project.id, "notes.md")
            .await
            .assert_value()
            .assert_value()
            .id,
        artifact.id
    );
    assert_eq!(
        db.list_artifacts(&project.id, Some(&session.id))
            .await
            .assert_value()[0]
            .artifact
            .bytes,
        3
    );

    let audit = db
        .append_audit_log(AuditEntry {
            actor: "user".into(),
            action: "project.register".into(),
            subject_type: Some("project".into()),
            subject_id: Some(project.id.clone()),
            payload: Some(json!({"source": "test"})),
        })
        .await
        .assert_value();
    assert_eq!(
        db.list_audit_logs(Some(&project.id), 1)
            .await
            .assert_value()[0]
            .id,
        audit.id
    );
    let probe = db
        .record_cli_probe(CliProbe {
            executable: "test-remote".into(),
            resolved_path: None,
            program_kind: Some(ProgramKind::Other),
            version: None,
            ok: false,
            live: false,
            error_code: Some(ErrorCode::RemoteUnavailable),
            detail: Some(json!({"doctor": {"online": false}})),
            probed_at: 123,
        })
        .await
        .assert_value();
    let latest = db
        .latest_cli_probe("test-remote", Some(false))
        .await
        .assert_value()
        .assert_value();
    assert_eq!(latest.id, probe.id);
    assert_eq!(latest.probe.program_kind, Some(ProgramKind::Other));
    assert_eq!(latest.probe.error_code, Some(ErrorCode::RemoteUnavailable));
    assert_eq!(latest.probe.detail, probe.probe.detail);
    assert!(db
        .latest_cli_probe("test-remote", Some(true))
        .await
        .assert_value()
        .is_none());
}

#[tokio::test]
#[ignore = "release-mode transcript throughput gate"]
async fn storage_perf() {
    let (_root, paths, db) = setup();
    let span_id = seed_span(&db).await.view.id;
    const LINE_COUNT: u64 = 100_000;
    let lines = (0..LINE_COUNT)
        .map(|seq| {
            raw(
                seq,
                TranscriptStream::Stdout,
                b"{\"type\":\"message\",\"text\":\"fixture output\"}\n",
            )
        })
        .collect();
    let start = Instant::now();
    let count = db.append_transcript(&span_id, lines).await.assert_value();
    let elapsed = start.elapsed();
    println!("storage_perf: {count} transcript rows written in {elapsed:.3?}");
    assert_eq!(count, LINE_COUNT);
    assert_eq!(count_lines(&paths), LINE_COUNT as i64);
    assert!(elapsed < std::time::Duration::from_secs(2));
}
