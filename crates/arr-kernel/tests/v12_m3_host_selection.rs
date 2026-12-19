#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;

use std::{fs, sync::Arc};

use arr_kernel::{
    ipc::dto::*,
    orchestrator::{workflow::*, OrchestratorEngine},
    paths::AppPaths,
    runner::contract::RunnerSet,
    runs::RunService,
    storage::Storage,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

type Test<T = ()> = Result<T, Box<dyn std::error::Error>>;

#[test]
fn archived_selection_identifies_the_retired_template() -> Test {
    let legacy: Value =
        serde_json::from_str(include_str!("fixtures/legacy/golden/selection.json"))?;
    assert_eq!(legacy["host"], "legacy");
    assert_eq!(legacy["template"]["id"], BUILTIN_LAYOUT_DESIGN);
    assert_eq!(
        legacy["template"]["sha256"],
        hex::encode(Sha256::digest(
            json!(builtin_layout_design_template())
                .to_string()
                .as_bytes()
        ))
    );
    Ok(())
}

#[tokio::test]
async fn default_is_unified_standard() -> Test {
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
    assert!(db
        .get_workflow_template(BUILTIN_KORDOX_STANDARD)
        .await?
        .is_none());
    assert!(db
        .save_workflow_template(builtin_kordox_standard_template())
        .await
        .is_err());
    let project = db
        .create_project("selection".into(), repo.to_string_lossy().into())
        .await?;
    let mut raw: Value =
        serde_json::from_str(include_str!("../../../config/model-aliases.e2e.json"))?;
    for executable in ["agy", "codex", "claude"] {
        raw["executables"][executable]["command"] = json!(std::env::current_exe()?);
    }
    raw["routing"]["tiers"] = json!({});
    for role in ["controller", "claude", "gemini"] {
        raw["roles"][role] = raw["roles"]["codex"].clone();
    }
    let config: Arc<arr_kernel::aliases::model::AliasConfig> =
        Arc::new(serde_json::from_value(raw)?);
    let engine = OrchestratorEngine::new(
        db.clone(),
        RunService::new(&paths, |_| {}),
        RunnerSet::default().with_exec(fake_exec::fake()),
    );
    let session = db.create_session(&project.id, "selection".into()).await?;
    let started = engine
        .start(
            config,
            OrchStartReq {
                budget: None,
                workflow_id: None,
                session_id: session.id,
                prompt: "Fix typo".into(),
                refs: vec![],
                review: Some(ReviewConfig {
                    r3: false,
                    ..Default::default()
                }),
                mode: RouteMode::Auto,
                pins: Default::default(),
                execution: ExecutionMode::PlanOnly,
                write_isolation: None,
                isolation: None,
                confirm: None,
            },
        )
        .await?;
    let events = db.events_since(&started.run_id, 0, 100).await?;
    let template = builtin_kordox_standard_template();
    let legacy: Value =
        serde_json::from_str(include_str!("fixtures/legacy/golden/selection.json"))?;
    assert_eq!(events[0].kind, legacy["kind"]);
    assert_eq!(events[0].payload["host"], "unified");
    assert_eq!(events[0].payload["engine"], legacy["engine"]);
    assert_eq!(events[0].payload["review"], legacy["review"]);
    assert_eq!(
        events[0].payload["template"],
        json!({
            "id": template.id,
            "builtin": true,
            "sha256": hex::encode(Sha256::digest(json!(template).to_string().as_bytes())),
        })
    );
    assert_eq!(events[0].payload["review"]["r3"], false);
    let selection = json!({
        "kind": events[0].kind, "host": events[0].payload["host"],
        "engine": events[0].payload["engine"], "template": events[0].payload["template"],
        "review": events[0].payload["review"],
    });
    println!(
        "unified selection sha256={}",
        hex::encode(Sha256::digest(serde_json::to_vec_pretty(&selection)?))
    );
    assert!(events.iter().any(|event| event.kind == "plan.event"));
    assert!(db
        .get_run_view(&started.run_id)
        .await?
        .workflow_id
        .is_none());
    engine.shutdown().await;
    Ok(())
}
