use std::{fs, path::Path};

use arr_kernel::{
    ipc::dto::*,
    paths::AppPaths,
    storage::{
        repo::orchestration::{NewRun, RunPatch},
        Storage,
    },
};
use arrangement_studio::trace_recorder::TraceRecorder;
use serde_json::json;

type Test<T = ()> = Result<T, Box<dyn std::error::Error>>;

async fn fixture(root: &Path) -> Test<(Storage, String, TraceRecorder)> {
    let paths = AppPaths {
        data_dir: root.join("data"),
        db_path: root.join("data/db.sqlite"),
        log_dir: root.join("log"),
        config_dir: root.join("config"),
        aliases_path: root.join("aliases.json"),
        temp_dir: root.join("temp"),
        sandbox_work_dir: root.join("work"),
    };
    let db = Storage::init(&paths)?;
    let project = db.create_project("test".into(), "test".into()).await?.id;
    let recorder = TraceRecorder::new(db.clone(), paths.data_dir);
    Ok((db, project, recorder))
}

async fn start(db: &Storage, project: &str, reason: String) -> Test<OrchestrationRunView> {
    let session = db.create_session(project, "fixture".into()).await?;
    Ok(db
        .create_run(NewRun {
            session_id: session.id,
            user_prompt: "not-a-trace-input".into(),
            refs: vec![],
            mode: RouteMode::Auto,
            execution: ExecutionMode::PlanOnly,
            pins: Default::default(),
            review: Default::default(),
            aliases_revision: "fixture".into(),
            route: vec![],
            triage: Some(TriageView {
                level: TriageLevel::L1,
                band: TriageBand::Clear,
                score_x10: 1,
                reasons: vec![reason],
                llm_reviewed: false,
                llm_span_id: None,
            }),
        })
        .await?
        .view)
}

async fn finish(db: &Storage, mut run: OrchestrationRunView, extra: usize) -> Test {
    for i in 0..=extra {
        run = db
            .apply_transition(
                &run.id,
                run.rev,
                RunPatch {
                    state: (i == extra).then_some(OrchestrationState::Completed),
                    ..Default::default()
                },
                vec![],
                vec![],
                vec![],
                vec![],
            )
            .await?
            .view;
    }
    Ok(())
}

#[tokio::test]
async fn disabled_and_nonterminal_runs_never_create_trace_storage() -> Test {
    let dir = tempfile::tempdir()?;
    let (db, project, recorder) = fixture(dir.path()).await?;
    let run = start(&db, &project, "fixture".into()).await?;
    let id = run.id.clone();
    let entries = || -> std::io::Result<Vec<_>> {
        fs::read_dir(dir.path().join("data"))?
            .map(|e| e.map(|e| e.file_name()))
            .collect()
    };
    let before = entries()?;
    recorder.set_enabled(&project, true).await?;
    recorder.record_run(&project, &id).await?;
    recorder.set_enabled(&project, false).await?;
    finish(&db, run, 0).await?;
    recorder.record_run(&project, &id).await?;
    assert_eq!(entries()?, before);
    assert!(!dir.path().join("data/traces").exists());
    Ok(())
}

