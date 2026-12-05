#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]
#[path = "../../tools/test_support/mod.rs"]
mod test_support;
use test_support::AssertValue as _;

use std::{fs, path::Path};

use arrangement_studio::{
    aliases::{model::AliasConfig, resolve::render_args, validate::load_config},
    error::ErrorCode,
    ipc::dto::{Effort, IssueLevel, Role, VerifiedLevel},
    runner::contract::{
        ArgTemplate, ProgramKind, PromptDelivery, RunnerKind, RuntimeArgs, RuntimeSlot,
    },
};
use serde::Deserialize;
use serde_json::{json, Value};

const BASELINE: &[u8] = include_bytes!("fixtures/aliases/baseline-v2.0.json");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Case {
    role: Role,
    alias: Option<String>,
    effort: Option<Effort>,
    node: Option<String>,
    cli_model: Option<String>,
    error: Option<ErrorCode>,
}

fn load(value: &Value) -> AliasConfig {
    load_config(&serde_json::to_vec(value).assert_value())
        .unwrap_or_else(|issues| panic!("{}", serde_json::to_string_pretty(&issues).assert_value()))
        .0
}

fn fake_executable(path: &Path) {
    fs::write(path, b"not an executable image; never launched").assert_value();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).assert_value();
    }
}

#[test]
fn golden_resolution_matrix() {
    let temp = tempfile::tempdir().assert_value();
    let local_program = temp.path().join("fake-local.exe");
    fake_executable(&local_program);
    let mut raw: Value = serde_json::from_slice(BASELINE).assert_value();
    raw["executables"]["agy"]["command"] = json!(local_program);
    let config = load(&raw);
    let cases: Vec<Case> =
        serde_json::from_str(include_str!("fixtures/aliases/golden.json")).assert_value();
    for case in cases {
        let result = config.resolve_with_warnings(
            case.role,
            case.alias.as_deref(),
            case.effort,
            case.node.as_deref(),
        );
        match (result, case.error) {
            (Ok((resolved, warnings)), None) => {
                assert_eq!(Some(resolved.cli_model.clone()), case.cli_model);
                assert_eq!(resolved.runner, RunnerKind::Local);
                assert_eq!(resolved.node, "local-win");
                assert_eq!(
                    resolved.program,
                    dunce::canonicalize(&local_program).assert_value()
                );
                assert!(resolved
                    .args
                    .contains(&ArgTemplate::Lit(resolved.cli_model)));
                assert!(warnings
                    .iter()
                    .any(|warning| warning.contains("not been tested live")));
            }
            (Err(error), Some(expected)) => assert_eq!(error.code, expected),
            (actual, expected) => panic!(
                "{:?} {:?}: {actual:?} expected {expected:?}",
                case.role, case.alias
            ),
        }
    }
}

#[test]
fn default_bridge_preview_shows_mapping_without_enabling_execution() {
    let config = load_config(BASELINE)
        .unwrap_or_else(|_| panic!("valid config"))
        .0;
    assert_eq!(config.roles["claude"].default.node, "mac-1");
    assert_eq!(config.nodes["mac-1"].runner, "mac-bridge");
    assert_eq!(config.aliases["opus"].executable, "claude");
    let preview = config
        .preview(Role::Claude, None, None, None)
        .assert_value();
    assert_eq!(preview.program, "mac-bridge");
    assert_eq!(preview.prompt_delivery, "file-ref");
    assert!(preview.args.is_empty());
    assert!(preview
        .warnings
        .iter()
        .any(|warning| warning.contains("pending verification")));
    assert_eq!(
        config
            .resolve(Role::Claude, None, None, None)
            .err()
            .assert_value()
            .code,
        ErrorCode::ModelUnverified
    );
}

#[test]
fn remote_resolution_keeps_the_transport_id_and_omits_provider_commands() {
    let mut raw: Value = serde_json::from_slice(BASELINE).assert_value();
    raw["aliases"]["opus"]["efforts"]["xhigh"]["verified"] = json!("live");
    raw["runners"]["lab-node"] = raw["runners"]["mac-bridge"].clone();
    raw["nodes"]["mac-1"]["runner"] = json!("lab-node");
    let config = load(&raw);
    let invocation = config
        .resolve(Role::Claude, None, None, Some("mac-1"))
        .assert_value();
    assert_eq!(invocation.runner.as_str(), "lab-node");
    assert_eq!(invocation.node, "mac-1");
    assert_eq!(invocation.executable, "claude");
    assert_eq!(invocation.aliases_revision, config.revision);
    assert_eq!(invocation.prompt_delivery, PromptDelivery::FileRef);
    assert!(invocation.program.as_os_str().is_empty());
    assert!(invocation.args.is_empty());
}

