#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]
#[path = "../../tools/test_support/mod.rs"]
mod test_support;
use test_support::AssertValue as _;

use std::{collections::BTreeSet, env, fs, time::Duration};

use arrangement_studio::{
    aliases::{model::AliasConfig, validate::load_config},
    ipc::dto::{AliasIssue, Effort, IssueLevel, Role, VerifiedLevel},
    runner::contract::RunnerKind,
};
use serde::Deserialize;
use serde_json::{json, Value};

const BASELINE: &str = include_str!("fixtures/aliases/baseline-v2.0.json");
const BUNDLED: &[u8] = include_bytes!("../../config/model-aliases.json");
const SCHEMA: &str = include_str!("../../config/model-aliases.schema.json");

#[derive(Deserialize)]
struct Case {
    rule: String,
    path: String,
    #[serde(default)]
    value: Value,
    copy: Option<String>,
    #[serde(default)]
    warning: bool,
}

fn assert_schema_valid(bytes: &[u8]) {
    let schema: Value = serde_json::from_str(SCHEMA).assert_value();
    let config: Value = serde_json::from_slice(bytes).assert_value();
    let validator = jsonschema::draft202012::new(&schema).assert_value();
    assert!(
        validator.is_valid(&config),
        "{:?}",
        validator.iter_errors(&config).collect::<Vec<_>>()
    );
}

fn load_without_errors(bytes: &[u8]) -> (AliasConfig, Vec<AliasIssue>) {
    let (config, issues) = load_config(bytes).unwrap_or_else(|issues| {
        panic!("{}", serde_json::to_string_pretty(&issues).assert_value());
    });
    assert!(issues.iter().all(|issue| issue.level != IssueLevel::Error));
    (config, issues)
}

#[test]
fn neutral_baseline_fixture_validates() {
    assert_schema_valid(BASELINE.as_bytes());
    let (_, issues) = load_without_errors(BASELINE.as_bytes());
    assert!(!issues.iter().any(|issue| issue.rule == "V-15"));
}

#[test]
fn executable_reads_agents_md_uses_the_verified_level_schema() {
    let mut raw: Value = serde_json::from_str(BASELINE).assert_value();
    raw["executables"]["codex"]["readsAgentsMd"] = json!("live");
    let bytes = serde_json::to_vec(&raw).assert_value();
    assert_schema_valid(&bytes);
    let (config, issues) = load_without_errors(&bytes);
    assert_eq!(
        config.executables["codex"].reads_agents_md,
        Some(VerifiedLevel::Live)
    );
    assert!(!issues.iter().any(|issue| issue.rule == "V-15"));
    raw["executables"]["codex"]["readsAgentsMd"] = json!(true);
    let schema: Value = serde_json::from_str(SCHEMA).assert_value();
    assert!(!jsonschema::draft202012::new(&schema)
        .assert_value()
        .is_valid(&raw));
}

#[test]
fn bundled_config_supports_the_configured_local_providers() {
    assert_schema_valid(BUNDLED);
    let (config, _) = load_without_errors(BUNDLED);
    assert!(config.executables["claude"].local_enabled);
    assert_eq!(config.roles["claude"].default.node, "local");
    assert!(config.nodes["local"]
        .providers
        .iter()
        .any(|id| id == "anthropic"));
}

#[test]
fn undefined_policy_fields_are_rejected_by_schema_and_loader() {
    let mut config: Value = serde_json::from_slice(BUNDLED).assert_value();
    config["policies"]["unexpectedOption"] = json!(true);
    let schema: Value = serde_json::from_str(SCHEMA).assert_value();
    assert!(!jsonschema::draft202012::new(&schema)
        .assert_value()
        .is_valid(&config));
    assert!(serde_json::from_value::<AliasConfig>(config.clone()).is_err());
    let issues = load_config(&serde_json::to_vec(&config).assert_value())
        .err()
        .assert_value();
    assert!(issues.iter().any(
        |issue| issue.path == "/policies/unexpectedOption" && issue.level == IssueLevel::Error
    ));
}