#[tokio::test]
async fn paged_events_are_redacted_and_published_once_with_installation_aliases() -> Test {
    let dir = tempfile::tempdir()?;
    let (db, project, recorder) = fixture(dir.path()).await?;
    recorder.set_enabled(&project, true).await?;
    let mut aliases = vec![];
    for extra in [130, 0] {
        let reason = json!({
            "email":"fixture@example.test", "deviceId":"private-machine",
            "quotaScope":"private-quota", "accountLabel":"private-label",
        })
        .to_string();
        let run = start(&db, &project, reason).await?;
        let id = run.id.clone();
        finish(&db, run, extra).await?;
        let recorder = TraceRecorder::new(db.clone(), dir.path().join("data"));
        recorder.record_run(&project, &id).await?;
        let text = recorder.inspect(&project, &id).await?;
        let trace = kordox_eval::validate(text.as_bytes())?;
        // B10 has no public index reader. Verify the primary key is already
        // occupied using the same writer, without opening another connection.
        let duplicate = arr_kernel::storage::repo::rollout_traces::RolloutTrace {
            id: id.clone(),
            run_id: Some(id.clone()),
            format_version: 1,
            redaction_version: 1,
            sha256: kordox_eval::sha256(text.as_bytes()),
            bytes: text.len() as i64,
            created_at: trace.header.created_at as i64,
        };
        let conflict = db.insert_rollout_trace(duplicate).await.unwrap_err();
        assert!(conflict.message.contains("ConstraintViolation"));
        let events = db.events_since(&id, 0, 1000).await?;
        assert!(events.len() > extra);
        assert_eq!(trace.records.len(), events.len());
        for (row, event) in trace.records.iter().zip(events) {
            assert_eq!(row["seq"], event.seq);
            assert_eq!(row["kind"], event.kind);
            assert_eq!(row["schemaVersion"], event.schema_version);
        }
        assert_eq!(trace.header.format, "kordox-rollout/v1");
        assert_eq!(trace.header.engine, "standard");
        assert!(trace.header.template.builtin);
        assert_eq!(trace.header.template.sha256.len(), 64);
        assert_eq!(trace.metrics().passed_runs, 1);
        for raw in [
            "private-machine",
            "private-quota",
            "private-label",
            "fixture@example.test",
            "not-a-trace-input",
        ] {
            assert!(!text.contains(raw));
        }
        for tag in ["acct:", "dev:", "scope:"] {
            assert!(text.contains(tag));
        }
        let salt = fs::read(dir.path().join("data/.trace-salt"))?;
        assert_eq!(salt.len(), 32);
        assert!(!text.contains(&hex::encode(salt)));
        aliases.push(trace.records[0]["payload"]["initial"]["reasons"][0].clone());
        recorder.record_run(&project, &id).await?;
        assert_eq!(text, recorder.inspect(&project, &id).await?);
    }
    assert_eq!(aliases[0], aliases[1]);
    let data = dir.path().join("data");
    assert_eq!(fs::read_dir(data.join("traces"))?.count(), 2);
    Ok(())
}

#[tokio::test]
async fn rejected_body_never_persists_and_only_rule_and_run_are_audited() -> Test {
    let dir = tempfile::tempdir()?;
    let (db, project, recorder) = fixture(dir.path()).await?;
    recorder.set_enabled(&project, true).await?;
    let hit = ["fixture-value1", "127", ".0.0.1:18765"].concat();
    let run = start(&db, &project, hit.clone()).await?;
    let id = run.id.clone();
    finish(&db, run, 0).await?;
    let error = recorder.record_run(&project, &id).await.unwrap_err();
    assert!(!error.message.contains(&hit));
    let traces = dir.path().join("data/traces");
    assert!(!traces.exists() || fs::read_dir(traces)?.next().is_none());
    let entries = db.list_approval_audit(Default::default(), None, 10).await?;
    let entry = &entries[0].entry;
    assert_eq!(entry.action, "trace.rejected");
    assert_eq!(entry.outcome, "rejected");
    assert_eq!(entry.target_id, id);
    assert_eq!(entry.detail, json!({"ruleId":"oss-local-endpoint-or-user"}));
    assert!(!serde_json::to_string(entry)?.contains("fixture-value"));
    Ok(())
}

#[test]
fn storage_only_and_terminal_subscription_in_composition_root() {
    let source = include_str!("../src/trace_recorder.rs");
    assert!(!source.contains("Connection::open") && !source.contains("rusqlite::"));
    assert!(source.contains(".insert_rollout_trace("));
    assert!(include_str!("../src/lib.rs").contains(".on_update(&event.data)"));
}
