#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[path = "support/policy.rs"]
mod policy_fixture;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

use std::{sync::Arc, time::Duration};

use arr_cnp::node::DriverProbeResult;
use arr_kernel::{
    aliases::{
        model::{AliasConfig, SeatMode},
        validate::load_config,
    },
    approval::guard::desktop_owner,
    config_v3::initialize_v3_overrides,
    error::ErrorCode,
    ipc::dto::*,
    orchestrator::{workflow::*, OrchestratorEngine},
    policy::{
        DeviceScope, PlacementEffect, PlacementRule, PlacementSelector, PolicyEngine, RuleOrigin,
    },
    runner::{self, contract::RunProfile},
    runs::RunService,
    storage::{
        lane,
        repo::devices::{DeviceEndpoint, DeviceRecord, SshMode},
    },
};
use policy_fixture::PolicyFixture as _;
use serde_json::{json, Value};
use support::{Lab, Result as Test};

const BUNDLED: &[u8] = include_bytes!("../../../config/model-aliases.json");
const OLD: &[u8] = include_bytes!("../../../src-tauri/tests/fixtures/aliases/baseline-v2.0.json");

fn load(bytes: &[u8]) -> Test<AliasConfig> {
    let (config, issues) = load_config(bytes).map_err(|issues| json!(issues).to_string())?;
    assert!(!issues.iter().any(|issue| issue.rule == "V-15"));
    Ok(config)
}

#[test]
fn new_installs_are_neutral_but_omitted_mode_preserves_legacy_lists() -> Test {
    let temp = tempfile::tempdir()?;
    let path = temp.path().join("overrides.json");
    initialize_v3_overrides(&path)?;
    let raw: Value = serde_json::from_slice(BUNDLED)?;
    for config in [load(BUNDLED)?, load(&std::fs::read(path)?)?] {
        assert_eq!(config.routing.seat_mode, SeatMode::Neutral);
        let enabled: Vec<_> = config
            .aliases
            .iter()
            .filter(|(_, alias)| alias.enabled)
            .map(|(id, _)| id.clone())
            .collect();
        for slot in lane::LANES {
            let id = lane::lane_code(slot);
            let role = &config.roles[id];
            assert_eq!(role.aliases, enabled);
            assert!(enabled
                .iter()
                .all(|id| role.providers.contains(&config.aliases[id].provider)));
            assert_eq!(role.efforts, config.efforts);
            assert_eq!(role.nodes, ["local"]);
            let default = &raw["roles"][id]["default"];
            assert_eq!(role.default.alias, default["alias"]);
            assert_eq!(role.default.node, default["node"]);
            assert_eq!(role.default.effort, default["effort"]);
        }
    }

    let mut old: Value = serde_json::from_slice(OLD)?;
    for mode in [None, Some("legacy")] {
        if let Some(mode) = mode {
            old["routing"]["seatMode"] = json!(mode);
        }
        let config = load(&serde_json::to_vec(&old)?)?;
        assert_eq!(config.routing.seat_mode, SeatMode::Legacy);
        for (id, role) in &config.roles {
            let original = &old["roles"][id];
            assert_eq!(json!(role.providers), original["providers"]);
            assert_eq!(json!(role.aliases), original["aliases"]);
            assert_eq!(json!(role.nodes), original["nodes"]);
            assert_eq!(json!(role.efforts), original["efforts"]);
        }
        assert_eq!(
            config
                .preview(
                    Role::Controller,
                    Some("opus"),
                    Some(Effort::High),
                    Some("remote-a")
                )
                .err()
                .map(|e| e.code),
            Some(ErrorCode::AliasNotAllowedForRole)
        );
    }
    old["routing"]["seatMode"] = json!("unknown");
    assert!(load_config(&serde_json::to_vec(&old)?).is_err());
    Ok(())
}

