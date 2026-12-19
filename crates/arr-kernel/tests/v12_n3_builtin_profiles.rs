#![forbid(unsafe_code)]

use arr_cnp::node::DriverProbeResult;
use arr_kernel::{
    aliases::{model::AliasConfig, validate::load_config},
    error::ErrorCode,
    ipc::dto::{Effort, Role, VerifiedLevel},
    paths::AppPaths,
    runner::contract::RunProfile,
    storage::{
        repo::devices::{DeviceEndpoint, DeviceRecord, SshMode},
        Storage,
    },
};
use arr_types::{
    catalog::{pinned_node_template, pinned_template, platform_profile_args, Carrier, PromptMode},
    template::readonly_args_are_safe_for,
    SandboxCap,
};
use serde_json::{json, Value};

type Test<T = ()> = Result<T, Box<dyn std::error::Error>>;
const CONFIG: &[u8] = include_bytes!("../../../config/model-aliases.json");
const READ: &str = "readonly-chat";
const WRITE: &str = "sandbox-write";

fn config() -> Test<AliasConfig> {
    let (mut cfg, _) = load_config(CONFIG).map_err(|issues| json!(issues).to_string())?;
    let program = std::env::current_exe()?.to_string_lossy().into_owned();
    for exe in cfg.executables.values_mut() {
        exe.command = Some(program.clone());
    }
    Ok(cfg)
}

#[test]
fn v3_overrides_do_not_replace_the_packaged_argv() -> Test {
    let root = tempfile::tempdir()?;
    let path = root.path().join("aliases.json");
    arr_kernel::config_v3::initialize_v3_overrides(&path)?;
    let bytes = std::fs::read(path)?;
    let (cfg, _) = load_config(&bytes).map_err(|issues| json!(issues).to_string())?;
    let pin = pinned_template("claude", WRITE).ok_or("write template")?;
    assert_eq!(
        cfg.executables["claude"].profiles[WRITE].extra_args,
        pin.profile.extra_args
    );
    let mut layer: Value = serde_json::from_slice(&bytes)?;
    layer["executables"]["claude"]["patch"]["fields"]["profiles"]["fields"][WRITE] =
        json!({"fields":{"extraArgs":{"replace":[]}, "carrier":{"replace":"native"}}});
    let issues = load_config(&serde_json::to_vec(&layer)?)
        .err()
        .ok_or("accepted override")?;
    assert!(issues.iter().any(|i| i.rule == "V-21"));
    assert_eq!(
        pinned_template("claude", WRITE)
            .ok_or("missing pin")?
            .profile
            .carrier,
        Some(Carrier::Wrap)
    );
    Ok(())
}

#[test]
fn read_and_write_profiles_use_distinct_permissions_without_claiming_a_probe() -> Test {
    let cfg = config()?;
    let catalog = arr_types::catalog::builtin_drivers()?;
    for (driver, alias) in [("claude", "opus"), ("agy", "hydrogen")] {
        let read = pinned_template(driver, READ).ok_or("read template")?;
        let write = pinned_template(driver, WRITE).ok_or("write template")?;
        assert!(read.profile.reads_workspace);
        assert!(read.profile.node_tail.is_empty());
        assert_eq!(write.profile.carrier, Some(Carrier::Wrap));
        assert_eq!(catalog[driver]["profiles"][WRITE]["verified"], "pending");
        let profiles = &cfg.executables[driver].profiles;
        assert_eq!(profiles[WRITE].verified, VerifiedLevel::Pending);
        assert_eq!(profiles[WRITE].extra_args, write.profile.extra_args);
        assert_eq!(profiles[READ].extra_args, read.profile.extra_args);
        let preview = |profile| {
            cfg.preview_with_profile(
                Role::Codex,
                Some(alias),
                Some(Effort::High),
                Some("local"),
                profile,
            )
        };
        let review = preview(RunProfile::ReadOnlyChat)?;
        let edit = preview(RunProfile::SandboxWrite)?;
        assert!(edit.warnings.iter().any(|w| w.contains("cannot run yet")));
        assert_eq!(
            cfg.resolve_with_profile(
                Role::Codex,
                Some(alias),
                Some(Effort::High),
                Some("local"),
                RunProfile::SandboxWrite
            )
            .err()
            .map(|err| err.code),
            Some(ErrorCode::ExecutionModeForbidden)
        );
        if driver == "claude" {
            assert!(pinned_node_template(driver, READ).is_some());
            assert_eq!(review.prompt_delivery, "stdin");
            assert_eq!(
                &review.args[8..],
                [
                    "--permission-mode",
                    "plan",
                    "--tools",
                    "Read,Glob,Grep",
                    "--strict-mcp-config",
                ]
            );
            assert_eq!(
                &edit.args[8..],
                [
                    "--permission-mode",
                    "acceptEdits",
                    "--tools",
                    "Read,Edit,Write,Glob,Grep",
                    "--strict-mcp-config",
                ]
            );
        } else {
            assert!(read.invoke.prompt.mode == PromptMode::Arg);
            assert!(pinned_node_template(driver, READ).is_none());
            assert!(pinned_node_template(driver, WRITE).is_none());
            assert_eq!(review.prompt_delivery, "pointer");
            assert_eq!(review.args, edit.args);
            assert_eq!(edit.args.last().map(String::as_str), Some("--print"));
        }
    }
    Ok(())
}

