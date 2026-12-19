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

use arr_kernel::{
    ipc::dto::{
        DecisionChoiceKind, DecisionKind, DecisionState, OrchestrationState, ReviewConfig,
        SpanState, StepState,
    },
    orchestrator::workflow::{builtin_layout_design_template, NodeBinding, WorkflowEdge},
    storage::Storage,
};
use serde_json::json;
use std::{sync::Arc, time::Duration};
use support::{Lab, Result};

fn rig(lab: &Lab, cut: Option<usize>) -> Result<(engine::Rig, Arc<resume::Stream>)> {
    with_known_account(resume::rig(lab, cut)?)
}

fn with_known_account(
    (mut rig, stream): (engine::Rig, Arc<resume::Stream>),
) -> Result<(engine::Rig, Arc<resume::Stream>)> {
    // B13 deliberately will not reuse sessions in an unknown account scope.
    Arc::make_mut(&mut rig.config)
        .aliases
        .get_mut("sol")
        .ok_or("sol alias")?
        .account = Some("resume-fixture-account".into());
    Ok((rig, stream))
}

#[tokio::test]
async fn only_the_enabled_project_resumes_the_bound_local_session() -> Result {
    recover_projects(false, Some(true), None).await
}

#[tokio::test]
async fn missing_project_override_uses_workspace_default_but_explicit_false_does_not() -> Result {
    recover_projects(true, None, Some(false)).await
}

#[tokio::test]
async fn a_run_with_no_workflow_snapshot_does_not_block_later_recovery() -> Result {
    let mut lab = Lab::new()?;
    lab.db.set_project_auto_resume("p1", true).await?;
    let (first, stream) = rig(&lab, Some(4))?;
    let run = first.start(&lab, true, false, false).await?;
    tokio::time::timeout(Duration::from_secs(10), stream.reached.notified()).await?;
    first.engine.stop().await;
    lab.db = Storage::init(&lab.paths)?;

    // The seeded run is older, so recovery tries its missing snapshot first.
    lab.sql.execute(
        "UPDATE orchestration_runs SET state='execution', ended_at=NULL,
         pins_json=json_set(pins_json,'$.workflowId','budget-fixture') WHERE id=?1",
        [&lab.runs[1]],
    )?;
    let (restored, _) = rig(&lab, None)?;
    restored
        .engine
        .recover_active_dags(restored.config.clone())
        .await?;
    let done = restored.until(&run, |v| v.ended_at.is_some()).await?;
    restored.engine.stop().await;
    assert_eq!(done.state, OrchestrationState::Completed);
    Ok(())
}

#[tokio::test]
async fn auto_resume_after_raising_budget_settles_the_restart_card_and_completes() -> Result {
    let mut lab = Lab::new()?;
    lab.db.set_project_auto_resume("p1", true).await?;
    let (first, stream) =
        with_known_account(resume::rig_with_first_output(&lab, Some(4), Some(10))?)?;
    let mut template = builtin_layout_design_template();
    template.id = "budget-resume-fixture".into();
    template.builtin = false;
    template.dispatcher.enabled = false;
    template.gates.clear();
    template.nodes.retain(|n| n.id == "summarize");
    let node = template.nodes.first_mut().ok_or("summary node")?;
    node.role_slot = Some("codex".into());
    node.binding = Some(NodeBinding {
        driver_id: Some("codex".into()),
        ..Default::default()
    });
    let mut next = node.clone();
    next.id = "next".into();
    template.edges = vec![WorkflowEdge {
        id: "then".into(),
        from: node.id.clone(),
        to: next.id.clone(),
        condition: None,
        label: None,
    }];
    template.nodes.push(next);
    lab.db.save_workflow_template(template.clone()).await?;
    let run = first
        .engine
        .start(
            first.config.clone(),
            serde_json::from_value(json!({
                "sessionId":"p1","workflowId":template.id,"prompt":"Review.",
                "mode":"auto","execution":"plan_only","refs":[],"pins":{},"budget":{"maxTokens":10},
                "review":ReviewConfig { master: false, ..Default::default() }
            }))?,
        )
        .await?
        .run_id;
    let pending = first
        .until(&run, |v| v.state == OrchestrationState::AwaitingDecision)
        .await?;
    assert!(pending
        .decisions
        .iter()
        .any(|d| d.kind == DecisionKind::BudgetExceeded && d.state == DecisionState::Pending));
    first
        .decide(engine::decision(&pending, "raise_budget")?)
        .await?;
    tokio::time::timeout(Duration::from_secs(10), stream.reached.notified()).await?;
    let running = lab.db.get_run_view(&run).await?;
    let original = running
        .steps
        .iter()
        .find(|s| s.workflow_node_id.as_deref() == Some("next") && s.state == StepState::Running)
        .and_then(|s| s.span_id.as_ref())
        .ok_or("interrupted second step")?;
    assert!(running
        .decisions
        .iter()
        .any(|d| d.kind == DecisionKind::BudgetExceeded
            && d.state == DecisionState::Resolved
            && d.choice == Some(DecisionChoiceKind::RaiseBudget)));
    first.engine.stop().await;

    lab.db = Storage::init(&lab.paths)?;
    let interrupted = lab.db.get_run_view(&run).await?;
    let span = lab
        .db
        .get_span(original)
        .await?
        .ok_or("interrupted span")?
        .view;
    assert_eq!(span.state, SpanState::Interrupted);
    assert_eq!(span.error_code.as_deref(), Some("APP_RESTARTED"));
    assert_eq!(interrupted.state, OrchestrationState::AwaitingDecision);
    assert!(interrupted
        .decisions
        .iter()
        .any(|d| d.kind == DecisionKind::AppRestarted && d.state == DecisionState::Pending));
    let (restored, _) = rig(&lab, None)?;
    restored
        .engine
        .recover_active_dags(restored.config.clone())
        .await?;
    let outcome = restored
        .until(&run, |v| {
            v.ended_at.is_some()
                || (v.state == OrchestrationState::AwaitingDecision
                    && !v
                        .decisions
                        .iter()
                        .any(|d| d.state == DecisionState::Pending))
        })
        .await;
    restored.engine.stop().await;
    let done = outcome?;
    assert_eq!(done.state, OrchestrationState::Completed);
    assert!(!done
        .decisions
        .iter()
        .any(|d| d.state == DecisionState::Pending));
    let replacement = done
        .steps
        .iter()
        .find(|s| s.workflow_node_id.as_deref() == Some("next") && s.state == StepState::Done)
        .and_then(|s| s.span_id.as_ref())
        .ok_or("resumed second step")?;
    assert_eq!(
        lab.sql
            .query_row(
                "SELECT resumed_from_span_id FROM execution_spans WHERE id=?1",
                [replacement],
                |r| r.get::<_, Option<String>>(0),
            )?
            .as_ref(),
        Some(original)
    );
    Ok(())
}

