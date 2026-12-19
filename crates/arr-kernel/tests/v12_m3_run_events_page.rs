#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

use arr_kernel::{
    ipc::dto::RunEventsPageReq, orchestrator::OrchestratorEngine, runner, runs::RunService,
};
use serde_json::json;
use support::{Lab, Result};

#[tokio::test]
async fn timeline_is_bounded_ascending_sanitized_and_read_only() -> Result {
    let lab = Lab::new()?;
    let run = &lab.runs[0];
    for seq in 1..=203 {
        lab.sql.execute(
            "INSERT INTO run_events(run_id,seq,kind,schema_version,payload_json,created_at)
             VALUES (?1,?2,'step.failed',1,?3,100)",
            rusqlite::params![
                run,
                seq,
                json!({
                    "failure_class":"rate_limited","quota_scope":"label:private-account",
                    "evidence":{"body":"private-evidence","token":"private-token"},
                    "prompt":"private-prompt"
                })
                .to_string()
            ],
        )?;
    }
    let app = OrchestratorEngine::new(
        lab.db.clone(),
        RunService::new(&lab.paths, |_| {}),
        runner::local_with_exec(fake_exec::fake()),
    );
    let data_version = || {
        lab.sql
            .pragma_query_value(None, "data_version", |r| r.get::<_, i64>(0))
    };
    // A held writer lock rules out opening a write transaction; data_version
    // also detects writes committed through a different SQLite connection.
    lab.sql.execute_batch("BEGIN IMMEDIATE")?;
    let before = (lab.sql.total_changes(), data_version()?);
    let req = |after_seq, limit| RunEventsPageReq {
        run_id: run.clone(),
        after_seq,
        limit,
    };
    let page = app.run_events_page(req(1, u32::MAX)).await?;
    assert_eq!(page.items.len(), 200);
    assert_eq!(
        page.items.iter().map(|e| e.seq).collect::<Vec<_>>(),
        (2..=201).collect::<Vec<_>>()
    );
    assert_eq!(page.next_seq, 201);
    assert!(page.has_more);
    assert_eq!(page.items[0].summary["failure_class"], "rate_limited");
    assert!(!serde_json::to_string(&page)?.contains("private-"));
    let tail = app.run_events_page(req(page.next_seq, 200)).await?;
    assert_eq!(tail.items.len(), 2);
    assert_eq!(tail.next_seq, 203);
    assert!(!tail.has_more);
    assert!(app.run_events_page(req(0, 0)).await.is_err());
    assert_eq!((lab.sql.total_changes(), data_version()?), before);
    lab.sql.execute_batch("ROLLBACK")?;
    Ok(())
}