#[test]
fn codex_keeps_the_native_argv_and_only_filters_windows_settings_after_pinning() -> Test {
    let cfg = config()?;
    let pin = pinned_template("codex", WRITE).ok_or("codex")?;
    assert_eq!(pin.profile.carrier, Some(Carrier::Native));
    let args = cfg
        .preview_with_profile(
            Role::Codex,
            Some("sol"),
            Some(Effort::High),
            None,
            RunProfile::SandboxWrite,
        )?
        .args;
    let mut expected = vec![
        "exec",
        "--json",
        "-m",
        "gpt-6.2-sol",
        "-c",
        "model_reasoning_effort=high",
        "--sandbox",
        "workspace-write",
        "--skip-git-repo-check",
        "--ignore-user-config",
        "-c",
        "windows.sandbox=\"elevated\"",
        "-c",
        "approval_policy=\"never\"",
        "-",
    ];
    assert_eq!(args, expected);
    assert_eq!(platform_profile_args(&args, "windows"), expected);
    expected.drain(10..12);
    assert_eq!(platform_profile_args(&args, "linux"), expected);
    assert_eq!(platform_profile_args(&args, "macos"), expected);
    Ok(())
}

#[test]
fn claude_readonly_rejects_unsafe_modes_and_tool_lists_even_without_v21() -> Test {
    for mode in ["plan", "default"] {
        assert!(readonly_args_are_safe_for(
            "claude",
            ["--permission-mode", mode, "--tools", "Read,Glob,Grep"]
        ));
    }
    for args in [
        vec!["--dangerously-skip-permissions"],
        vec!["--permission-mode", "acceptEdits"],
        vec!["--permission-mode=bypassPermissions"],
        vec!["--permission-mode"],
        vec!["--tools", "Read,Edit"],
        vec!["--tools=Read,Write"],
        vec!["--tools", "Read", "Bash"],
        vec!["--allowedTools", "Edit"],
        vec!["--add-dir", "other"],
        vec!["--add-dir=other"],
    ] {
        assert!(
            !readonly_args_are_safe_for("claude", args.iter().copied()),
            "{args:?}"
        );
        let mut raw: Value = serde_json::from_slice(CONFIG)?;
        raw["executables"]["claude"]["profiles"][READ]["extraArgs"] = json!(args);
        assert!(load_config(&serde_json::to_vec(&raw)?)
            .err()
            .is_some_and(|issues| issues.iter().any(|issue| issue.rule == "V-21")));
        let unchecked: AliasConfig = serde_json::from_value(raw)?;
        assert_eq!(
            unchecked
                .preview(Role::Claude, None, None, None)
                .err()
                .map(|err| err.code),
            Some(ErrorCode::ExecutionModeForbidden)
        );
    }
    Ok(())
}

fn db(root: &std::path::Path) -> Test<Storage> {
    Ok(Storage::init(&AppPaths {
        data_dir: root.into(),
        db_path: root.join("ledger.db"),
        log_dir: root.join("log"),
        config_dir: root.join("config"),
        aliases_path: root.join("aliases.json"),
        temp_dir: root.join("temp"),
        sandbox_work_dir: root.join("work"),
    })?)
}