#[test]
fn neutral_validates_references_and_resolves_partial_nodes_before_runtime() -> Test {
    let mut raw: Value = serde_json::from_slice(OLD)?;
    raw["roles"]["controller"]["aliases"] = json!(["hydrogen", "fable"]);
    raw["roles"]["controller"]["nodes"] = json!(["local", "remote-a"]);
    let rejected = load_config(&serde_json::to_vec(&raw)?)
        .err()
        .ok_or("legacy")?;
    for rule in ["V-07", "V-09"] {
        assert!(rejected.iter().any(|issue| issue.rule == rule));
    }
    raw["routing"]["seatMode"] = json!("neutral");
    raw["aliases"]["opus"]["efforts"]["high"]["verified"] = json!("live");
    raw["roles"]["controller"]["default"] =
        json!({"alias":"opus", "effort":"high", "node":"remote-a"});
    let config = load(&serde_json::to_vec(&raw)?)?;
    let invocation = config.resolve(Role::Controller, None, None, None)?;
    assert_eq!(invocation.node, "remote-a");
    assert_eq!(invocation.executable, "claude");
    assert_eq!(invocation.role, Role::Controller);
    assert!(config
        .roles
        .values()
        .all(|r| r.nodes == ["local", "remote-a"]));

    for (path, value, rule) in [
        ("/roles/controller/aliases", json!(["missing"]), "V-07"),
        ("/roles/controller/nodes", json!(["missing"]), "V-09"),
        ("/nodes/remote-a/agents", json!(["codex"]), "V-09"),
        ("/roles/controller/default/node", json!("local"), "V-08"),
    ] {
        let mut invalid = raw.clone();
        *invalid.pointer_mut(path).ok_or("field")? = value;
        let issues = load_config(&serde_json::to_vec(&invalid)?)
            .err()
            .ok_or("accepted invalid route")?;
        assert!(issues.iter().any(|i| i.rule == rule), "{path}");
    }
    raw["nodes"]["remote-a"]["enabled"] = json!(false);
    let (config, issues) = load_config(&serde_json::to_vec(&raw)?).map_err(|_| "disabled node")?;
    assert!(issues
        .iter()
        .any(|i| i.rule == "V-08" && i.level == IssueLevel::Warning));
    assert_eq!(config.roles["controller"].nodes, ["local"]);
    assert_eq!(config.roles["controller"].default.node, "remote-a");
    Ok(())
}

async fn device(
    lab: &Lab,
    index: u8,
    driver: &str,
    provider: &str,
    models: &[&str],
) -> Test<String> {
    let name = format!("mac-{index}");
    let id = format!("{index:064x}");
    lab.db
        .upsert_device(
            DeviceRecord {
                id: id.clone(),
                display_name: name.clone(),
                os: "macos".into(),
                arch: "aarch64".into(),
                endpoint: DeviceEndpoint::Ssh {
                    target: name,
                    port: None,
                    mode: SshMode::Asnode,
                },
                pubkey: None,
                enabled: true,
                last_seen_at: Some(1),
            },
            Some(vec![DriverProbeResult {
                driver_id: driver.into(),
                resolved_path: format!("/usr/bin/{driver}"),
                version: None,
                models: models.iter().map(|m| (*m).to_owned()).collect(),
                providers: if provider.is_empty() {
                    vec![]
                } else {
                    vec![provider.into()]
                },
                last_probed_at: 1,
            }]),
        )
        .await?;
    Ok(id)
}

