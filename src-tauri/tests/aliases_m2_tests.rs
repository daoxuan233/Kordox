#![forbid(unsafe_code)]
#![deny(clippy::unwrap_used, clippy::expect_used)]

use arrangement_studio::{
    aliases::{model::AliasConfig, validate::load_config, ModelAliasRegistry},
    error::ErrorCode,
    ipc::dto::{Effort, Role},
    runner::contract::{RunProfile, RunnerKind},
};
use serde_json::{json, Value};

const CONFIG: &str = include_str!("../../config/model-aliases.json");
type TestResult = Result<(), Box<dyn std::error::Error>>;

fn bundled_config() -> serde_json::Result<Value> {
    serde_json::from_str(CONFIG)
}

fn configured(raw: &Value) -> Result<AliasConfig, Box<dyn std::error::Error>> {
    let (config, _) = load_config(&serde_json::to_vec(raw)?).map_err(|issues| {
        std::io::Error::other(serde_json::to_string(&issues).unwrap_or_default())
    })?;
    Ok(config)
}

#[test]
fn sandbox_profile_requires_live_and_does_not_change_readonly() -> TestResult {
    let mut raw = bundled_config()?;
    raw["executables"]["codex"]["command"] = json!(std::env::current_exe()?);
    let live_config = configured(&raw)?;
    raw["executables"]["codex"]["profiles"]["sandbox-write"]["verified"] = json!("pending");
    let config = configured(&raw)?;
    let resolve = |config: &AliasConfig| {
        config.resolve_with_profile(Role::Codex, None, None, None, RunProfile::SandboxWrite)
    };
    assert_eq!(
        resolve(&config).err().map(|error| error.code),
        Some(ErrorCode::ExecutionModeForbidden)
    );
    let preview =
        config.preview_with_profile(Role::Codex, None, None, None, RunProfile::SandboxWrite)?;
    assert!(preview
        .warnings
        .iter()
        .any(|warning| warning.contains("cannot run yet")));
    assert!(preview
        .args
        .windows(2)
        .any(|args| args == ["--sandbox", "workspace-write"]));

    let readonly = config.resolve(Role::Codex, None, None, None)?;
    let explicit = config
        .resolve_with_profile(Role::Codex, None, None, None, RunProfile::ReadOnlyChat)?
        .0;
    assert_eq!(readonly.args, explicit.args);
    assert!(config
        .preview(Role::Codex, None, None, None)?
        .args
        .windows(2)
        .any(|args| args == ["--sandbox", "read-only"]));

    raw["executables"]["codex"]["profiles"]["sandbox-write"]["verified"] = json!("listed");
    assert_eq!(
        resolve(&configured(&raw)?).err().map(|error| error.code),
        Some(ErrorCode::ExecutionModeForbidden)
    );
    // The bundled live profile is sufficient. This invocation is never spawned.
    let (live, warnings) = resolve(&live_config)?;
    assert_eq!(live.runner, RunnerKind::Local);
    assert_eq!(live.role, Role::Codex);
    assert!(warnings.is_empty());
    assert_ne!(live.args, readonly.args);
    let preview = live_config.preview_with_profile(
        Role::Codex,
        None,
        None,
        None,
        RunProfile::SandboxWrite,
    )?;
    assert_eq!(
        &preview.args[6..],
        [
            "--sandbox",
            "workspace-write",
            "--skip-git-repo-check",
            "--ignore-user-config",
            "-c",
            r#"windows.sandbox="elevated""#,
            "-c",
            r#"approval_policy="never""#,
            "-"
        ]
    );
    Ok(())
}

