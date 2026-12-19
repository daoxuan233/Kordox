#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[path = "fixtures/v12_m3/resume/mod.rs"]
mod resume;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;
use support::{Lab, Result};

#[tokio::test]
async fn resume_requires_checkout_and_checkpoint_ancestor() -> Result {
    let exec = fake_exec::fixtures(None);
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let git = |args: &[&str]| -> Result<String> {
        let out = std::process::Command::new("git")
            .current_dir(root)
            .args([
                "-c",
                "user.email=test@localhost",
                "-c",
                "user.name=Test",
                "-c",
                "commit.gpgSign=false",
                "-c",
                "core.hooksPath=disabled",
            ])
            .args(args)
            .output()?;
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        Ok(String::from_utf8(out.stdout)?.trim().into())
    };
    assert!(SessionBinding::worktree_ready(&exec, None, None).await);
    assert!(!SessionBinding::worktree_ready(&exec, Some(root), None).await);
    git(&["init", "-q"])?;
    git(&["commit", "--allow-empty", "-m", "one"])?;
    let one = git(&["rev-parse", "HEAD"])?;
    git(&["commit", "--allow-empty", "-m", "two"])?;
    let two = git(&["rev-parse", "HEAD"])?;
    assert!(SessionBinding::worktree_ready(&exec, Some(root), Some(&one)).await);
    assert!(SessionBinding::worktree_ready(&exec, Some(root), Some(&two)).await);
    git(&["switch", "--detach", &one])?;
    assert!(!SessionBinding::worktree_ready(&exec, Some(root), Some(&two)).await);
    assert!(!SessionBinding::worktree_ready(&exec, Some(root), Some("--help")).await);
    assert!(!SessionBinding::worktree_ready(&exec, None, Some(&one)).await);
    assert!(!SessionBinding::worktree_ready(&exec, Some(&root.join("missing")), None).await);
    Ok(())
}

use arr_kernel::{
    aliases::validate::load_config,
    config_v3::{initialize_v3_overrides, migrate_legacy_aliases_to_v3},
    drivers::{DriverSpec, DriverStateSpec},
    ipc::dto::{Effort, Role, RunnerKind, StepState},
    storage::repo::spans::{NewSpan, SessionBinding},
};
use serde_json::{json, Value};
use std::{ffi::OsString, fs};

#[test]
fn state_schema_and_driver_agree_on_required_directory_sources() -> Result {
    let schema: Value =
        serde_json::from_str(include_str!("../../../config/model-aliases.schema.json"))?;
    let validator =
        jsonschema::validator_for(&schema["$defs"]["executable"]["properties"]["state"])?;
    for (mut value, valid) in [
        (json!({}), false),
        (json!({"envVar":[]}), false),
        (json!({"envVar":["CLI_STATE"]}), true),
        (json!({"homeRelative":".cli"}), true),
        (json!({"envVar":[],"homeRelative":".cli"}), true),
    ] {
        value["login"] = json!("env_credential");
        let state: DriverStateSpec = serde_json::from_value(value.clone())?;
        assert_eq!(state.validate().is_ok(), valid, "{value}");
        assert_eq!(validator.is_valid(&value), valid, "{value}");
    }
    Ok(())
}

