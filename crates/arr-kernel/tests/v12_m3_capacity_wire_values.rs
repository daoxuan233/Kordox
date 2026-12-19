#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;
use support::{Lab, Result};

use arr_kernel::{
    ipc::dto::{DecisionChoiceKind, DecisionKind},
    orchestrator::events::project,
    storage::repo::run_events::RunEvent,
};
use serde_json::json;

#[test]
fn new_values_roundtrip_through_checks_and_project_to_existing_topics() -> Result {
    let lab = Lab::new()?;
    for (kind, choice, name) in [
        (
            DecisionKind::CapacityExhausted,
            DecisionChoiceKind::WaitAndResume,
            "capacity_exhausted",
        ),
        (
            DecisionKind::RecoveryDiverged,
            DecisionChoiceKind::Stop,
            "recovery_diverged",
        ),
    ] {
        assert_eq!(json!(kind), name);
        if kind == DecisionKind::CapacityExhausted {
            assert_eq!(json!(choice), "wait_and_resume");
        }
        lab.sql.execute(
            "INSERT INTO decisions(id,run_id,kind,state,title,context_json,options_json,created_at,choice,resolved_at)
             VALUES (?1,?2,?1,'resolved','test','null','[]',1,?3,2)",
            rusqlite::params![json!(kind).as_str(),lab.runs[0],json!(choice).as_str()])?;
        let tags: (String,String) = lab.sql.query_row(
            "SELECT kind,choice FROM decisions WHERE id=?1 AND step_id IS NULL AND task_card_id IS NULL",
            [name],|r|Ok((r.get(0)?,r.get(1)?)))?;
        assert_eq!(serde_json::from_value::<DecisionKind>(json!(tags.0))?, kind);
        assert_eq!(
            serde_json::from_value::<DecisionChoiceKind>(json!(tags.1))?,
            choice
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
            lab.sql.execute("INSERT INTO companion_outbox(project_id,run_id,kind,summary_json,created_at) VALUES('p1',?1,?2,?3,1)",
                rusqlite::params![lab.runs[0],row.kind,row.summary_json])?;
        }
    }
    Ok(())
}