#[test]
fn u01_guards_survive_a_forged_snapshot_and_enabled_alternative() {
    let mut raw: Value = serde_json::from_slice(BASELINE).assert_value();
    raw["aliases"]["opus-via-agy"]["enabled"] = json!(true);
    let mut config = load(&raw);
    assert_eq!(
        config
            .resolve(Role::Claude, Some("opus-via-agy"), Some(Effort::High), None)
            .err()
            .assert_value()
            .code,
        ErrorCode::NodeUnavailable
    );
    let role = config.roles.get_mut("claude").assert_value();
    role.nodes.push("local-win".into());
    role.default.node = "local-win".into();
    config
        .nodes
        .get_mut("local-win")
        .assert_value()
        .providers
        .push("anthropic".into());
    for alias in ["opus", "opus-via-agy"] {
        assert_eq!(
            config
                .resolve(Role::Claude, Some(alias), Some(Effort::High), None)
                .err()
                .assert_value()
                .code,
            ErrorCode::LocalAnthropicForbidden
        );
    }
    assert_eq!(
        config
            .preview(Role::Claude, None, None, None)
            .err()
            .assert_value()
            .code,
        ErrorCode::LocalAnthropicForbidden
    );
    config
        .roles
        .get_mut("claude")
        .assert_value()
        .aliases
        .push("neon".into());
    assert_eq!(
        config
            .resolve(Role::Claude, Some("neon"), None, None)
            .err()
            .assert_value()
            .code,
        ErrorCode::CrossProviderForbidden
    );
}

#[test]
fn u01_l5_blocks_mixed_case_provider_before_verification() {
    let mut config = load_config(BASELINE)
        .unwrap_or_else(|_| panic!("valid baseline"))
        .0;
    let provider = "AnThRoPiC";
    let role = config.roles.get_mut("claude").assert_value();
    role.nodes.push("local-win".into());
    role.providers = vec![provider.into()];
    config
        .nodes
        .get_mut("local-win")
        .assert_value()
        .providers
        .push(provider.into());
    config.aliases.get_mut("opus").assert_value().provider = provider.into();
    let executable = config.executables.get_mut("claude").assert_value();
    executable.supports_providers = vec![provider.into()];
    executable.local_enabled = true;
    assert_eq!(
        config
            .resolve(
                Role::Claude,
                Some("opus"),
                Some(Effort::High),
                Some("local-win")
            )
            .err()
            .assert_value()
            .code,
        ErrorCode::LocalAnthropicForbidden
    );
}

#[test]
fn local_anthropic_opt_in_warns_but_claude_stays_disabled() {
    let mut raw: Value = serde_json::from_slice(BASELINE).assert_value();
    raw["policies"]["allowLocalAnthropic"] = json!(true);
    raw["roles"]["claude"]["nodes"]
        .as_array_mut()
        .assert_value()
        .push(json!("local-win"));
    raw["nodes"]["local-win"]["providers"]
        .as_array_mut()
        .assert_value()
        .push(json!("anthropic"));
    let (config, issues) =
        load_config(&serde_json::to_vec(&raw).assert_value()).unwrap_or_else(|issues| {
            panic!("{}", serde_json::to_string_pretty(&issues).assert_value())
        });
    assert!(issues.iter().any(|issue| issue.rule == "V-19"
        && issue.level == IssueLevel::Warning
        && issue.path == "/policies/allowLocalAnthropic"));
    assert!(!config.executables["claude"].local_enabled);
    // Selection rejects the disabled local executable before verification or command lookup.
    assert_eq!(
        config
            .resolve(
                Role::Claude,
                Some("opus"),
                Some(Effort::High),
                Some("local-win")
            )
            .err()
            .assert_value()
            .code,
        ErrorCode::ExecutableDisabled
    );
}

