#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;
use arr_kernel::{
    ipc::dto::{DecisionChoiceKind, DecisionKind},
    orchestrator::events::project,
    storage::repo::run_events::RunEvent,
};
use serde_json::json;
use support::{Lab, Result};
#[test]
fn sandbox_choice_roundtrips_and_stays_on_the_frozen_companion_topics() -> Result {
    let lab = Lab::new()?;
    lab.sql.execute("INSERT INTO decisions(id,run_id,kind,state,step_id,title,context_json,options_json,created_at,choice,resolved_at)
    VALUES ('sandbox',?1,'sandbox_unavailable','resolved',?2,'test','null','[]',1,'run_weak_isolation',2)",[&lab.runs[0],&lab.steps[0]])?;
    let (kind, choice): (String, String) = lab.sql.query_row(
        "SELECT kind,choice FROM decisions WHERE id='sandbox'",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let kind: DecisionKind = serde_json::from_value(json!(kind))?;
    let choice: DecisionChoiceKind = serde_json::from_value(json!(choice))?;
    assert_eq!(kind, DecisionKind::SandboxUnavailable);
    assert_eq!(choice, DecisionChoiceKind::RunWeakIsolation);
    assert_eq!(
        json!(arr_kernel_api::ConfirmReason::RunWeakIsolation),
        "run_weak_isolation"
    );
    for (event, topic) in [
        ("decision.opened", "decision.pending"),
        ("decision.resolved", "decision.resolved"),
    ] {
        let row = project(&RunEvent {
            run_id: lab.runs[0].clone(),
            seq: 1,
            kind: event.into(),
            schema_version: 1,
            payload: json!({"kind":kind,"choice":choice}),
            created_at: 1,
            idempotency_key: None,
        })
        .ok_or("projection")?;
        assert_eq!(row.kind, topic);
        lab.sql.execute("INSERT INTO companion_outbox(project_id,run_id,kind,summary_json,created_at) VALUES('p1',?1,?2,?3,1)",rusqlite::params![lab.runs[0],row.kind,row.summary_json])?;
    }
    Ok(())
}