async fn recover_projects(
    workspace: bool,
    project_a: Option<bool>,
    project_b: Option<bool>,
) -> Result {
    let mut lab = Lab::new()?;
    let (first, stream) = rig(&lab, Some(4))?;
    let a = first.start(&lab, true, false, false).await?;
    tokio::time::timeout(Duration::from_secs(10), stream.reached.notified()).await?;
    let a_view = lab.db.get_run_view(&a).await?;
    let (other, stream) = rig(&lab, Some(4))?;
    let b = other
        .engine
        .start(
            other.config.clone(),
            serde_json::from_value(json!({
                    "sessionId":"p2","workflowId":a_view.workflow_id,"prompt":"Review.",
            "mode":"auto","execution":"plan_only","refs":[],"pins":{},
            "review":ReviewConfig { master: false, ..Default::default() }
                }))?,
        )
        .await?
        .run_id;
    tokio::time::timeout(Duration::from_secs(10), stream.reached.notified()).await?;
    let original = a_view.steps[0].span_id.clone().ok_or("original span")?;
    first.engine.stop().await;
    other.engine.stop().await;
    if workspace {
        lab.sql.execute(
            "UPDATE policy_profiles SET rules_json=json_set(rules_json,'$.autoResumeLocal',json('true')) WHERE active=1",
            [],
        )?;
    }
    for (project, enabled) in [("p1", project_a), ("p2", project_b)] {
        if let Some(enabled) = enabled {
            lab.db.set_project_auto_resume(project, enabled).await?;
        }
    }
    lab.db = Storage::init(&lab.paths)?;
    let (restored, _) = rig(&lab, None)?;
    restored
        .engine
        .recover_active_dags(restored.config.clone())
        .await?;
    let done = restored.until(&a, |v| v.ended_at.is_some()).await?;
    assert_eq!(done.state, OrchestrationState::Completed);
    let replacement = done
        .steps
        .last()
        .and_then(|s| s.span_id.as_ref())
        .ok_or("resumed span")?;
    assert_ne!(replacement, &original);
    assert_eq!(
        lab.sql.query_row(
            "SELECT resumed_from_span_id FROM execution_spans WHERE id=?1",
            [replacement],
            |r| r.get::<_, Option<String>>(0),
        )?,
        Some(original),
    );
    assert!(!done
        .decisions
        .iter()
        .any(|d| d.kind == DecisionKind::AppRestarted && d.state == DecisionState::Pending));
    let b_view = lab.db.get_run_view(&b).await?;
    assert_eq!(b_view.state, OrchestrationState::AwaitingDecision);
    assert!(b_view
        .decisions
        .iter()
        .any(|d| d.kind == DecisionKind::AppRestarted && d.state == DecisionState::Pending));
    restored.engine.stop().await;
    Ok(())
}
