#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

use arr_kernel::{
    ipc::dto::OrchestrationRunView,
    storage::repo::{
        orchestration::NewRun,
        settings::budget::{load, BudgetLimits, Layer},
    },
};
use serde_json::json;
use support::{Lab, Result};

#[tokio::test]
async fn project_default_beats_workspace_fallback_and_is_frozen_per_run() -> Result {
    let lab = Lab::new()?;
    let none = serde_json::to_value(lab.db.get_run_view(&lab.runs[0]).await?)?;
    assert!(none.get("budgetV2").is_none());
    assert!(serde_json::from_value::<OrchestrationRunView>(none)?
        .budget_v2
        .is_none());
    lab.sql.execute(
        "UPDATE policy_profiles SET rules_json=json_set(rules_json,'$.budgetDefault',json(?1)) WHERE active=1",
        [serde_json::to_string(&BudgetLimits::new(200, 300))?],
    )?;
    lab.db
        .set_project_budget_default("p1", BudgetLimits::new(0, 0))
        .await?;
    for (project, layer, limits) in [
        ("p1", Layer::ProjectDefault, BudgetLimits::new(0, 0)),
        ("p2", Layer::GlobalDefault, BudgetLimits::new(200, 300)),
    ] {
        let run = lab
            .db
            .create_run(NewRun {
                session_id: project.into(),
                user_prompt: "Review".into(),
                refs: vec![],
                mode: serde_json::from_value(json!("auto"))?,
                execution: serde_json::from_value(json!("plan_only"))?,
                pins: Default::default(),
                review: Default::default(),
                aliases_revision: "test".into(),
                triage: None,
                route: vec![],
            })
            .await?;
        assert_eq!(load(&lab.sql, &run.view.id)?.ok_or("budget")?.layer, layer);
        lab.db
            .set_project_budget_default(project, BudgetLimits::new(1, 2))
            .await?;
        let value = serde_json::to_value(lab.db.get_run_view(&run.view.id).await?)?;
        assert_eq!(
            value["budgetV2"],
            json!({
                "dims":["tokens","cost"],"used":{"tokens":0,"costNanos":0,"costUnknown":false},
                "limits":limits,"exceededDims":[],"pricingVersion":"v1"
            })
        );
    }
    Ok(())
}