#[test]
fn d2_evidence_backfill_validates_resolves_and_previews() {
    let temp = tempfile::tempdir().assert_value();
    let program = dunce::canonicalize(env::current_exe().assert_value()).assert_value();

    let mut raw: Value = serde_json::from_str(BASELINE).assert_value();
    let evidence = [
        ("hydrogen", "low", "node:local"),
        ("opus", "xhigh", "node:remote-a"),
        ("sol", "xhigh", "node:local"),
    ];
    for (alias, effort, via) in evidence {
        raw["aliases"][alias]["efforts"][effort]["verified"] = json!("live");
        raw["aliases"][alias]["efforts"][effort]["verifiedVia"] = json!(via);
    }
    raw["roles"]["codex"]["default"] = json!({"alias":"sol","effort":"xhigh","node":"local"});
    raw["routing"]["tiers"]["L2"]["codex"] = json!({"alias":"sol","effort":"xhigh"});

    // Use local files for command discovery; the test does not launch a CLI.
    raw["executables"]["agy"]["command"] = json!(program);
    raw["executables"]["codex"]["command"] = json!(program);
    raw["runners"]["test-remote"]["timeoutSec"] = json!(1980);

    let path = temp.path().join("model-aliases.json");
    fs::write(&path, serde_json::to_vec(&raw).assert_value()).assert_value();
    let bytes = fs::read(&path).assert_value();
    assert_schema_valid(&bytes);
    let (config, issues) = load_without_errors(&bytes);
    assert!(!issues.iter().any(|issue| issue.rule == "V-10"
        && matches!(
            issue.path.as_str(),
            "/routing/tiers/L2/codex" | "/routing/tiers/L3/claude"
        )));
    for (alias, effort, via) in evidence {
        let proof = &config.aliases[alias].efforts[effort];
        assert_eq!(proof.verified, VerifiedLevel::Live);
        assert_eq!(proof.verified_via.as_deref(), Some(via));
    }
    for (role, alias, effort, cli_model, runner) in [
        (
            Role::Controller,
            "hydrogen",
            Effort::Low,
            "gemini-4-hydrogen-low",
            RunnerKind::Local,
        ),
        (
            Role::Claude,
            "opus",
            Effort::Xhigh,
            "claude-opus-5-5",
            RunnerKind::from("test-remote"),
        ),
        (
            Role::Codex,
            "sol",
            Effort::Xhigh,
            "gpt-6.2-sol",
            RunnerKind::Local,
        ),
    ] {
        let (resolved, warnings) = config
            .resolve_with_warnings(role, None, None, None)
            .assert_value();
        assert_eq!(resolved.alias, alias);
        assert_eq!(resolved.effort, effort);
        assert_eq!(resolved.cli_model, cli_model);
        assert_eq!(resolved.runner, runner);
        let preview = config.preview(role, None, None, None).assert_value();
        if runner == RunnerKind::Local {
            assert_eq!(resolved.program, program);
            assert_eq!(preview.resolved_path.as_deref(), program.to_str());
            assert!(preview.args.iter().any(|arg| arg == cli_model));
        } else {
            assert!(resolved.program.as_os_str().is_empty());
            assert_eq!(preview.resolved_path, None);
            assert!(preview.args.is_empty());
        }
        assert!(!preview
            .warnings
            .iter()
            .chain(&warnings)
            .any(|warning| warning.contains("pending verification")
                || warning.contains("not been tested live")));
        if runner == RunnerKind::from("test-remote") {
            assert_eq!(resolved.timeout, Duration::from_secs(1980));
            assert_eq!(preview.prompt_delivery, "file-ref");
        }
    }
}

#[test]
fn negative_fixtures_cover_every_rule() {
    let cases: Vec<Case> =
        serde_json::from_str(include_str!("fixtures/aliases/invalid.json")).assert_value();
    let mut covered = BTreeSet::new();
    for case in cases {
        covered.insert(case.rule.clone());
        let mut value: Value = serde_json::from_str(BASELINE).assert_value();
        let replacement = case
            .copy
            .map(|source| value.pointer(&source).assert_value().clone())
            .unwrap_or(case.value);
        let (parent, key) = case.path.rsplit_once('/').assert_value();
        value
            .pointer_mut(parent)
            .assert_value()
            .as_object_mut()
            .assert_value()
            .insert(key.into(), replacement);
        let result = load_config(&serde_json::to_vec(&value).assert_value());
        assert_eq!(result.is_ok(), case.warning, "{} {}", case.rule, case.path);
        let issues = match result {
            Ok((_, issues)) | Err(issues) => issues,
        };
        let report = serde_json::to_string_pretty(&issues).assert_value();
        let expected_level = if case.warning {
            IssueLevel::Warning
        } else {
            IssueLevel::Error
        };
        assert!(
            issues
                .iter()
                .any(|issue| issue.rule == case.rule && issue.level == expected_level),
            "{} {}: {report}",
            case.rule,
            case.path
        );
        assert!(!report.contains("must-not-appear-in-issues"));
    }
    assert_eq!(
        covered,
        (1..=20).map(|rule| format!("V-{rule:02}")).collect()
    );
}

#[test]
fn strip_floor_is_case_insensitive_and_json_only_extends_it() {
    let mut config: Value = serde_json::from_str(BASELINE).assert_value();
    config["policies"]["envStrip"] = json!({
        "patterns": ["*_api_key", "TEAM_*_TOKEN"],
        "names": ["anthropic_auth_token", "EXTRA_SECRET"]
    });
    config["runners"]["test-remote"]["env"]["set"] = json!({"TEAM_a_token": "secret"});
    match load_config(&serde_json::to_vec(&config).assert_value()) {
        Err(issues) => assert!(issues
            .iter()
            .any(|issue| issue.rule == "V-18" && issue.path == "/runners/test-remote/env/set")),
        Ok(_) => panic!("additional strip patterns must be enforced"),
    }
    config["runners"]["test-remote"]["env"]["set"] = json!({});
    config["notes"] = json!("a root note");
    config["roles"]["notes"] = json!("a map note");
    config["executables"]["agy"]["invoke"]["prompt"]["notes"] = json!("a nested note");
    let (_, issues) = load_config(&serde_json::to_vec(&config).assert_value())
        .unwrap_or_else(|_| panic!("valid config"));
    assert!(!issues
        .iter()
        .any(|issue| matches!(issue.rule.as_str(), "V-15" | "V-18")));
}
