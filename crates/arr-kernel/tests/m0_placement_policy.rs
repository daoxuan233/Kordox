#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

#[path = "support/policy.rs"]
mod policy_fixture;
use policy_fixture::PolicyFixture as _;

use std::{env, path::Path};

use arr_kernel::{
    aliases::{model::AliasConfig, validate::load_config},
    error::{AppError, ErrorCode},
    ipc::dto::{PolicyUpdateReq, Role},
    paths::AppPaths,
    policy::{
        DeviceScope, PlacementEffect, PlacementRule, PlacementSelector, PlacementTarget,
        PolicyEngine, PolicyPresetId, PolicyProfile, PolicyRules, RuleOrigin,
    },
    storage::{
        repo::devices::{DeviceEndpoint, DeviceRecord, SshMode},
        Storage,
    },
};
use serde_json::{json, Value};

type TestResult = Result<(), Box<dyn std::error::Error>>;
const DEFAULT_CONFIG: &[u8] = include_bytes!("../../../config/model-aliases.json");

fn paths(root: &Path) -> AppPaths {
    AppPaths {
        data_dir: root.into(),
        db_path: root.join("policy.db"),
        log_dir: root.into(),
        config_dir: root.into(),
        aliases_path: root.join("aliases.json"),
        temp_dir: root.join("tmp"),
        sandbox_work_dir: root.join("work"),
    }
}

fn config() -> Result<AliasConfig, &'static str> {
    load_config(DEFAULT_CONFIG)
        .map(|(config, _)| config)
        .map_err(|_| "invalid bundled config")
}

fn rule(id: &str, effect: PlacementEffect, device_scope: DeviceScope) -> PlacementRule {
    PlacementRule {
        id: id.into(),
        enabled: true,
        selector: PlacementSelector {
            provider: None,
            executable: None,
            model: None,
            device_scope,
        },
        effect,
        origin: RuleOrigin::User,
        reason: None,
    }
}

fn engine(placement_rules: Vec<PlacementRule>) -> PolicyEngine {
    PolicyEngine::new(PolicyProfile {
        id: PolicyPresetId::Custom,
        active: true,
        rules: PolicyRules {
            placement_rules,
            ..PolicyRules::default()
        },
        passthrough_allowlist: Default::default(),
        updated_at: 0,
    })
}

fn update(id: PolicyPresetId, placement_rules: Option<Vec<PlacementRule>>) -> PolicyUpdateReq {
    PolicyUpdateReq {
        confirm: None,
        id,
        rules: placement_rules.map(|placement_rules| PolicyRules {
            placement_rules,
            ..PolicyRules::default()
        }),
        passthrough_allowlist: None,
    }
}

fn policy_row(paths: &AppPaths, id: PolicyPresetId) -> rusqlite::Result<String> {
    rusqlite::Connection::open(&paths.db_path)?.query_row(
        "SELECT rules_json FROM policy_profiles WHERE id = ?1",
        [id.as_str()],
        |row| row.get(0),
    )
}

#[test]
fn placement_default_allows_all() -> TestResult {
    let policy = engine(Vec::new());
    for (provider, executable, model, node, local) in [
        (Some("anthropic"), "claude", Some("model"), "local", true),
        (Some("acme"), "driver", Some("other"), "paired", false),
        (None, "driver", None, "local", true),
    ] {
        policy.check_placement(
            PlacementTarget::new(provider, executable, model, node, local),
            &Value::Null,
            None,
        )?;
    }
    Ok(())
}