#[tokio::test]
async fn shared_cli_keeps_each_device_and_custom_routes_in_every_slot() -> Test {
    let lab = Lab::new()?;
    let first = device(&lab, 1, "claude", "anthropic", &["shared"]).await?;
    let second = device(&lab, 2, "claude", "anthropic", &[]).await?;
    let third = device(&lab, 3, "claude", "anthropic", &["shared"]).await?;
    let fourth = device(&lab, 4, "codex", "", &[]).await?;
    let mut legacy: Value = serde_json::from_slice(BUNDLED)?;
    legacy["routing"]["seatMode"] = json!("legacy");
    let legacy =
        PolicyEngine::runtime_config(&lab.db, &load(&serde_json::to_vec(&legacy)?)?).await?;
    assert_eq!(legacy.roles["controller"].nodes, ["local"]);
    assert!(legacy.roles["claude"].nodes.contains(&second));
    lab.db.upsert_custom_driver(serde_json::from_value(json!({
        "id":"fixture", "displayName":"Fixture", "command":std::env::current_exe()?,
        "defaultModel":"sample",
        "invoke":{"baseArgs":[], "promptDelivery":{"mode":"stdin"}, "outputParser":"plain-text"},
        "profiles":{"readonly":{"extraArgs":[]}}
    }))?, true).await?;
    let base = load(BUNDLED)?;
    let config = PolicyEngine::runtime_config(&lab.db, &base).await?;
    for slot in lane::LANES
        .into_iter()
        .chain([Slot::Synthesizer, Slot::Verifier])
    {
        let role = lane::role(slot);
        let settings = &config.roles[lane::lane_code(slot)];
        assert_eq!(settings.nodes.len(), 5);
        assert_eq!(settings.default.node, "local");
        assert_eq!(
            settings
                .aliases
                .iter()
                .filter(|id| *id == "remote/claude/shared")
                .count(),
            1
        );
        for id in [&first, &second, &third] {
            let r = config.resolve(role, Some("opus"), Some(Effort::High), Some(id))?;
            assert_eq!(&r.node, id);
            assert_eq!(r.executable, "claude");
        }
        for id in [&first, &third] {
            let r = config.resolve(
                role,
                Some("remote/claude/shared"),
                Some(Effort::Low),
                Some(id),
            )?;
            assert_eq!(&r.node, id);
            assert_eq!(r.cli_model, "shared");
        }
        let r = config.resolve(role, Some("sol"), Some(Effort::High), Some(&fourth))?;
        assert_eq!(r.node, fourth);
        assert_eq!(
            config.resolve(role, Some("fixture"), None, None)?.node,
            "local"
        );
        assert_eq!(
            config
                .preview(role, Some("sol"), Some(Effort::High), Some(&second))
                .err()
                .map(|e| e.code),
            Some(ErrorCode::NodeUnavailable)
        );
    }
    lab.db.set_device_enabled(&first, false).await?;
    let refreshed = PolicyEngine::runtime_config(&lab.db, &base).await?;
    assert!(refreshed
        .roles
        .values()
        .all(|r| !r.nodes.contains(&first) && r.nodes.contains(&third)));
    assert_eq!(base.nodes.len(), 1);
    Ok(())
}

#[tokio::test]
async fn probe_and_resolve_enforce_placement_for_the_requested_alias_and_device() -> Test {
    let lab = Lab::new()?;
    let mut raw: Value = serde_json::from_slice(BUNDLED)?;
    raw["aliases"]["unbound"] = raw["aliases"]["sol"].clone();
    raw["aliases"]["unbound"]["cliModel"] = json!("new-model");
    raw["aliases"]["unbound"]["efforts"] = json!({"high": {"verified": "live"}});
    let base: AliasConfig = serde_json::from_value(raw)?;
    let mut rules = Vec::new();
    for i in 1..=2 {
        let id = device(&lab, i, "codex", "openai", &[]).await?;
        rules.push(PlacementRule {
            id: format!("verify-{i}"),
            enabled: true,
            selector: PlacementSelector {
                provider: None,
                executable: Some("codex".into()),
                model: Some("new-model".into()),
                device_scope: DeviceScope::Device(id),
            },
            effect: if i == 1 {
                PlacementEffect::Confirm
            } else {
                PlacementEffect::Deny
            },
            origin: RuleOrigin::User,
            reason: None,
        });
    }
    lab.db
        .confirm_policy(PolicyUpdateReq {
            id: PolicyPresetId::Custom,
            rules: Some(PolicyRules {
                placement_rules: rules.clone(),
                ..Default::default()
            }),
            passthrough_allowlist: None,
            confirm: None,
        })
        .await?;
    let config = PolicyEngine::runtime_config(&lab.db, &base).await?;
    for rule in rules {
        let DeviceScope::Device(device_id) = rule.selector.device_scope else {
            return Err("device scope".into());
        };
        let request = ExeCapsProbeReq {
            executable_id: "codex".into(),
            device_id: device_id.clone(),
            alias_id: Some("unbound".into()),
            request_id: arr_kernel::ids::new_id(),
            confirm: None,
        };
        let probe = lab
            .db
            .exe_caps_probe(desktop_owner(), request, &base, &runner::local_only())
            .await;
        let route = config.resolve(
            Role::Controller,
            Some("unbound"),
            Some(Effort::High),
            Some(&device_id),
        );
        for error in [probe.err(), route.err()] {
            let error = error.ok_or("placement bypassed")?;
            let expected = if rule.effect == PlacementEffect::Deny {
                ErrorCode::PlacementRuleDenied
            } else {
                ErrorCode::ConfirmationRequired
            };
            assert_eq!(error.code, expected);
            assert_eq!(error.detail.ok_or("gate")?["ruleId"], rule.id);
        }
    }
    Ok(())
}

