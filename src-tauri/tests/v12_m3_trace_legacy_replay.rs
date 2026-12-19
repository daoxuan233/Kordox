use std::{fs, path::Path, process::Command, sync::Arc, time::Duration};

use arr_kernel::{
    aliases::model::AliasConfig,
    approval::guard::desktop_owner,
    ipc::dto::*,
    orchestrator::{events::fold, OrchestratorEngine},
    paths::AppPaths,
    runner::contract::RunnerSet,
    runs::RunService,
    storage::{repo::run_events::RunEvent, Storage},
};
use arrangement_studio::trace_recorder::TraceRecorder;
use kordox_eval::{sha256, validate};
use serde_json::{json, Value};

type Test<T = ()> = Result<T, Box<dyn std::error::Error>>;

// No execution capabilities: the built-in host must ask the operator how to
// handle a failed proposal. The recorded decision drives the second run.
async fn drive(
    paths: &AppPaths,
    db: &Storage,
    project: &str,
    config: Arc<AliasConfig>,
    replay: &Value,
) -> Test<Vec<u8>> {
    let recorder = TraceRecorder::new(db.clone(), paths.data_dir.clone());
    let engine = OrchestratorEngine::new(
        db.clone(),
        RunService::new(paths, |_| {}),
        RunnerSet::default(),
    )
    .with_emitter(move |event| {
        recorder.on_update(&event.data);
    });
    let session = db.create_session(project, "trace".into()).await?;
    let id = engine
        .start(
            config.clone(),
            OrchStartReq {
                budget: None,
                workflow_id: None,
                session_id: session.id,
                prompt: "Fix typo".into(),
                refs: vec![],
                review: None,
                mode: RouteMode::Auto,
                pins: Default::default(),
                execution: ExecutionMode::PlanOnly,
                write_isolation: None,
                isolation: None,
                confirm: None,
            },
        )
        .await?
        .run_id;
    let mut decisions = 0;
    let terminal = loop {
        let view = db.get_run_view(&id).await?;
        if matches!(
            view.state,
            OrchestrationState::Completed
                | OrchestrationState::Failed
                | OrchestrationState::Cancelled
        ) {
            break view;
        }
        if let Some(d) = view
            .decisions
            .iter()
            .find(|d| d.state == DecisionState::Pending)
            .filter(|_| view.steps.iter().all(|s| s.state == StepState::Failed))
        {
            let row = &replay["choices"][decisions];
            assert_eq!(row["kind"], json!(d.kind));
            let choice = serde_json::from_value(row["choice"].clone())?;
            decisions += 1;
            engine
                .decide_as(
                    desktop_owner(),
                    Some(config.clone()),
                    OrchDecideReq {
                        request_id: arr_kernel::ids::new_id(),
                        confirm: None,
                        run_id: id.clone(),
                        decision_id: d.id.clone(),
                        rev: d.rev,
                        choice,
                        options: None,
                        note: None,
                    },
                )
                .await?;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    };
    assert!(decisions > 0);
    let path = paths.data_dir.join("traces").join(format!("{id}.jsonl"));
    while !path.exists() {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    engine.shutdown().await;
    let bytes = fs::read(path)?;
    assert!(bytes.len() <= kordox_eval::MAX_FIXTURE_BYTES);
    let trace = validate(&bytes)?;
    assert_eq!(trace.records[0]["payload"]["host"], "unified");
    assert!(trace.header.template.builtin);
    assert!(!trace.header.drivers.is_empty() && !trace.header.model_aliases.is_empty());
    let events = db.events_since(&id, 0, 1000).await?;
    assert_eq!(
        trace
            .records
            .iter()
            .map(|r| r["kind"].as_str().unwrap())
            .collect::<Vec<_>>(),
        events.iter().map(|e| e.kind.as_str()).collect::<Vec<_>>()
    );
    let summary = replay_summary(&bytes)?;
    assert_eq!(summary["state"], json!(terminal.state));
    assert_eq!(summary["choices"].as_array().unwrap().len(), decisions);
    Ok(bytes)
}

// The eval CLI currently has no host adapter. Feed its validated records to
// the actual unified fold (including StandardDriver), not just eval metrics.
fn replay_summary(bytes: &[u8]) -> Test<Value> {
    let trace = validate(bytes)?;
    let id = trace.records[0]["payload"]["receipt"]["runId"]
        .as_str()
        .ok_or("run id")?;
    let mut events = vec![];
    let mut choices = vec![];
    for row in &trace.records {
        assert_eq!(row["t"], "event");
        if row["kind"] == "decision.resolved" {
            let p = &row["payload"];
            choices.push(json!({"kind":p["kind"], "choice":p["choice"]}));
        }
        events.push(RunEvent {
            run_id: id.into(),
            seq: row["seq"].as_i64().ok_or("seq")?,
            kind: row["kind"].as_str().ok_or("kind")?.into(),
            schema_version: row["schemaVersion"].as_i64().ok_or("schema")?,
            payload: row["payload"].clone(),
            idempotency_key: None,
            created_at: 0,
        });
    }
    let state = fold(None, &events).map_err(|e| format!("fold: {e:?}"))?;
    let standard = state.standard.ok_or("missing standard plan")?;
    assert_eq!(standard.snapshot().state, state.state);
    Ok(json!({
        "events":events.iter().map(|e| &e.kind).collect::<Vec<_>>(),
        "choices":choices, "state":state.state,
        "steps":standard.snapshot().steps.iter().map(|s| (s.spawn.spec.kind, s.state)).collect::<Vec<_>>(),
    }))
}

fn scan(legacy: &[u8], unified: &[u8]) -> Test {
    // secret-scan resolves its own Git root, whereas OSS scans named subtrees.
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let scripts = Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts");
    fs::create_dir(root.join("scripts"))?;
    fs::create_dir(root.join("crates"))?;
    fs::write(root.join("scripts/oss-hygiene.allowlist.json"), "[]")?;
    fs::write(root.join("crates/legacy.jsonl"), legacy)?;
    fs::write(root.join("crates/unified.jsonl"), unified)?;
    assert!(Command::new("git")
        .current_dir(root)
        .args(["init", "-q"])
        .status()?
        .success());
    assert!(Command::new("git")
        .current_dir(root)
        .args(["add", "-f", "crates"])
        .status()?
        .success());
    let oss = Command::new("node")
        .arg(scripts.join("check-oss-hygiene.mjs"))
        .arg("--root")
        .arg(root)
        .output()?;
    assert!(oss.status.success() && String::from_utf8(oss.stdout)?.contains("0 hits in 0 files"));
    fs::copy(
        scripts.join("secret-scan.mjs"),
        root.join("scripts/secret-scan.mjs"),
    )?;
    let secrets = Command::new("node")
        .current_dir(root)
        .arg("scripts/secret-scan.mjs")
        .output()?;
    assert!(
        secrets.status.success()
            && String::from_utf8(secrets.stdout)?.contains("Secret scan passed")
    );
    Ok(())
}

#[tokio::test]
async fn legacy_recording_replays_twice_and_drives_unified_host() -> Test {
    let dir = tempfile::tempdir()?;
    let root = dunce::canonicalize(dir.path())?;
    let paths = AppPaths {
        data_dir: root.join("data"),
        db_path: root.join("data/db.sqlite"),
        log_dir: root.join("log"),
        config_dir: root.join("config"),
        aliases_path: root.join("aliases.json"),
        temp_dir: root.join("temp"),
        sandbox_work_dir: root.join("work"),
    };
    let repo = root.join("project");
    fs::create_dir(&repo)?;
    let db = Storage::init(&paths)?;
    let project = db
        .create_project("trace".into(), repo.to_string_lossy().into())
        .await?
        .id;
    db.trace_record_enabled_set(&project, true).await?;
    let mut raw: Value = serde_json::from_str(include_str!("../../config/model-aliases.e2e.json"))?;
    raw["executables"]["codex"]["command"] = json!(std::env::current_exe()?);
    raw["executables"]["codex"]["maxConcurrent"] = json!(2);
    raw["routing"]["tiers"] = json!({});
    for role in ["controller", "claude", "gemini"] {
        raw["roles"][role] = raw["roles"]["codex"].clone();
    }
    let config: Arc<AliasConfig> = Arc::new(serde_json::from_value(raw)?);
    let legacy =
        include_bytes!("../../crates/arr-kernel/tests/fixtures/legacy/golden/trace.jsonl").to_vec();
    assert_eq!(validate(&legacy)?.records[0]["payload"]["host"], "legacy");
    let replay: Value = serde_json::from_str(include_str!(
        "../../crates/arr-kernel/tests/fixtures/legacy/golden/replay.json"
    ))?;
    assert_eq!(replay, replay_summary(&legacy)?);
    assert_eq!(
        replay["choices"],
        json!([{"kind":"step_failure","choice":"stop"}])
    );
    assert_eq!(replay["state"], "cancelled");
    assert_eq!(replay, replay_summary(&legacy)?);
    let unified = tokio::time::timeout(
        Duration::from_secs(30),
        drive(&paths, &db, &project, config, &replay),
    )
    .await??;
    let observed = replay_summary(&unified)?;
    assert_eq!(replay, observed);
    scan(&legacy, &unified)?;
    for (host, bytes, summary) in [("legacy", legacy, replay), ("unified", unified, observed)] {
        println!(
            "{host} sha256={} replay={} summary={summary}",
            sha256(&bytes),
            sha256(&serde_json::to_vec(&summary)?)
        );
    }
    Ok(())
}