#[test]
fn local_argv_keeps_profile_marker_and_effort_override_in_order() {
    let temp = tempfile::tempdir().assert_value();
    let command = temp.path().join("fake-exec.exe");
    fake_executable(&command);
    let mut raw: Value = serde_json::from_slice(BASELINE).assert_value();
    raw["executables"]["codex"]["command"] = json!(command);
    raw["aliases"]["sol"]["efforts"]["high"] = json!({"verified":"live","arg":"cli-high"});
    let config = load(&raw);
    let invocation = config.resolve(Role::Codex, None, None, None).assert_value();
    let expected = [
        "exec",
        "--json",
        "-m",
        "gpt-6.2-sol",
        "-c",
        "model_reasoning_effort=cli-high",
        "--sandbox",
        "read-only",
        "--skip-git-repo-check",
        "-",
    ];
    assert_eq!(
        invocation.args,
        expected.map(|s| ArgTemplate::Lit(s.into()))
    );
    assert_eq!(
        invocation.prompt_delivery,
        PromptDelivery::Stdin {
            arg_marker: Some("-".into())
        }
    );
    let mut forged = config.clone();
    forged
        .aliases
        .get_mut("sol")
        .assert_value()
        .efforts
        .get_mut("high")
        .assert_value()
        .verified = VerifiedLevel::Listed;
    let selection = &forged.routing.tiers["L2"]["codex"];
    assert!(!forged.routing_target_live("codex", selection));
    assert!(config.routing_target_live("codex", selection));
}

#[test]
fn runtime_args_check_span_containment_and_task_ids() {
    let parent = dunce::canonicalize(std::env::temp_dir())
        .assert_value()
        .join("arrangement-studio");
    fs::create_dir_all(&parent).assert_value();
    // A TempDir owns cleanup; an app span directory must have a UUID basename.
    let span_id = uuid::Uuid::now_v7().to_string();
    let span = tempfile::Builder::new()
        .prefix(&span_id)
        .rand_bytes(0)
        .tempdir_in(parent)
        .assert_value();
    let prompt = span.path().join("prompt.txt");
    fs::write(&prompt, "not part of argv").assert_value();
    let templates = [
        ArgTemplate::Runtime(RuntimeSlot::BridgeProject),
        ArgTemplate::Runtime(RuntimeSlot::PromptFile),
        ArgTemplate::Runtime(RuntimeSlot::TaskId),
    ];
    let mut runtime = RuntimeArgs {
        bridge_project: Some("team/studio".into()),
        task_id: Some("task:123".into()),
    };
    let rendered = render_args(
        &templates,
        ProgramKind::Exe,
        &runtime,
        Some(&prompt),
        &span_id,
    )
    .assert_value();
    assert_eq!(rendered[0], "team/studio");
    assert_eq!(
        rendered[1],
        dunce::canonicalize(&prompt).assert_value().into_os_string()
    );
    assert_eq!(rendered[2], "task:123");
    let alternate = span.path().join("not-the-prompt.txt");
    fs::write(&alternate, "wrong name in the right directory").assert_value();
    assert_eq!(
        render_args(
            &templates,
            ProgramKind::Exe,
            &runtime,
            Some(&alternate),
            &span_id
        )
        .err()
        .assert_value()
        .code,
        ErrorCode::UnsafeArgument
    );
    let outside = tempfile::NamedTempFile::new().assert_value();
    assert_eq!(
        render_args(
            &templates,
            ProgramKind::Exe,
            &runtime,
            Some(outside.path()),
            &span_id
        )
        .err()
        .assert_value()
        .code,
        ErrorCode::UnsafeArgument
    );
    runtime.task_id = Some("task/unsafe".into());
    assert_eq!(
        render_args(
            &templates,
            ProgramKind::Exe,
            &runtime,
            Some(&prompt),
            &span_id
        )
        .err()
        .assert_value()
        .code,
        ErrorCode::UnsafeArgument
    );
    runtime.bridge_project = None;
    assert_eq!(
        render_args(
            &templates,
            ProgramKind::Exe,
            &runtime,
            Some(&prompt),
            &span_id
        )
        .err()
        .assert_value()
        .code,
        ErrorCode::BridgeProjectUnmapped
    );
}
