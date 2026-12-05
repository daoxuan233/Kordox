#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]
use std::{
    collections::BTreeMap,
    env, fs,
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
    time::Duration,
};

use arrangement_studio::{
    aliases::{model::AliasConfig, ModelAliasRegistry},
    drivers::probe_driver,
    error::ErrorCode,
    ipc::dto::{
        CliProbeReq, ConsentGrantReq, ConsentScope, DriverProbeReq, DriverSpec, Effort,
        ExecutionMode, PolicyPresetId, PolicyRules, PolicyUpdateReq, PreflightCheck, PreflightReq,
        PreflightTarget, Role, RunStartReq, RunTarget, SpanState, WriteIsolationMode,
    },
    orchestrator::workflow::{builtin_layout_design_template, BUILTIN_LAYOUT_DESIGN},
    paths::AppPaths,
    preflight,
    projects::write_lock::ProjectWriteLock,
    runner::{self, probe},
    runs::RunService,
    storage::Storage,
};
use rusqlite::Connection;
use serde_json::{json, Value};

const BASE: &str = include_str!("../../config/model-aliases.json");

fn paths(root: &Path) -> AppPaths {
    AppPaths {
        data_dir: root.join("data"),
        db_path: root.join("data/test.db"),
        log_dir: root.join("logs"),
        config_dir: root.to_owned(),
        aliases_path: root.join("aliases.json"),
        temp_dir: env::temp_dir().join("arrangement-studio"),
        sandbox_work_dir: root.join("data/sandbox-work"),
    }
}

fn preset(id: PolicyPresetId) -> PolicyUpdateReq {
    PolicyUpdateReq {
        id,
        rules: None,
        passthrough_allowlist: None,
    }
}