#[tokio::test]
async fn local_and_passive_node_declarations_are_not_evidence() -> Test {
    let root = tempfile::tempdir()?;
    let db = db(root.path())?;
    let cfg = config()?;
    let id = "a".repeat(64);
    let node = DeviceRecord {
        id: id.clone(),
        display_name: "worker".into(),
        os: "linux".into(),
        arch: "x86_64".into(),
        endpoint: DeviceEndpoint::Ssh {
            target: "worker".into(),
            port: None,
            mode: SshMode::Asnode,
        },
        pubkey: None,
        enabled: true,
        last_seen_at: Some(1),
    };
    let probes = ["codex", "claude", "agy"].map(|key| DriverProbeResult {
        driver_id: key.into(),
        resolved_path: key.into(),
        version: None,
        models: vec![],
        providers: cfg.executables[key].supports_providers.clone(),
        last_probed_at: 1,
    });
    db.upsert_device(node, Some(probes.into())).await?;
    let inventory = db.exe_caps_inventory(&cfg).await?;
    for device in ["local", id.as_str()] {
        for driver in ["codex", "claude", "agy"] {
            let caps = &inventory
                .iter()
                .find(|e| e.executable_id == driver && e.device_id == device)
                .ok_or("missing declaration")?
                .caps;
            assert_eq!(
                caps.headless_edit.declared,
                Some(device == "local" || driver != "agy")
            );
            assert!(caps.sandbox.verified.is_none() && caps.headless_edit.verified.is_none());
            assert!(!caps.sandboxed(device) && !caps.can_edit(device));
            let expected = if driver == "codex" {
                SandboxCap::Native {
                    name: "workspace-write".into(),
                    flags: cfg.executables[driver].profiles[WRITE].extra_args.clone(),
                }
            } else {
                SandboxCap::Wrappable
            };
            assert_eq!(caps.sandbox.declared, Some(expected));
        }
    }
    Ok(())
}

#[tokio::test]
async fn overrides_cannot_claim_the_bundled_carrier_or_rewrite_the_pin() -> Test {
    let root = tempfile::tempdir()?;
    let db = db(root.path())?;
    for (driver, role, field, value) in [
        (
            "codex",
            Role::Codex,
            "/invoke/baseArgs",
            json!(["exec", "-m", "{cliModel}"]),
        ),
        (
            "codex",
            Role::Codex,
            "/invoke/effortArgs",
            json!(["--effort", "{effort}"]),
        ),
        (
            "codex",
            Role::Codex,
            "/invoke/prompt/argMarker",
            json!("--stdin"),
        ),
        (
            "codex",
            Role::Codex,
            "/resumeArgs",
            json!(["--other", "{session_ref}"]),
        ),
        (
            "codex",
            Role::Codex,
            "/profiles/sandbox-write/extraArgs",
            json!([]),
        ),
        (
            "codex",
            Role::Codex,
            "/profiles/sandbox-write/nodeTail",
            json!(["--other"]),
        ),
        (
            "codex",
            Role::Codex,
            "/profiles/readonly-chat/extraArgs",
            json!([]),
        ),
        (
            "claude",
            Role::Claude,
            "/profiles/sandbox-write/carrier",
            json!("native"),
        ),
        (
            "agy",
            Role::Controller,
            "/profiles/sandbox-write/extraArgs",
            json!(["--edit"]),
        ),
    ] {
        let mut raw: Value = serde_json::from_slice(CONFIG)?;
        let (parent, key) = field.rsplit_once('/').ok_or("bad path")?;
        raw["executables"][driver]
            .pointer_mut(parent)
            .ok_or("missing field")?[key] = value;
        assert!(
            load_config(&serde_json::to_vec(&raw)?)
                .err()
                .is_some_and(|issues| issues.iter().any(|i| i.rule == "V-21")),
            "{field}"
        );
        let unchecked: AliasConfig = serde_json::from_value(raw)?;
        assert_eq!(
            unchecked
                .preview_with_profile(role, None, None, None, RunProfile::SandboxWrite)
                .err()
                .map(|err| err.code),
            Some(ErrorCode::ExecutionModeForbidden)
        );
        let inventory = db.exe_caps_inventory(&unchecked).await?;
        let caps = &inventory
            .iter()
            .find(|e| e.executable_id == driver)
            .ok_or("no driver")?
            .caps;
        assert_ne!(caps.headless_edit.declared, Some(true));
        assert!(!matches!(
            caps.sandbox.declared,
            Some(SandboxCap::Native { .. })
        ));
        assert!(caps.sandbox.verified.is_none());
    }
    Ok(())
}