#[tokio::test]
async fn deny_rule_blocks_with_rule_id() -> TestResult {
    let temp = tempfile::tempdir()?;
    let storage = Storage::init(&paths(temp.path()))?;
    let mut deny = rule("block-model", PlacementEffect::Deny, DeviceScope::Local);
    deny.selector.provider = Some("openai".into());
    deny.selector.executable = Some("codex".into());
    deny.selector.model = Some("gpt-6.?-sol".into());
    storage
        .confirm_policy(update(PolicyPresetId::Custom, Some(vec![deny])))
        .await?;
    let config = PolicyEngine::runtime_config(&storage, &config()?).await?;
    for error in [
        config.resolve(Role::Codex, Some("sol"), None, None).err(),
        config.preview(Role::Codex, Some("sol"), None, None).err(),
    ] {
        let error = error.ok_or("selected placement should have been denied")?;
        assert_eq!(error.code, ErrorCode::PlacementRuleDenied);
        assert_eq!(error.detail, Some(json!({"ruleId": "block-model"})));
    }
    assert_eq!(
        config
            .preview(Role::Codex, Some("astra"), None, None)?
            .program,
        "codex"
    );
    Ok(())
}

#[tokio::test]
async fn confirm_rule_requires_confirm_gate() -> TestResult {
    let temp = tempfile::tempdir()?;
    let storage = Storage::init(&paths(temp.path()))?;
    let mut rule = rule(
        "confirm-device",
        PlacementEffect::Confirm,
        DeviceScope::Device("local".into()),
    );
    rule.reason = Some("Confirm use of this device".into());
    storage
        .confirm_policy(update(PolicyPresetId::Custom, Some(vec![rule])))
        .await?;
    let config = PolicyEngine::runtime_config(&storage, &config()?).await?;
    let challenge = |alias| -> Result<Value, AppError> {
        let error = config
            .preview(Role::Codex, Some(alias), None, None)
            .err()
            .ok_or_else(|| {
                AppError::new(ErrorCode::InvalidArgument, "Placement unexpectedly passed")
            })?;
        assert_eq!(error.code, ErrorCode::ConfirmationRequired);
        assert!(!error.retryable);
        Ok(error.detail.unwrap_or_default())
    };
    let first = challenge("sol")?;
    assert_eq!(first["reason"], "placement_confirm");
    assert_eq!(first["ruleId"], "confirm-device");
    assert_eq!(first["summary"], "Confirm use of this device");
    assert_eq!(first["digest"].as_str().map(str::len), Some(64));
    assert_eq!(first, challenge("sol")?);
    assert_ne!(first["digest"], challenge("astra")?["digest"]);
    Ok(())
}

#[test]
fn first_enabled_match_wins() -> TestResult {
    let mut ignored = rule("disabled", PlacementEffect::Deny, DeviceScope::Any);
    ignored.enabled = false;
    let allow = rule(
        "approved-device",
        PlacementEffect::Allow,
        DeviceScope::Device("paired".into()),
    );
    let mut deny = rule("other-remote", PlacementEffect::Deny, DeviceScope::Remote);
    deny.selector.model = Some("team/*-rev?".into());
    let policy = engine(vec![ignored, allow, deny]);
    let check = |model, node, local| {
        policy.check_placement(
            PlacementTarget::new(Some("acme"), "driver", model, node, local),
            &Value::Null,
            None,
        )
    };
    check(Some("team/model-rev2"), "paired", false)?;
    check(Some("team/model-rev2"), "local", true)?;
    check(Some("team/model-rev12"), "elsewhere", false)?;
    check(None, "elsewhere", false)?;
    assert_eq!(
        check(Some("team/model-rev2"), "elsewhere", false)
            .err()
            .map(|e| e.code),
        Some(ErrorCode::PlacementRuleDenied)
    );
    Ok(())
}

