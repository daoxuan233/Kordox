#![cfg(feature = "mod-drivers")]
#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]
#[path = "support/exec.rs"]
mod exec;

#[path = "../../crates/arr-kernel/tests/support/policy.rs"]
mod policy_fixture;
use policy_fixture::PolicyFixture as _;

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
    error::{AppError, ErrorCode},
    ipc::dto::{
        CliProbeReq, CliState, ConfirmGate, ConsentGrantReq, ConsentScope, DriverProbeReq,
        DriverSpec, Effort, ExecutionMode, PolicyPresetId, PolicyRules, PolicyUpdateReq,
        PreflightCheck, PreflightReq, PreflightTarget, Role, RunStartReq, RunTarget, SpanState,
        WriteIsolationMode,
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
        confirm: None,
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
                include_str!("../../crates/arr-kernel/migrations/0001_init.sql"),
                include_str!("../../crates/arr-kernel/migrations/0002_m2_orchestration.sql"),
                include_str!("../../crates/arr-kernel/migrations/0003_m4_worktrees.sql"),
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
        db.confirm_policy(preset(PolicyPresetId::Custom)).await?;
        drop(db);
        let reopened = Storage::init(&paths)?;
        let active = reopened.active_policy().await?;
        assert_eq!(active.id, PolicyPresetId::Custom);
        assert_eq!(active.rules.placement_rules.len(), usize::from(expected == PolicyPresetId::Strict));
        assert!(active.rules.placement_rules.iter().all(|rule| rule.enabled
            && rule.origin == arrangement_studio::policy::RuleOrigin::Migrated));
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
        .confirm_policy(PolicyUpdateReq {
            confirm: None,
            id: PolicyPresetId::Strict,
            rules: None,
            passthrough_allowlist: Some(BTreeMap::from([(
                "codex".into(),
                vec!["FIXTURE_API_KEY".into()],
            )])),
        })
        .await?;
    assert!(strict.rules.placement_rules.is_empty());
    assert!(db
        .confirm_policy(PolicyUpdateReq {
            confirm: None,
            id: PolicyPresetId::Strict,
            rules: Some(deny_local_claude()?),
            passthrough_allowlist: None,
        })
        .await
        .is_err());
    assert!(db
        .confirm_policy(PolicyUpdateReq {
            passthrough_allowlist: Some(BTreeMap::from([(
                "codex".into(),
                vec!["KEY=plaintext".into()]
            )])),
            ..preset(PolicyPresetId::Strict)
        })
        .await
        .is_err());
    db.confirm_policy(preset(PolicyPresetId::Standard)).await?;
    let again = db.confirm_policy(preset(PolicyPresetId::Strict)).await?;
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

fn deny_local_claude() -> serde_json::Result<PolicyRules> {
    serde_json::from_value(json!({"placementRules":[{
        "id":"block-local-claude", "enabled":true,
        "selector":{"provider":"anthropic","deviceScope":"local"},
        "effect":"deny", "origin":"user"
    }]}))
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
async fn placement_confirmation_survives_dispatch_but_cannot_be_reused_for_another_turn(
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
    let mut rules = deny_local_claude()?;
    rules.placement_rules[0].effect = arrangement_studio::policy::PlacementEffect::Confirm;
    db.confirm_policy(PolicyUpdateReq {
        rules: Some(rules),
        ..preset(PolicyPresetId::Custom)
    })
    .await?;
    let project_root = root.join("project");
    fs::create_dir(&project_root)?;
    let project = db
        .create_project(
            "Fixture".into(),
            project_root.to_string_lossy().into_owned(),
        )
        .await?;
    let session = db.create_session(&project.id, "Read only".into()).await?;
    let runs = RunService::new(&paths, |_| {});
    let runners = runner::local_with_exec(exec::services());
    let mut req = RunStartReq {
        confirm: None,
        session_id: session.id.clone(),
        prompt: "Reply with exactly: OK".into(),
        refs: vec![],
        target: RunTarget {
            role: Role::Claude,
            alias: Some("opus".into()),
            effort: Some(Effort::High),
            node: Some("local".into()),
        },
    };
    let error = runs
        .start(&db, registry.config()?, &runners, req.clone())
        .await
        .err()
        .ok_or("expected a placement challenge")?;
    assert_eq!(error.code, ErrorCode::ConfirmationRequired);
    req.confirm = Some(serde_json::from_value(
        error.detail.ok_or("missing challenge")?,
    )?);
    assert!(db.list_turns(&session.id).await?.is_empty());
    let result = runs
        .start(&db, registry.config()?, &runners, req.clone())
        .await?;
    await_result(&db, &result.span_id).await?;
    let replay = runs
        .start(&db, registry.config()?, &runners, req)
        .await
        .err()
        .ok_or("placement confirmation replayed")?;
    assert_eq!(replay.code, ErrorCode::ConfirmDigestMismatch);
    assert_eq!(db.list_turns(&session.id).await?.len(), 1);
    let conn = Connection::open(&paths.db_path)?;
    let audited: u32 = conn.query_row(
        "SELECT count(*) FROM approval_audit WHERE action='placement.confirm' AND target_id=?1 AND outcome='succeeded'",
        [&result.span_id], |r| r.get(0),
    )?;
    assert_eq!(audited, 1);
    Ok(())
}

#[tokio::test]
async fn a_user_rule_blocks_local_probe_run_and_preflight_but_presets_do_not(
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
        confirm: None,
        live,
        executables: Some(vec!["claude".into()]),
    };
    let passive = probe::refresh(&exec::services(), &registry, &db, req(false)).await?;
    assert_eq!(passive.len(), 1);
    assert_eq!(passive[0].version.as_deref(), Some("1.2.3"));
    assert!(passive[0].ok);
    assert!(probe::refresh(&exec::services(), &registry, &db, req(true))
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
    let runners = runner::local_with_exec(exec::services());
    let run_req = || RunStartReq {
        confirm: None,
        session_id: session.id.clone(),
        prompt: "Reply with exactly: OK".into(),
        refs: vec![],
        target: RunTarget {
            role: Role::Claude,
            alias: Some("opus".into()),
            effort: Some(Effort::High),
            node: Some("local".into()),
        },
    };
    let result = runs
        .start(&db, registry.config()?, &runners, run_req())
        .await?;
    await_result(&db, &result.span_id).await?;

    db.confirm_policy(preset(PolicyPresetId::Strict)).await?;
    assert!(probe::refresh(&exec::services(), &registry, &db, req(false)).await?[0].ok);
    db.confirm_policy(PolicyUpdateReq {
        rules: Some(deny_local_claude()?),
        ..preset(PolicyPresetId::Custom)
    })
    .await?;
    let blocked = probe::refresh(&exec::services(), &registry, &db, req(true)).await?;
    assert_eq!(
        blocked[0].error_code.as_deref(),
        Some("PLACEMENT_RULE_DENIED")
    );
    assert!(blocked[0].resolved_path.is_none());
    let disabled = probe::status(&registry, &db)
        .await?
        .into_iter()
        .find(|row| row.executable == "claude")
        .ok_or("missing Claude status")?;
    assert!(!disabled.local_enabled);
    assert!(disabled.disabled_reason.is_some());
    assert_eq!(
        runs.start(&db, registry.config()?, &runners, run_req())
            .await
            .err()
            .map(|error| error.code),
        Some(ErrorCode::PlacementRuleDenied)
    );
    let report = preflight::check(
        &db,
        &registry.config()?.as_ref().clone(),
        &ProjectWriteLock::default(),
        PreflightReq {
            confirm: None,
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
        .any(|issue| issue.error.code == ErrorCode::PlacementRuleDenied
            && issue
                .error
                .detail
                .as_ref()
                .is_some_and(|detail| detail["ruleId"] == "block-local-claude")));
    Ok(())
}

#[cfg(windows)]
#[tokio::test]
async fn preflight_rejects_unsafe_batch_target_but_accepts_native_ampersand_path(
) -> Result<(), Box<dyn std::error::Error>> {
    let temp = tempfile::tempdir()?;
    let root = dunce::canonicalize(temp.path())?;
    let db = Storage::init(&paths(&root))?;
    db.confirm_policy(preset(PolicyPresetId::Strict)).await?;
    let project = db
        .create_project("Fixture".into(), root.to_string_lossy().into_owned())
        .await?;
    let native = fake_cli(&root, "R&D")?;
    let batch = root.join("not(safe)!.cmd");
    fs::write(&batch, "@echo off\r\n")?;
    for (program, ready) in [(native, true), (batch, false)] {
        let mut raw: Value = serde_json::from_str(BASE)?;
        raw["executables"]["codex"]["command"] = json!(program);
        let report = preflight::check(
            &db,
            &serde_json::from_value(raw)?,
            &ProjectWriteLock::default(),
            PreflightReq {
                confirm: None,
                project_id: project.id.clone(),
                workflow_id: None,
                targets: vec![target("codex", None)],
                execution_mode: Some(ExecutionMode::PlanOnly),
                write_isolation: None,
            },
        )
        .await?;
        assert_eq!(report.ready, ready, "{:?}", report.issues);
        if !ready {
            assert_eq!(report.issues.len(), 1);
            assert_eq!(report.issues[0].error.code, ErrorCode::UnsafeArgument);
        }
    }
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

fn challenge<T>(
    outcome: Result<T, AppError>,
) -> Result<(ConfirmGate, Value), Box<dyn std::error::Error>> {
    let error = outcome.err().ok_or("expected placement challenge")?;
    assert_eq!(error.code, ErrorCode::ConfirmationRequired);
    let detail = error.detail.ok_or("missing challenge detail")?;
    Ok((serde_json::from_value(detail.clone())?, detail))
}

async fn require_placement(
    db: &Storage,
    executables: &[&str],
) -> Result<(), Box<dyn std::error::Error>> {
    let rules: Vec<_> = executables.iter().map(|id| json!({
        "id": format!("confirm-{id}"), "enabled": true, "effect": "confirm", "origin": "user",
        "selector": {"executable": id, "deviceScope": "local"},
    })).collect();
    db.confirm_policy(PolicyUpdateReq {
        rules: Some(serde_json::from_value(json!({"placementRules": rules}))?),
        ..preset(PolicyPresetId::Custom)
    })
    .await?;
    Ok(())
}

#[tokio::test]
async fn cli_probe_batches_confirm_targets_and_emits_partial_status(
) -> Result<(), Box<dyn std::error::Error>> {
    let temp = tempfile::tempdir()?;
    let root = dunce::canonicalize(temp.path())?;
    let paths = paths(&root);
    let fixture = fake_cli(&root, "fixture-cli")?;
    let mut raw: Value = serde_json::from_str(BASE)?;
    for id in ["agy", "claude", "codex"] {
        raw["executables"][id]["command"] = json!(fixture);
        raw["executables"][id]["probe"] = json!({"versionArgs": ["--version"]});
    }
    fs::write(&paths.aliases_path, serde_json::to_vec(&raw)?)?;
    let registry = ModelAliasRegistry::watch(&paths.aliases_path, |_| {});
    let db = Storage::init(&paths)?;
    require_placement(&db, &["claude", "codex"]).await?;
    let exec = exec::services();
    let mut req = CliProbeReq {
        confirm: None,
        live: false,
        executables: Some(vec!["codex".into(), "agy".into(), "claude".into()]),
    };
    let mut status_event = None;
    let (gate, detail) = challenge(
        probe::refresh_with_status(&exec, &registry, &db, req.clone(), |rows| {
            status_event = Some(arrangement_studio::ipc::events::CliStatusEvent::new(rows))
        })
        .await,
    )?;
    let statuses = status_event.ok_or("CLI status was not emitted")?.data;
    assert!(statuses
        .iter()
        .any(|row| row.executable == "agy" && row.state == CliState::Ready));
    assert!(statuses
        .iter()
        .any(|row| row.executable == "claude" && row.state == CliState::Error));
    let targets = detail["targets"].as_array().ok_or("missing batch")?;
    assert_eq!(targets.len(), 2);
    for id in ["claude", "codex"] {
        assert!(targets
            .iter()
            .any(|target| target["executable"] == id && target["model"].is_null()));
        assert_eq!(
            db.latest_cli_probe(id, Some(false))
                .await?
                .ok_or("missing status row")?
                .probe
                .error_code,
            Some(ErrorCode::ConfirmationRequired)
        );
    }
    req.confirm = Some(gate);
    let mut bad = req.clone();
    bad.executables = Some(vec!["claude".into(), "agy".into()]);
    assert_eq!(
        probe::refresh(&exec, &registry, &db, bad)
            .await
            .err()
            .map(|error| error.code),
        Some(ErrorCode::ConfirmDigestMismatch)
    );
    req.executables = Some(vec![
        "claude".into(),
        "codex".into(),
        "agy".into(),
        "agy".into(),
    ]);
    let results = probe::refresh(&exec, &registry, &db, req).await?;
    assert_eq!(results.len(), 3);
    assert!(
        results.iter().all(|row| row.ok),
        "{:?}",
        to_value_summaries(&results)
    );

    let mut live = CliProbeReq {
        confirm: None,
        live: true,
        executables: Some(vec!["claude".into()]),
    };
    let (gate, detail) = challenge(probe::refresh(&exec, &registry, &db, live.clone()).await)?;
    let targets = detail["targets"].as_array().ok_or("missing live batch")?;
    assert!(targets.iter().any(|target| target["model"].is_null()));
    assert!(targets.iter().any(|target| target["model"].is_string()));
    live.confirm = Some(gate);
    assert!(probe::refresh(&exec, &registry, &db, live).await?[0].ok);
    Ok(())
}

fn to_value_summaries(rows: &[arrangement_studio::ipc::dto::CliProbeResult]) -> Vec<Option<&str>> {
    rows.iter().map(|row| row.detail.as_deref()).collect()
}

#[tokio::test]
async fn custom_driver_confirmation_preserves_probe_records_and_covers_catalogue_model(
) -> Result<(), Box<dyn std::error::Error>> {
    let temp = tempfile::tempdir()?;
    let root = dunce::canonicalize(temp.path())?;
    let fixture = fake_cli(&root, "fixture-cli")?;
    let db = Storage::init(&paths(&root))?;
    let config = serde_json::from_str(BASE)?;
    let exec = exec::services();
    let driver = db
        .upsert_custom_driver(serde_json::from_value(spec(&fixture, "stdin"))?, true)
        .await?;
    let id = driver.spec.id;
    require_placement(&db, &[&id]).await?;
    let mut req = DriverProbeReq {
        confirm: None,
        id: id.clone(),
        live: true,
        model: None,
    };
    let (discovery_gate, _) = challenge(probe_driver(&exec, &db, &config, req.clone()).await)?;
    assert!(db.latest_cli_probe(&id, None).await?.is_none());
    req.confirm = Some(discovery_gate);
    let (gate, detail) = challenge(probe_driver(&exec, &db, &config, req.clone()).await)?;
    assert_eq!(detail["retryModel"], "fixture/primary");
    assert_eq!(detail["targets"].as_array().map(Vec::len), Some(2));
    assert!(db.latest_cli_probe(&id, None).await?.is_none());
    req.model = Some("fixture:other".into());
    req.confirm = Some(gate.clone());
    assert_eq!(
        probe_driver(&exec, &db, &config, req.clone())
            .await
            .err()
            .map(|error| error.code),
        Some(ErrorCode::ConfirmDigestMismatch)
    );
    assert!(db.latest_cli_probe(&id, None).await?.is_none());
    req.model = Some("fixture/primary".into());
    assert_eq!(
        probe_driver(&exec, &db, &config, req.clone())
            .await?
            .live_ok,
        Some(true)
    );
    req.model = None;
    req.confirm = None;
    let (catalogue_gate, catalogue_detail) =
        challenge(probe_driver(&exec, &db, &config, req.clone()).await)?;
    assert_eq!(
        catalogue_detail["targets"].as_array().map(Vec::len),
        Some(2)
    );
    req.confirm = Some(catalogue_gate);
    assert_eq!(
        probe_driver(&exec, &db, &config, req).await?.live_ok,
        Some(true)
    );

    let mut fresh = spec(&fixture, "stdin");
    fresh["id"] = json!("discovery-fixture");
    let fresh = db
        .upsert_custom_driver(serde_json::from_value(fresh)?, true)
        .await?;
    db.confirm_policy(PolicyUpdateReq {
        rules: Some(serde_json::from_value(json!({"placementRules": [{
            "id": "confirm-model", "enabled": true, "effect": "confirm", "origin": "user",
            "selector": {"executable": fresh.spec.id, "model": "fixture/*", "deviceScope": "local"},
        }]}))?),
        ..preset(PolicyPresetId::Custom)
    })
    .await?;
    let mut req = DriverProbeReq {
        confirm: None,
        id: fresh.spec.id,
        live: true,
        model: None,
    };
    let (gate, detail) = challenge(probe_driver(&exec, &db, &config, req.clone()).await)?;
    assert_eq!(detail["targets"].as_array().map(Vec::len), Some(1));
    assert_eq!(detail["targets"][0]["model"], "fixture/primary");
    assert_eq!(detail["retryModel"], "fixture/primary");
    assert!(db.latest_cli_probe(&req.id, None).await?.is_none());
    req.confirm = Some(gate);
    assert_eq!(
        probe_driver(&exec, &db, &config, req).await?.live_ok,
        Some(true)
    );
    Ok(())
}

#[tokio::test]
async fn preflight_requires_one_gate_for_multiple_targets_and_binds_project(
) -> Result<(), Box<dyn std::error::Error>> {
    let temp = tempfile::tempdir()?;
    let root = dunce::canonicalize(temp.path())?;
    let paths = paths(&root);
    let fixture = fake_cli(&root, "fixture-cli")?;
    let db = Storage::init(&paths)?;
    let mut raw: Value = serde_json::from_str(BASE)?;
    for id in ["claude", "codex"] {
        raw["executables"][id]["command"] = json!(fixture);
    }
    let config = serde_json::from_value(raw)?;
    let project = db
        .create_project("Fixture".into(), root.to_string_lossy().into_owned())
        .await?;
    let second = root.join("second");
    fs::create_dir(&second)?;
    let other = db
        .create_project("Other".into(), second.to_string_lossy().into_owned())
        .await?;
    require_placement(&db, &["claude", "codex"]).await?;
    let locks = ProjectWriteLock::default();
    let mut req = PreflightReq {
        confirm: None,
        project_id: project.id,
        workflow_id: None,
        targets: vec![target("codex", None), target("claude", None)],
        execution_mode: Some(ExecutionMode::PlanOnly),
        write_isolation: None,
    };
    let (gate, detail) = challenge(preflight::check(&db, &config, &locks, req.clone()).await)?;
    assert_eq!(detail["targets"].as_array().map(Vec::len), Some(2));
    let mut wrong = req.clone();
    wrong.project_id = other.id;
    wrong.confirm = Some(gate.clone());
    assert_eq!(
        preflight::check(&db, &config, &locks, wrong)
            .await
            .err()
            .map(|error| error.code),
        Some(ErrorCode::ConfirmDigestMismatch)
    );
    req.targets.reverse();
    req.confirm = Some(gate);
    assert!(preflight::check(&db, &config, &locks, req).await?.ready);
    let conn = Connection::open(&paths.db_path)?;
    let rejected: u32 = conn.query_row(
        "SELECT count(*) FROM approval_audit WHERE action='placement.confirm' AND outcome='rejected'
         AND tier='t2' AND actor_kind='user' AND channel='desktop'
         AND json_extract(detail_json, '$.code')='CONFIRM_DIGEST_MISMATCH'",
        [], |row| row.get(0),
    )?;
    assert_eq!(rejected, 1);
    Ok(())
}

struct TestHost;

#[async_trait::async_trait]
impl arr_kernel_api::sandbox::SandboxProvider for TestHost {
    fn caps(&self) -> arr_kernel_api::sandbox::SandboxCaps {
        use arr_kernel_api::sandbox::{FsStrength, NetEnforce, SandboxCaps, SandboxKind};
        SandboxCaps {
            kind: SandboxKind::Landlock,
            fs: FsStrength::Strong,
            net: NetEnforce::ProxyOnly,
            landlock_abi: Some(3),
            userns: true,
            local_sockets: false,
            probe_version: 3,
        }
    }

    async fn prepare(
        &self,
        policy: &arr_kernel_api::sandbox::SandboxPolicy,
        attempt: &str,
    ) -> Result<arr_kernel_api::sandbox::PreparedSandbox, AppError> {
        use sha2::{Digest, Sha256};
        let profile = b"custom-driver-fixture".to_vec();
        let ticket = arr_kernel_api::sandbox::SandboxTicket {
            attempt: attempt.into(),
            nonce: "ab".repeat(32),
            fs: self.caps().fs,
            net: policy.net.required(),
            policy_sha256: hex::encode(Sha256::digest(
                serde_json::to_vec(policy).unwrap_or_default(),
            )),
            profile_sha256: hex::encode(Sha256::digest(&profile)),
        };
        arr_kernel_api::sandbox::PreparedSandbox::new(policy.clone(), profile, ticket)
    }

    fn wrap(
        &self,
        spec: arr_kernel_api::exec::SpawnSpec,
        prepared: &arr_kernel_api::sandbox::PreparedSandbox,
        ticket: &arr_kernel_api::sandbox::SandboxTicket,
    ) -> Result<arr_kernel_api::exec::SpawnSpec, AppError> {
        prepared.validate_ticket(ticket)?;
        Ok(spec)
    }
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
    let runs = RunService::new(&paths, |_| {}).with_sandbox_provider(Arc::new(TestHost));
    let runners = runner::local_with_exec(exec::services());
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
            confirm: None,
            id: driver.spec.id.clone(),
            live,
            model: None,
        };
        let passive = probe_driver(&exec::services(), &db, &config, req(false)).await?;
        assert!(passive.error.is_none(), "{:?}", passive.error);
        assert_eq!(passive.models, ["fixture/primary", "fixture:other"]);
        assert_eq!(passive.live_ok, None);
        assert_eq!(passive.authenticated, Some(true));
        let live = probe_driver(&exec::services(), &db, &config, req(true)).await?;
        assert!(live.error.is_none(), "{:?}", live.error);
        assert_eq!(live.live_ok, Some(true));
        let result = runs
            .start(
                &db,
                Arc::clone(&config),
                &runners,
                RunStartReq {
                    confirm: None,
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
        confirm: None,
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
        &exec::services(),
        &db,
        &config,
        DriverProbeReq {
            confirm: None,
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