#[tokio::test]
async fn migration_selects_policy_for_both_legacy_history_sources_and_preserves_switches(
) -> Result<(), Box<dyn std::error::Error>> {
    for (history, expected) in [
        ("", PolicyPresetId::Standard),
        ("INSERT INTO cli_probes (id, executable, ok, probed_at) VALUES ('p','codex',1,123);", PolicyPresetId::Strict),
        ("INSERT INTO projects (id, name, root_path, created_at) VALUES ('p','Old','old-path',123);
          INSERT INTO sessions (id, project_id, title, status, created_at, updated_at)
          VALUES ('s','p','Old','idle',123,123);", PolicyPresetId::Strict),
    ] {
        let temp = tempfile::tempdir()?;
        let paths = paths(temp.path());
        if !history.is_empty() {
            fs::create_dir_all(&paths.data_dir)?;
            let conn = Connection::open(&paths.db_path)?;
            for sql in [
                include_str!("../../crates/arr-core/migrations/0001_init.sql"),
                include_str!("../../crates/arr-core/migrations/0002_m2_orchestration.sql"),
                include_str!("../../crates/arr-core/migrations/0003_m4_worktrees.sql"),
                history,
                "PRAGMA user_version = 3;",
            ] {
                conn.execute_batch(sql)?;
            }
        }
        let db = Storage::init(&paths)?;
        assert_eq!(db.active_policy().await?.id, expected);
        assert_eq!(db.list_policy_profiles().await?.len(), 2);
        assert!(db.list_custom_drivers().await?.is_empty());
        assert_eq!(db.list_workflow_templates().await?, [builtin_layout_design_template()]);
        assert!(db.get_consent(ConsentScope::LocalCliScan).await?.is_none());
        db.update_policy(preset(PolicyPresetId::Custom)).await?;
        drop(db);
        let reopened = Storage::init(&paths)?;
        let active = reopened.active_policy().await?;
        assert_eq!(active.id, PolicyPresetId::Custom);
        assert_eq!(active.rules.allow_local_anthropic, expected == PolicyPresetId::Standard);
        assert_eq!(reopened.list_policy_profiles().await?.iter().filter(|p| p.active).count(), 1);
    }
    Ok(())
}

#[tokio::test]
async fn ledger_workflow_and_policy_audit_round_trip() -> Result<(), Box<dyn std::error::Error>> {
    let temp = tempfile::tempdir()?;
    let db = Storage::init(&paths(temp.path()))?;
    let decision = |granted, version: &str| ConsentGrantReq {
        scope: ConsentScope::LiveProbe,
        granted,
        version: version.into(),
    };
    let first = db.decide_consent(decision(true, "1.1")).await?;
    let second = db.decide_consent(decision(false, "1.2")).await?;
    assert_eq!(first.id, second.id);
    assert!(!second.granted);
    assert_eq!(db.get_consent(ConsentScope::LiveProbe).await?, Some(second));
    assert!(db.get_consent(ConsentScope::MdnsDiscovery).await?.is_none());

    let strict = db
        .update_policy(PolicyUpdateReq {
            id: PolicyPresetId::Strict,
            rules: None,
            passthrough_allowlist: Some(BTreeMap::from([(
                "codex".into(),
                vec!["FIXTURE_API_KEY".into()],
            )])),
        })
        .await?;
    assert!(!strict.rules.allow_local_anthropic);
    assert!(db
        .update_policy(PolicyUpdateReq {
            id: PolicyPresetId::Strict,
            rules: Some(PolicyRules {
                allow_local_anthropic: true
            }),
            passthrough_allowlist: None,
        })
        .await
        .is_err());
    assert!(db
        .update_policy(PolicyUpdateReq {
            passthrough_allowlist: Some(BTreeMap::from([(
                "codex".into(),
                vec!["KEY=plaintext".into()]
            )])),
            ..preset(PolicyPresetId::Strict)
        })
        .await
        .is_err());
    db.update_policy(preset(PolicyPresetId::Standard)).await?;
    let again = db.update_policy(preset(PolicyPresetId::Strict)).await?;
    assert_eq!(again.passthrough_allowlist, strict.passthrough_allowlist);
    let audit = db.list_audit_logs(Some("strict"), 10).await?;
    assert_eq!(audit.len(), 2);
    for entry in audit {
        assert_eq!(entry.entry.action, "policy_updated");
        let payload = entry.entry.payload.unwrap_or_default();
        assert_eq!(payload["passthroughChanged"], true);
        assert!(!payload.to_string().contains("FIXTURE_API_KEY"));
        assert!(!payload.to_string().contains("plaintext"));
    }

    let template = db
        .save_workflow_template(
            arrangement_studio::orchestrator::workflow::WorkflowTemplateSpec {
                id: "fixture".into(),
                name: "Fixture".into(),
                builtin: false,
                ..builtin_layout_design_template()
            },
        )
        .await?;
    assert_eq!(
        db.get_workflow_template("fixture").await?,
        Some(template.clone())
    );
    let all = db.list_workflow_templates().await?;
    assert_eq!(all[0].id, BUILTIN_LAYOUT_DESIGN);
    assert_eq!(all[1], template);
    db.delete_workflow_template("fixture").await?;
    assert!(db.get_workflow_template("fixture").await?.is_none());
    Ok(())
}

fn fake_cli(dir: &Path, name: &str) -> Result<PathBuf, Box<dyn std::error::Error>> {
    let output = dir.join(format!("{name}{}", env::consts::EXE_SUFFIX));
    let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tools/fake-cli/src/main.rs");
    let status = Command::new(env::var_os("RUSTC").unwrap_or_else(|| "rustc".into()))
        .args(["--edition=2021", "--crate-name", "fake_cli", "-o"])
        .arg(&output)
        .arg(source)
        .status()?;
    assert!(status.success());
    Ok(output)
}

async fn await_result(db: &Storage, id: &str) -> Result<(), Box<dyn std::error::Error>> {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let Some(span) = db.get_span(id).await? {
                if !matches!(span.view.state, SpanState::Queued | SpanState::Running) {
                    assert_eq!(
                        span.view.state,
                        SpanState::Done,
                        "{:?}",
                        span.view.error_code
                    );
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        Ok::<_, arrangement_studio::error::AppError>(())
    })
    .await??;
    Ok(())
}

#[tokio::test]
async fn standard_unlocks_claude_probe_and_run_while_strict_blocks_them(
) -> Result<(), Box<dyn std::error::Error>> {
    let temp = tempfile::tempdir()?;
    let root = dunce::canonicalize(temp.path())?;
    let paths = paths(&root);
    let claude = fake_cli(&root, "claude")?;
    let mut raw: Value = serde_json::from_str(BASE)?;
    raw["executables"]["claude"]["command"] = json!(claude);
    fs::write(&paths.aliases_path, serde_json::to_vec(&raw)?)?;
    let db = Storage::init(&paths)?;
    let registry = ModelAliasRegistry::watch(&paths.aliases_path, |_| {});
    let req = |live| CliProbeReq {
        live,
        executables: Some(vec!["claude".into()]),
    };
    let passive = probe::refresh(&registry, &db, req(false)).await?;
    assert_eq!(passive.len(), 1);
    assert_eq!(passive[0].version.as_deref(), Some("1.2.3"));
    assert!(passive[0].ok);
    assert!(probe::refresh(&registry, &db, req(true))
        .await?
        .iter()
        .all(|result| result.ok && result.live));
    let project = root.join("project");
    fs::create_dir(&project)?;
    let project = db
        .create_project("Fixture".into(), project.to_string_lossy().into_owned())
        .await?;
    let session = db.create_session(&project.id, "Read only".into()).await?;
    let runs = RunService::new(&paths, |_| {});
    let runners = runner::local_only();
    let run_req = || RunStartReq {
        session_id: session.id.clone(),
        prompt: "Reply with exactly: OK".into(),
        refs: vec![],
        target: RunTarget {
            role: Role::Claude,
            alias: Some("opus".into()),
            effort: Some(Effort::High),
            node: Some("local-win".into()),
        },
    };
    let result = runs
        .start(&db, registry.config()?, &runners, run_req())
        .await?;
    await_result(&db, &result.span_id).await?;

    db.update_policy(preset(PolicyPresetId::Strict)).await?;
    assert!(probe::refresh(&registry, &db, req(true)).await?.is_empty());
    let disabled = probe::status(&registry, &db)
        .await?
        .into_iter()
        .find(|row| row.executable == "claude")
        .ok_or("missing Claude status")?;
    assert!(!disabled.local_enabled);
    assert_eq!(disabled.disabled_reason.as_deref(), Some("U-01"));
    assert_eq!(
        runs.start(&db, registry.config()?, &runners, run_req())
            .await
            .err()
            .map(|error| error.code),
        Some(ErrorCode::LocalAnthropicForbidden)
    );
    let report = preflight::check(
        &db,
        &registry.config()?.as_ref().clone(),
        &ProjectWriteLock::default(),
        PreflightReq {
            project_id: project.id,
            workflow_id: None,
            targets: vec![target("claude", None)],
            execution_mode: Some(ExecutionMode::PlanOnly),
            write_isolation: None,
        },
    )
    .await?;
    assert!(report
        .issues
        .iter()
        .any(|issue| issue.error.code == ErrorCode::LocalAnthropicForbidden));
    Ok(())
}

fn target(driver: &str, model: Option<&str>) -> PreflightTarget {
    PreflightTarget {
        driver_id: driver.into(),
        model_id: model.map(str::to_owned),
        device_id: None,
    }
}

fn spec(command: &Path, mode: &str) -> Value {
    let flag = match mode {
        "arg" => Some("--prompt"),
        "file-ref" => Some("--prompt-file"),
        _ => None,
    };
    json!({
        "id": "custom-fixture", "displayName": "Fixture CLI", "command": command,
        "probe": {"listModelsArgs": ["--list-models", ""], "authCheckArgs": ["--auth-status"]},
        "invoke": {"baseArgs":["--driver-echo", "--model", "{model}"],
                   "promptDelivery": {"mode": mode, "flag": flag}, "outputParser":"plain-text"},
        "profiles": {"readonly":{"extraArgs":["--readonly"]}, "workspace_write":{"extraArgs":["--sandbox","workspace-write"]}}
    })
}

#[tokio::test]
async fn custom_driver_probes_all_deliveries_and_schedules_catalogue_models(
) -> Result<(), Box<dyn std::error::Error>> {
    let temp = tempfile::tempdir()?;
    let root = dunce::canonicalize(temp.path())?;
    let paths = paths(&root);
    let fixture = fake_cli(&root, "fixture-cli")?;
    let config: Arc<AliasConfig> = Arc::new(serde_json::from_str(BASE)?);
    let db = Storage::init(&paths)?;
    let project_path = root.join("project");
    fs::create_dir(&project_path)?;
    let project = db
        .create_project(
            "Fixture".into(),
            project_path.to_string_lossy().into_owned(),
        )
        .await?;
    let session = db.create_session(&project.id, "Fixture".into()).await?;
    let runs = RunService::new(&paths, |_| {});
    let runners = runner::local_only();
    let mut created_at = None;
    for mode in ["stdin", "arg", "file-ref"] {
        let driver = db
            .upsert_custom_driver(serde_json::from_value(spec(&fixture, mode))?, true)
            .await?;
        assert_eq!(
            driver.created_at,
            *created_at.get_or_insert(driver.created_at)
        );
        let req = |live| DriverProbeReq {
            id: driver.spec.id.clone(),
            live,
            model: None,
        };
        let passive = probe_driver(&db, &config, req(false)).await?;
        assert!(passive.error.is_none(), "{:?}", passive.error);
        assert_eq!(passive.models, ["fixture/primary", "fixture:other"]);
        assert_eq!(passive.live_ok, None);
        assert_eq!(passive.authenticated, Some(true));
        let live = probe_driver(&db, &config, req(true)).await?;
        assert!(live.error.is_none(), "{:?}", live.error);
        assert_eq!(live.live_ok, Some(true));
        let result = runs
            .start(
                &db,
                Arc::clone(&config),
                &runners,
                RunStartReq {
                    session_id: session.id.clone(),
                    prompt: "Reply with exactly: OK".into(),
                    refs: vec![],
                    target: RunTarget {
                        role: Role::Claude,
                        alias: Some("custom-fixture/fixture:other".into()),
                        effort: Some(Effort::High),
                        node: None,
                    },
                },
            )
            .await?;
        await_result(&db, &result.span_id).await?;
    }
    let report = |mode| PreflightReq {
        project_id: project.id.clone(),
        workflow_id: None,
        targets: vec![target("custom-fixture", Some("fixture/primary"))],
        execution_mode: Some(mode),
        write_isolation: Some(WriteIsolationMode::WriteLock),
    };
    let locks = ProjectWriteLock::default();
    assert!(
        preflight::check(&db, &config, &locks, report(ExecutionMode::Sandbox))
            .await?
            .ready
    );
    let git = project_path.join(".git");
    fs::create_dir(&git)?;
    fs::write(git.join("index.lock"), "")?;
    let blocked = preflight::check(&db, &config, &locks, report(ExecutionMode::Sandbox)).await?;
    assert!(!blocked.ready);
    assert_eq!(blocked.git_index_locked, Some(true));
    assert!(blocked
        .issues
        .iter()
        .any(|issue| matches!(issue.check, PreflightCheck::Git)));
    assert!(
        preflight::check(&db, &config, &locks, report(ExecutionMode::PlanOnly))
            .await?
            .ready
    );

    db.decide_consent(ConsentGrantReq {
        scope: ConsentScope::LiveProbe,
        granted: false,
        version: "1.1".into(),
    })
    .await?;
    assert!(probe_driver(
        &db,
        &config,
        DriverProbeReq {
            id: "custom-fixture".into(),
            live: true,
            model: None
        }
    )
    .await
    .is_err());
    db.delete_custom_driver("custom-fixture").await?;
    assert!(db.latest_cli_probe("custom-fixture", None).await?.is_none());
    let missing = preflight::check(
        &db,
        &config,
        &locks,
        PreflightReq {
            project_id: "missing".into(),
            workflow_id: Some("missing".into()),
            ..report(ExecutionMode::PlanOnly)
        },
    )
    .await?;
    assert!(!missing.project_path_valid);
    assert_eq!(missing.issues.len(), 3);
    Ok(())
}

#[test]
fn declaration_rejects_malformed_commands_modes_parsers_and_profiles(
) -> Result<(), Box<dyn std::error::Error>> {
    let valid = spec(Path::new("fixture-cli"), "stdin");
    serde_json::from_value::<DriverSpec>(valid.clone())?.validate()?;
    for (path, value) in [
        ("/command", json!("fixture --danger")),
        ("/command", json!("../fixture")),
        ("/command", json!("cmd.exe")),
        ("/invoke/baseArgs", json!(["{unknown}"])),
        (
            "/profiles/readonly/extraArgs",
            json!(["--sandbox", "workspace-write"]),
        ),
        (
            "/profiles/workspace_write/extraArgs",
            json!(["--dangerously-skip-permissions"]),
        ),
        ("/probe/listModelsArgs", json!(["models", "a|b"])),
    ] {
        let mut malformed = valid.clone();
        *malformed.pointer_mut(path).ok_or("missing fixture path")? = value;
        assert!(
            serde_json::from_value::<DriverSpec>(malformed)?
                .validate()
                .is_err(),
            "{path}"
        );
    }
    for (path, value) in [
        ("/invoke/promptDelivery/mode", json!("pipe")),
        ("/invoke/outputParser", json!("unknown-parser")),
    ] {
        let mut malformed = valid.clone();
        *malformed.pointer_mut(path).ok_or("missing fixture path")? = value;
        assert!(
            serde_json::from_value::<DriverSpec>(malformed).is_err(),
            "{path}"
        );
    }
    Ok(())
}