#[tokio::test]
async fn legacy_false_migrates_to_migrated_rule() -> TestResult {
    let temp = tempfile::tempdir()?;
    let paths = paths(temp.path());
    let db = Storage::init(&paths)?;
    let sql = rusqlite::Connection::open(&paths.db_path)?;
    sql.execute_batch("UPDATE policy_profiles SET active = 0; UPDATE policy_profiles SET active = 1 WHERE id = 'strict';")?;
    let stored = policy_row(&paths, PolicyPresetId::Strict)?;
    let policy = db.active_policy().await?;
    let [migrated] = policy.rules.placement_rules.as_slice() else {
        return Err("expected one migrated rule".into());
    };
    assert_eq!(migrated.id, "migrated-local-anthropic");
    assert!(migrated.enabled);
    assert_eq!(migrated.origin, RuleOrigin::Migrated);
    assert_eq!(migrated.effect, PlacementEffect::Deny);
    assert_eq!(migrated.selector.provider.as_deref(), Some("anthropic"));
    assert_eq!(migrated.selector.device_scope, DeviceScope::Local);
    assert_eq!(stored, policy_row(&paths, PolicyPresetId::Strict)?);
    let engine = PolicyEngine::new(policy);
    assert!(engine
        .check_placement(
            PlacementTarget::new(Some("anthropic"), "claude", None, "local", true),
            &Value::Null,
            None
        )
        .is_err());
    engine.check_placement(
        PlacementTarget::new(Some("anthropic"), "claude", None, "paired", false),
        &Value::Null,
        None,
    )?;
    let saved = db
        .confirm_policy(update(PolicyPresetId::Custom, Some(Vec::new())))
        .await?;
    assert!(saved.rules.placement_rules.is_empty());
    PolicyEngine::new(db.active_policy().await?).check_placement(
        PlacementTarget::new(Some("anthropic"), "claude", None, "local", true),
        &Value::Null,
        None,
    )?;
    Ok(())
}

#[tokio::test]
async fn legacy_true_migrates_to_no_rule() -> TestResult {
    let temp = tempfile::tempdir()?;
    let paths = paths(temp.path());
    let db = Storage::init(&paths)?;
    let original = policy_row(&paths, PolicyPresetId::Standard)?;
    let profile = db.active_policy().await?;
    assert_eq!(profile.id, PolicyPresetId::Standard);
    assert!(profile.rules.placement_rules.is_empty());
    assert_eq!(original, policy_row(&paths, PolicyPresetId::Standard)?);
    Ok(())
}

#[tokio::test]
async fn presets_contain_no_vendor_rules() -> TestResult {
    let temp = tempfile::tempdir()?;
    let db = Storage::init(&paths(temp.path()))?;
    for preset in [
        PolicyPresetId::Standard,
        PolicyPresetId::Strict,
        PolicyPresetId::Custom,
    ] {
        let profile = db.confirm_policy(update(preset, None)).await?;
        assert!(profile.rules.placement_rules.is_empty());
        PolicyEngine::new(profile).check_placement(
            PlacementTarget::new(Some("anthropic"), "claude", None, "local", true),
            &Value::Null,
            None,
        )?;
    }
    Ok(())
}

#[tokio::test]
async fn local_anthropic_cli_resolves_under_standard() -> TestResult {
    let temp = tempfile::tempdir()?;
    let db = Storage::init(&paths(temp.path()))?;
    let program = dunce::canonicalize(env::current_exe()?)?;
    let mut config = config()?;
    config
        .executables
        .get_mut("claude")
        .ok_or("missing driver")?
        .command = Some(program.to_string_lossy().into_owned());
    let runtime = PolicyEngine::runtime_config(&db, &config).await?;
    let invocation = runtime.resolve(Role::Claude, None, None, None)?;
    assert_eq!(invocation.executable, "claude");
    assert_eq!(invocation.node, "local");
    assert_eq!(invocation.program, program);
    Ok(())
}