#[test]
fn legacy_driver_json_stays_byte_exact_and_invalid_declarations_fail_closed() -> Result {
    let golden = r#"{"version":1,"id":"fixture","displayName":"Fixture","source":"user","command":"fixture","probe":{"versionArgs":["--version"],"listModelsArgs":null,"authCheckArgs":null},"invoke":{"baseArgs":[],"promptDelivery":{"mode":"stdin","flag":null},"effortDelivery":{"mode":"none"},"outputParser":"plain-text","capabilities":[]},"profiles":{"readonly":{"extraArgs":[]},"workspace_write":null},"defaultModel":null,"credentialPassthrough":{"allowEnvNames":[]},"timeoutSec":1800,"maxConcurrent":2}"#;
    let old: DriverSpec = serde_json::from_str(golden)?;
    assert_eq!(serde_json::to_string(&old)?, golden);
    old.validate()?;
    let mut spec = old.clone();
    spec.state = Some(serde_json::from_value(
        json!({"homeRelative":".fixture","login":"os_keychain"}),
    )?);
    assert_eq!(
        spec.validate().err().ok_or("unsupported login")?.code,
        arr_kernel::error::ErrorCode::ExecutionModeForbidden
    );
    let state_files = |home: Option<&str>, files: Vec<&str>| -> Result<DriverSpec> {
        let mut spec = old.clone();
        spec.state = Some(serde_json::from_value(json!({
            "envVar":["FIXTURE_HOME"], "homeRelative":home,
            "login":{"state_file":{"files":files}}
        }))?);
        Ok(spec)
    };
    let home = Some(".fixture");
    state_files(home, vec!["auth", "sub/token", r"sub\config"])?.validate()?;
    state_files(home, vec!["auth"; 32])?.validate()?;
    assert!(state_files(None, vec!["auth"])?.validate().is_err());
    assert!(state_files(Some("../other"), vec!["auth"])?
        .validate()
        .is_err());
    assert!(state_files(home, vec![])?.validate().is_err());
    assert!(state_files(home, vec!["auth"; 33])?.validate().is_err());
    for file in [
        "",
        ".",
        "..",
        "../other",
        "/abs",
        r"\abs",
        "C:drive",
        "sub//file",
        "sub/./file",
        r"sub\..\file",
        "sub/",
        "sub./file",
        "file ",
        "nul\0",
        "line\nbreak",
    ] {
        assert!(
            state_files(home, vec!["auth", file])?.validate().is_err(),
            "{file:?}"
        );
    }
    for name in [
        "HOME",
        "xdg_data_home",
        "tmpDIR",
        "UserProfile",
        "APPDATA",
        "LOCALAPPDATA",
        "HTTP_PROXY",
        "SystemRoot",
        "PATH",
        "BAD=KEY",
    ] {
        let mut spec = old.clone();
        spec.state = Some(serde_json::from_value(
            json!({"envVar":[name],"login":"env_credential"}),
        )?);
        assert!(spec.validate().is_err(), "{name}");
    }
    Ok(())
}

#[tokio::test]
async fn fresh_migrated_and_existing_v3_layers_inherit_only_missing_preset_fields() -> Result {
    let lab = Lab::new()?;
    let mut legacy: Value =
        serde_json::from_str(include_str!("../../../config/model-aliases.json"))?;
    legacy["executables"]["claude"]["timeoutSec"] = json!(123);
    fs::write(&lab.paths.aliases_path, serde_json::to_vec(&legacy)?)?;
    let dir = &lab.paths.data_dir;
    let fresh = dir.join("fresh.json");
    let migrated = dir.join("migrated.json");
    let existing = dir.join("existing.json");
    initialize_v3_overrides(&fresh)?;
    migrate_legacy_aliases_to_v3(&lab.db, &lab.paths.aliases_path, &migrated).await?;
    // Retain installed profile patches and non-catalogue executables.
    let mut layer: Value = serde_json::from_slice(&fs::read(&fresh)?)?;
    layer["executables"]["claude"]["patch"]["fields"]["timeoutSec"] = json!({"replace":123});
    fs::write(&existing, serde_json::to_vec(&layer)?)?;
    for source in [&fresh, &migrated, &existing] {
        let (config, _) = load_config(&fs::read(source)?)
            .map_err(|issues| format!("invalid {source:?}: {}", json!(issues)))?;
        for (driver, flag, var) in [
            ("codex", "resume", "CODEX_HOME"),
            ("claude", "--resume", "CLAUDE_CONFIG_DIR"),
        ] {
            let exe = &config.executables[driver];
            assert_eq!(
                exe.resume_args.as_deref().ok_or("missing resume")?,
                [flag, "{session_ref}"]
            );
            assert_eq!(exe.state.as_ref().ok_or("missing state")?.env_var, [var]);
        }
        assert!(config.executables["agy"].state.is_none());
        if source != &fresh {
            assert_eq!(config.executables["claude"].timeout_sec, Some(123));
        }
    }
    layer["executables"]["claude"]["patch"]["fields"]["resumeArgs"] =
        json!({"replace":["--restore","{session_ref}"]});
    let (config, _) = load_config(&serde_json::to_vec(&layer)?).map_err(|_| "invalid patch")?;
    assert_eq!(
        config.executables["claude"]
            .resume_args
            .as_ref()
            .ok_or("resume")?[0],
        "--restore"
    );
    Ok(())
}

