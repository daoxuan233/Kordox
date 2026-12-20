use crate::{
    engine::{self, Barrier, Rig},
    policy_fixture::PolicyFixture,
    support::{Lab, Result},
};
use arr_kernel::{ipc::dto::*, orchestrator::workflow::*, policy::*};
use arr_types::SeatRef;
use rusqlite::params;
use serde_json::json;
use std::{sync::Arc, time::Duration};

pub fn setup() -> Result<(Lab, Rig)> {
    let lab = Lab::new()?;
    engine::git(&lab.root, None, &["init"])?;
    engine::git(
        &lab.root,
        None,
        &["config", "--local", "core.autocrlf", "false"],
    )?;
    engine::git(&lab.root, None, &["commit", "--allow-empty", "-m", "base"])?;
    let mut rig = Rig::new(&lab, Barrier::Slot)?;
    let config = Arc::make_mut(&mut rig.config);
    // Make the higher-scoring foreign family otherwise runnable on the same device.
    config
        .executables
        .get_mut("codex")
        .ok_or("driver")?
        .supports_providers
        .push("custom".into());
    config
        .nodes
        .get_mut("local")
        .ok_or("node")?
        .providers
        .push("custom".into());
    for (name, provider, count) in [("preferred", "openai", 24), ("foreign", "custom", 60)] {
        let mut alias = config.aliases["sol"].clone();
        alias.cli_model = Some(name.into());
        alias.provider = provider.into();
        config.aliases.insert(name.into(), alias);
        for role in config.roles.values_mut() {
            role.aliases.push(name.into());
            if !role.providers.contains(&provider.to_owned()) {
                role.providers.push(provider.into());
            }
        }
        for _ in 0..count {
            lab.sql.execute(
                "INSERT INTO model_race_stats(id,project_id,path_prefix,provider,model_family,outcome,recorded_at,valid_tests)
                 VALUES(?1,'p1','src/sub/',?2,?3,'win',?4,3)",
                params![arr_kernel::ids::new_id(), provider, name, arr_kernel::clock::now_utc_ms()]
            )?;
        }
    }
    Ok((lab, rig))
}

pub async fn deny_preferred(lab: &Lab) -> Result {
    lab.db
        .confirm_policy(PolicyUpdateReq {
            confirm: None,
            id: PolicyPresetId::Custom,
            rules: Some(PolicyRules {
                placement_rules: vec![PlacementRule {
                    id: "deny-preferred".into(),
                    enabled: true,
                    origin: RuleOrigin::User,
                    reason: None,
                    effect: PlacementEffect::Deny,
                    selector: PlacementSelector {
                        model: Some("preferred".into()),
                        provider: None,
                        executable: None,
                        device_scope: DeviceScope::Any,
                    },
                }],
                ..Default::default()
            }),
            passthrough_allowlist: None,
        })
        .await?;
    Ok(())
}

pub async fn start(lab: &Lab, rig: &Rig, dag: bool, pins: RoutePins) -> Result<String> {
    let workflow_id = if dag {
        let mut template = builtin_layout_design_template();
        template.id = "learn".into();
        template.builtin = false;
        template.gates.clear();
        template.dispatcher.enabled = false;
        template.nodes.retain(|n| n.id == "executor");
        let first = template.nodes.first_mut().ok_or("missing executor")?;
        first.binding = Some(NodeBinding {
            driver_id: Some("codex".into()),
            allow_cross_vendor_fallback: false,
            ..Default::default()
        });
        let mut second = first.clone();
        second.id = "second".into();
        template.nodes.push(second);
        template.edges = vec![WorkflowEdge {
            id: "after".into(),
            from: "executor".into(),
            to: "second".into(),
            condition: None,
            label: None,
        }];
        lab.db.save_workflow_template(template.clone()).await?;
        Some(template.id)
    } else {
        None
    };
    let req = OrchStartReq {
        session_id: "p1".into(),
        workflow_id,
        prompt: "Edit source.txt.".into(),
        refs: vec![],
        mode: RouteMode::Auto,
        pins,
        review: Some(ReviewConfig {
            master: false,
            ..Default::default()
        }),
        budget: None,
        confirm: None,
        execution: ExecutionMode::Sandbox,
        write_isolation: None,
        isolation: None,
    };
    let id = rig.engine.start(rig.config.clone(), req).await?.run_id;
    if tokio::time::timeout(Duration::from_secs(15), rig.replay.started.notified())
        .await
        .is_err()
    {
        let view = lab.db.get_run_view(&id).await?;
        return Err(format!(
            "no dispatch: {:?} {:?} {}",
            view.state,
            view.error_message,
            serde_json::to_string(&view.steps)?
        )
        .into());
    }
    Ok(id)
}

pub fn accept(run: &str) -> RoutingSuggestionAcceptReq {
    RoutingSuggestionAcceptReq {
        run_id: run.into(),
        slot: WorkflowSlot::Executor,
        seat: SeatRef {
            alias_id: "preferred".into(),
            executable_id: "codex".into(),
            device_id: "local".into(),
        },
    }
}

pub fn route(lab: &Lab, run: &str) -> Result<String> {
    Ok(lab.sql.query_row(
        "SELECT route_json FROM orchestration_runs WHERE id=?1",
        [run],
        |r| r.get(0),
    )?)
}

pub async fn capture(
    dag: bool,
    suggest: bool,
    auto: bool,
    deny: bool,
    pinned: bool,
) -> Result<String> {
    let (lab, rig) = setup()?;
    lab.db
        .feature_setting_set(
            "routing.learning",
            json!({"v":1,"suggest":suggest,"auto":auto}),
        )
        .await?;
    if deny {
        deny_preferred(&lab).await?;
    }
    let pins = if pinned {
        serde_json::from_value(json!({"codex":{"alias":"sol","node":"local"}}))?
    } else {
        RoutePins::default()
    };
    let run = start(&lab, &rig, dag, pins).await?;
    let routes = route(&lab, &run)?;
    rig.replay.release.notify_one();
    rig.engine.stop().await;
    Ok(routes)
}