#[tokio::test]
async fn apply_injects_no_vendor_env() -> TestResult {
    let temp = tempfile::tempdir()?;
    let db = Storage::init(&paths(temp.path()))?;
    let mut base = config()?;
    let claude = base.executables.get_mut("claude").ok_or("missing driver")?;
    claude.local_enabled = false;
    claude.probe = None;
    assert!(claude.env.set.is_empty());
    let allowlist = [("claude".into(), vec!["FIXTURE_API_KEY".into()])]
        .into_iter()
        .collect::<arr_kernel::policy::PassthroughAllowlist>();
    let req = |id| PolicyUpdateReq {
        passthrough_allowlist: Some(allowlist.clone()),
        ..update(id, None)
    };
    for id in [PolicyPresetId::Standard, PolicyPresetId::Strict] {
        db.confirm_policy(req(id)).await?;
        let runtime = PolicyEngine::runtime_config(&db, &base).await?;
        assert!(runtime.executables["claude"].env.set.is_empty());
        assert!(!runtime.executables["claude"].local_enabled);
        assert!(runtime.executables["claude"].probe.is_none());
        assert_eq!(runtime.roles["claude"].nodes, base.roles["claude"].nodes);
        assert_eq!(
            runtime.nodes["local"].providers,
            base.nodes["local"].providers
        );
        let names = runtime.policies.passthrough_for("claude");
        if id == PolicyPresetId::Strict {
            assert!(names.is_empty());
        } else {
            assert_eq!(names, ["FIXTURE_API_KEY"]);
        }
    }
    Ok(())
}

#[tokio::test]
async fn policy_save_drops_legacy_key() -> TestResult {
    let temp = tempfile::tempdir()?;
    let paths = paths(temp.path());
    let db = Storage::init(&paths)?;
    for id in [PolicyPresetId::Strict, PolicyPresetId::Standard] {
        let saved = db.confirm_policy(update(id, Some(Vec::new()))).await?;
        assert!(saved.rules.placement_rules.is_empty());
        assert_eq!(
            serde_json::from_str::<Value>(&policy_row(&paths, id)?)?,
            json!({"placementRules": []})
        );
    }
    let reopened = Storage::init(&paths)?;
    assert!(reopened
        .list_policy_profiles()
        .await?
        .iter()
        .all(|p| p.rules.placement_rules.is_empty()));
    Ok(())
}

#[tokio::test]
async fn unassigned_role_uses_only_a_compatible_allowed_remote_default() -> TestResult {
    let temp = tempfile::tempdir()?;
    let db = Storage::init(&paths(temp.path()))?;
    let mut base = config()?;
    let role = base.roles.get_mut("codex").ok_or("missing role")?;
    role.default.node.clear();
    role.nodes.clear();
    let (first, second) = ("a".repeat(64), "b".repeat(64));
    for (id, target) in [(&first, "fixture-a"), (&second, "fixture-b")] {
        db.upsert_device(
            DeviceRecord {
                id: id.into(),
                display_name: target.into(),
                os: "linux".into(),
                arch: "x86_64".into(),
                endpoint: DeviceEndpoint::Ssh {
                    target: target.into(),
                    port: None,
                    mode: SshMode::Direct,
                },
                pubkey: None,
                enabled: true,
                last_seen_at: Some(1),
            },
            Some(vec![arr_cnp::node::DriverProbeResult {
                driver_id: "codex".into(),
                resolved_path: "/usr/bin/codex".into(),
                version: None,
                models: vec!["gpt-6.2-sol".into()],
                providers: vec!["openai".into()],
                last_probed_at: 1,
            }]),
        )
        .await?;
    }
    let reject = rule(
        "skip-first",
        PlacementEffect::Confirm,
        DeviceScope::Device(first.clone()),
    );
    db.confirm_policy(update(PolicyPresetId::Custom, Some(vec![reject])))
        .await?;
    let runtime = PolicyEngine::runtime_config(&db, &base).await?;
    assert_eq!(runtime.resolve(Role::Codex, None, None, None)?.node, second);
    assert_eq!(
        runtime
            .preview(Role::Codex, None, None, Some(&first))
            .err()
            .map(|e| e.code),
        Some(ErrorCode::ConfirmationRequired)
    );
    base.routing.fallback.auto = false;
    let runtime = PolicyEngine::runtime_config(&db, &base).await?;
    assert_eq!(
        runtime
            .resolve(Role::Codex, None, None, None)
            .err()
            .map(|e| e.code),
        Some(ErrorCode::NodeUnavailable)
    );
    Ok(())
}