#[test]
fn only_verified_running_same_seat_and_valid_single_operand_can_resume() -> Result {
    let label = resume::binding();
    let saved = label.canonical()?;
    let state: DriverStateSpec =
        serde_json::from_value(json!({"envVar":["DEMO_STATE"],"login":"env_credential"}))?;
    let args = vec!["resume".into(), "{session_ref}".into()];
    let driver = (Some(args.as_slice()), Some(&state));
    let local = &RunnerKind::Local;
    let running = StepState::Running;
    let session = Some("ABC:1_2.3-4");
    let check = |current: &SessionBinding, old: &str| {
        current.resume_args(old, session, local, running, driver, true)
    };
    assert_eq!(
        check(&label, &saved),
        Some(vec![
            OsString::from("resume"),
            OsString::from("ABC:1_2.3-4")
        ])
    );
    assert!(check(&label, &format!(" {saved}")).is_none());
    for key in ["driverId", "deviceId", "stateDir", "quotaScope"] {
        let mut changed = serde_json::to_value(&label)?;
        changed[key] = json!("other");
        assert!(check(&serde_json::from_value(changed)?, &saved).is_none());
    }
    let mut unknown = label.clone();
    unknown.quota_scope = "unknown:demo".into();
    for (a, b) in [(&unknown, &unknown), (&unknown, &label), (&label, &unknown)] {
        assert!(check(a, &b.canonical()?).is_none());
    }
    let mut unavailable = label.clone();
    unavailable.state_dir = "unavailable".into();
    assert!(check(&unavailable, &unavailable.canonical()?).is_none());
    let home_only = serde_json::from_value(
        json!({"envVar":[],"homeRelative":".cli","login":"env_credential"}),
    )?;
    assert!(label
        .resume_args(
            &saved,
            session,
            local,
            running,
            (driver.0, Some(&home_only)),
            true
        )
        .is_none());
    assert!(label
        .resume_args(
            &saved,
            session,
            &RunnerKind::from("ssh".to_owned()),
            running,
            driver,
            true
        )
        .is_none());
    for step in [StepState::Pending, StepState::Done, StepState::Cancelled] {
        assert!(label
            .resume_args(&saved, session, local, step, driver, true)
            .is_none());
    }
    for value in [
        None,
        Some(""),
        Some("x y"),
        Some("a\nb"),
        Some("a/b"),
        Some("x=1"),
        Some("--last"),
        Some(&"x".repeat(257)),
    ] {
        assert!(label
            .resume_args(&saved, value, local, running, driver, true)
            .is_none());
    }
    assert!(label
        .resume_args(&saved, Some(&"x".repeat(256)), local, running, driver, true)
        .is_some());
    assert!(label
        .resume_args(&saved, session, local, running, driver, false)
        .is_none());
    for incomplete in [(None, driver.1), (driver.0, None)] {
        assert!(label
            .resume_args(&saved, session, local, running, incomplete, true)
            .is_none());
    }
    for template in [
        vec!["resume"],
        vec!["x{session_ref}"],
        vec!["{other}", "{session_ref}"],
        vec!["{session_ref}", "{session_ref}"],
    ] {
        let args: Vec<_> = template.into_iter().map(str::to_owned).collect();
        assert!(label
            .resume_args(
                &saved,
                session,
                local,
                running,
                (Some(&args), driver.1),
                true
            )
            .is_none());
    }
    Ok(())
}