#[test]
fn v21_fails_closed_on_configuration_load_and_runtime_resolution() -> TestResult {
    for extra in [
        json!(["--dangerously-bypass-approvals-and-sandbox"]),
        json!(["-dangerously-bypass-approvals-and-sandbox"]),
        json!(["--sandbox", "danger-full-access"]),
        json!(["--sandbox=danger-full-access"]),
        json!(["--full-auto"]),
        json!(["--add-dir", "other"]),
        json!(["--ask-for-approval", "never"]),
        json!(["-c", "approval_policy=never"]),
    ] {
        let mut raw = bundled_config()?;
        raw["executables"]["codex"]["profiles"]["sandbox-write"]["extraArgs"] = extra;
        let bytes = serde_json::to_vec(&raw)?;
        assert!(load_config(&bytes)
            .err()
            .is_some_and(|issues| issues.iter().any(|issue| issue.rule == "V-21")));
        let unchecked: AliasConfig = serde_json::from_value(raw)?;
        let error = unchecked
            .resolve_with_profile(Role::Codex, None, None, None, RunProfile::SandboxWrite)
            .err();
        assert_eq!(
            error.map(|error| error.code),
            Some(ErrorCode::ExecutionModeForbidden)
        );
    }

    let mut raw = bundled_config()?;
    raw["executables"]["agy"]["profiles"]["sandbox-write"] =
        raw["executables"]["codex"]["profiles"]["sandbox-write"].clone();
    assert!(load_config(&serde_json::to_vec(&raw)?)
        .err()
        .is_some_and(|issues| issues.iter().any(|issue| issue.rule == "V-21")));
    let dir = tempfile::tempdir()?;
    let source = dir.path().join("aliases.json");
    std::fs::write(&source, serde_json::to_vec(&raw)?)?;
    let registry = ModelAliasRegistry::watch(&source, |_| {});
    assert_eq!(
        registry.config().err().map(|error| error.code),
        Some(ErrorCode::ConfigInvalid)
    );

    for (path, value) in [
        (
            "/invoke/baseArgs",
            json!(["exec", "--json", "-m", "{cliModel}", "--full-auto"]),
        ),
        (
            "/invoke/effortArgs",
            json!([
                "-c",
                "model_reasoning_effort={effort}",
                "-c",
                "sandbox_mode=workspace-write"
            ]),
        ),
        ("/invoke/prompt/argMarker", json!("-capproval_policy=never")),
        (
            "/profiles/readonly-chat/extraArgs",
            json!([
                "--sandbox",
                "read-only",
                "--config=windows.sandbox=unelevated"
            ]),
        ),
        (
            "/profiles/readonly-chat/extraArgs",
            json!(["--sandbox=danger-full-access"]),
        ),
        (
            "/profiles/readonly-chat/extraArgs",
            json!(["-c", "model_reasoning_effort=low"]),
        ),
    ] {
        let mut raw = bundled_config()?;
        if let Some(field) = raw["executables"]["codex"].pointer_mut(path) {
            *field = value;
        } else {
            panic!("missing fixture field {path}");
        }
        assert!(load_config(&serde_json::to_vec(&raw)?)
            .err()
            .is_some_and(|issues| issues.iter().any(|issue| issue.rule == "V-21")));
        let unchecked: AliasConfig = serde_json::from_value(raw)?;
        assert_eq!(
            unchecked
                .resolve(Role::Codex, None, None, None)
                .err()
                .map(|error| error.code),
            Some(ErrorCode::ExecutionModeForbidden)
        );
    }

    let mut raw = bundled_config()?;
    let extra = &mut raw["executables"]["codex"]["profiles"]["sandbox-write"]["extraArgs"];
    extra[5] = json!(r#"windows.sandbox="unelevated""#);
    assert_v21(&raw)?;
    extra_args(&mut raw)[5] = json!(r#"windows.sandbox="elevated""#);
    extra_args(&mut raw)
        .as_array_mut()
        .ok_or(std::io::Error::other("missing argv"))?
        .extend([json!("-c"), json!("sandbox_mode=danger-full-access")]);
    assert_v21(&raw)?;
    let mut raw = bundled_config()?;
    raw["executables"]["codex"]["env"]["set"] = json!({"TMP": "redirected"});
    assert_v21(&raw)?;
    Ok(())
}

fn extra_args(raw: &mut Value) -> &mut Value {
    &mut raw["executables"]["codex"]["profiles"]["sandbox-write"]["extraArgs"]
}

fn assert_v21(raw: &Value) -> TestResult {
    assert!(load_config(&serde_json::to_vec(raw)?)
        .err()
        .is_some_and(|issues| issues.iter().any(|issue| issue.rule == "V-21")));
    let unchecked: AliasConfig = serde_json::from_value(raw.clone())?;
    assert_eq!(
        unchecked
            .resolve_with_profile(Role::Codex, None, None, None, RunProfile::SandboxWrite)
            .err()
            .map(|error| error.code),
        Some(ErrorCode::ExecutionModeForbidden)
    );
    Ok(())
}

#[test]
fn bundled_local_routing_preserves_opus_and_fable_verification() -> TestResult {
    let mut raw = bundled_config()?;
    let config = configured(&raw)?;
    let remote_fixture: AliasConfig =
        serde_json::from_str(include_str!("fixtures/aliases/baseline-v2.0.json"))?;
    for (role, node) in [
        (Role::Claude, None),
        (Role::Gemini, None),
        (Role::Controller, None),
        (Role::Codex, Some("remote-b")),
    ] {
        let error = (if node.is_some() {
            &remote_fixture
        } else {
            &config
        })
        .resolve_with_profile(role, None, None, node, RunProfile::SandboxWrite)
        .err();
        assert_eq!(
            error.map(|error| error.code),
            Some(ErrorCode::ExecutionModeForbidden)
        );
    }
    assert_eq!(
        raw["aliases"]["opus"]["efforts"]["high"]["verified"],
        "listed"
    );
    assert_eq!(
        raw["aliases"]["opus"]["efforts"]["xhigh"]["verified"],
        "listed"
    );
    assert_eq!(
        raw["aliases"]["opus"]["efforts"]["max"]["verified"],
        "listed"
    );
    assert_eq!(
        raw["aliases"]["fable"]["efforts"]["high"]["verified"],
        "listed"
    );
    assert!(config.routing.fallback.auto);
    assert_eq!(config.routing.fallback.policy, "same-provider-only");
    assert_eq!(
        config.nodes.keys().map(String::as_str).collect::<Vec<_>>(),
        ["local"]
    );
    assert!(config.executables["claude"].local_enabled);
    assert_eq!(
        config
            .preview(Role::Claude, Some("opus"), Some(Effort::Max), None)?
            .program,
        "claude"
    );

    raw["executables"]["claude"]["localEnabled"] = json!(false);
    let bytes = serde_json::to_vec(&raw)?;
    assert!(load_config(&bytes)
        .err()
        .is_some_and(|issues| issues.iter().any(|issue| issue.rule == "V-19")));
    let unchecked: AliasConfig = serde_json::from_value(raw)?;
    assert_eq!(
        unchecked
            .resolve(
                Role::Claude,
                Some("fable"),
                Some(Effort::High),
                Some("local")
            )
            .err()
            .map(|error| error.code),
        Some(ErrorCode::ExecutableDisabled)
    );
    Ok(())
}

#[test]
fn plugin_options_are_preserved_in_loaded_config() -> TestResult {
    let mut raw: Value = serde_json::from_str(include_str!("fixtures/aliases/baseline-v2.0.json"))?;
    let option = json!("Return only the requested result.");
    raw["runners"]["test-remote"]["promptSuffix"] = option.clone();
    let (config, _) = load_config(&serde_json::to_vec(&raw)?)
        .unwrap_or_else(|issues| panic!("plugin options rejected: {}", serde_json::json!(issues)));
    assert_eq!(
        config.runners["test-remote"].options["promptSuffix"],
        option
    );
    Ok(())
}