#[tokio::test]
async fn explicit_controller_seat_dispatches_readonly_without_write_caps_or_fallback() -> Test {
    let lab = Lab::new()?;
    let mut raw: Value = serde_json::from_slice(BUNDLED)?;
    raw["executables"]["codex"]["command"] = json!(std::env::current_exe()?);
    let base = Arc::new(load(&serde_json::to_vec(&raw)?)?);
    let runtime = PolicyEngine::seat_config(&lab.db, &base).await?;
    assert!(lab.db.exe_caps_list().await?.is_empty());
    assert_eq!(
        runtime
            .resolve_with_profile(
                Role::Controller,
                Some("sol"),
                Some(Effort::High),
                Some("local"),
                RunProfile::SandboxWrite
            )
            .err()
            .map(|e| e.code),
        Some(ErrorCode::ExecutionModeForbidden)
    );
    let seat = ExecutionSeat {
        executable_id: "codex".into(),
        alias_id: "sol".into(),
        effort: Effort::High,
        device_id: "local".into(),
    };
    let mut spec = builtin_layout_design_template();
    spec.id = "neutral-summary".into();
    spec.builtin = false;
    spec.edges.clear();
    spec.gates.clear();
    spec.dispatcher.enabled = false;
    spec.nodes.retain(|n| n.id == "summarize");
    spec.nodes[0].role_slot = Some("controller".into());
    spec.nodes[0].binding = Some(NodeBinding {
        seats: vec![seat.clone()],
        ..Default::default()
    });
    let spec = lab.db.save_workflow_template(spec).await?;
    let (tx, mut events) = tokio::sync::mpsc::unbounded_channel();
    let engine = OrchestratorEngine::new(
        lab.db.clone(),
        RunService::new(&lab.paths, |_| {}),
        runner::local_with_exec(fake_exec::fake()),
    )
    .with_emitter(move |e| {
        let _ = tx.send(e.data);
    });
    engine
        .start(
            base,
            OrchStartReq {
                session_id: "p1".into(),
                workflow_id: Some(spec.id),
                prompt: "Summarize.".into(),
                refs: vec![],
                review: None,
                mode: RouteMode::Auto,
                pins: Default::default(),
                execution: ExecutionMode::PlanOnly,
                write_isolation: None,
                isolation: None,
                budget: None,
                confirm: None,
            },
        )
        .await?;
    let done = tokio::time::timeout(Duration::from_secs(15), async {
        while let Some(view) = events.recv().await {
            if view.ended_at.is_some() || view.state == OrchestrationState::AwaitingDecision {
                return Some(view);
            }
        }
        None
    })
    .await?
    .ok_or("missing result")?;
    engine.shutdown().await;
    assert_eq!(
        done.state,
        OrchestrationState::Completed,
        "{:?}",
        done.error_message
    );
    assert_eq!(done.route[0].role, Role::Controller);
    assert_eq!(done.route[0].seat.as_ref(), Some(&seat));
    assert!(!done
        .route_adjustments
        .iter()
        .any(|a| matches!(a, RouteAdjustment::CrossVendorFallback { .. })));
    assert!(!lab
        .db
        .list_approval_audit(Default::default(), None, 30)
        .await?
        .iter()
        .any(|row| row.entry.action == "route.cross_vendor_fallback"));
    Ok(())
}