#[test]
fn directory_fingerprint_tracks_identity_and_spec_not_contents() -> Result {
    let temp = tempfile::tempdir()?;
    let path = temp.path().join("cli");
    let mut spec: DriverStateSpec =
        serde_json::from_value(json!({"envVar":["STATE"],"login":"env_credential"}))?;
    let fingerprint = |s: &DriverStateSpec| SessionBinding::fingerprint(&path, s);
    assert!(fingerprint(&spec).is_err());
    fs::create_dir(&path)?;
    let before = fingerprint(&spec)?;
    fs::write(path.join("ignored"), "changing")?;
    assert_eq!(fingerprint(&spec)?, before);
    spec.home_relative = Some(".different".into());
    assert_ne!(fingerprint(&spec)?, before);
    spec.home_relative = None;
    fs::rename(&path, temp.path().join("old"))?;
    fs::create_dir(&path)?;
    assert_ne!(fingerprint(&spec)?, before);
    Ok(())
}

#[tokio::test]
async fn resumed_span_carries_source_at_insert_and_in_w7() -> Result {
    let lab = Lab::new()?;
    let run = &lab.runs[0];
    lab.sql.execute(
        "UPDATE orchestration_runs SET event_authority='shadow',events_schema=1,state='execution',ended_at=NULL WHERE id=?1",
        [run],
    )?;
    let new = || NewSpan {
        turn_id: "p1".into(),
        parent_span_id: None,
        role: Role::Codex,
        slot: None,
        seat: None,
        provider: "demo".into(),
        executable: "demo".into(),
        model_alias: "demo".into(),
        cli_model: "demo".into(),
        effort: Effort::High,
        exec_node: "local".into(),
        runner: RunnerKind::Local,
        aliases_revision: "1".into(),
        parser_caps: Default::default(),
    };
    let first = lab.db.create_span(new()).await?.view.id;
    lab.sql.execute(
        "UPDATE orchestration_steps SET state='running',span_id=?1 WHERE id=?2",
        [&first, &lab.steps[0]],
    )?;
    lab.db.mark_span_dispatched(&first).await?;
    lab.db.mark_span_running(&first, None).await?;
    lab.db
        .bind_span_session(&first, Some("session"), &resume::binding())
        .await?;
    let db = arr_kernel::storage::Storage::init(&lab.paths)?;
    lab.sql.execute(
        "UPDATE orchestration_steps SET state='cancelled' WHERE id=?1",
        [&lab.steps[0]],
    )?;
    lab.sql.execute("INSERT INTO orchestration_steps (id,run_id,task_card_id,seq,phase,kind,role,attempt,state,created_at)
        SELECT 'next',run_id,task_card_id,2,phase,kind,role,2,'pending',created_at+1 FROM orchestration_steps WHERE id=?1",[&lab.steps[0]])?;
    assert!(db.interrupted_session("p1".into(), None).await?.is_none());
    lab.sql.execute("UPDATE decisions SET state='resolved',choice='resume',resolved_at=created_at,actor='user' WHERE run_id=?1 AND kind='app_restarted'",[run])?;
    let candidate = db
        .interrupted_session("p1".into(), None)
        .await?
        .ok_or("interrupted source")?;
    lab.sql.execute_batch("CREATE TRIGGER require_source BEFORE INSERT ON execution_spans WHEN NEW.resumed_from_span_id IS NULL BEGIN SELECT RAISE(ABORT,'late'); END;")?;
    let second = db.create_resumed_span(new(), &candidate).await?.view.id;
    assert!(db.create_resumed_span(new(), &candidate).await.is_err());
    assert!(
        db.bind_span_session(&second, Some("session"), &resume::binding())
            .await?
    );
    let events = db.events_since(run, 0, 100).await?;
    let event = events
        .iter()
        .find(|e| e.kind == "step.session_bound" && e.payload["span_id"] == second)
        .ok_or("W7")?;
    assert_eq!(event.payload["resumed_from_span_id"], first);
    let reopened = arr_kernel::storage::Storage::init(&lab.paths)?;
    assert!(
        !reopened
            .bind_span_session(&second, Some("another"), &resume::binding())
            .await?
    );
    assert_eq!(
        lab.sql.query_row(
            "SELECT resumed_from_span_id FROM execution_spans WHERE id=?1",
            [second],
            |r| r.get::<_, String>(0)
        )?,
        first
    );
    Ok(())
}
