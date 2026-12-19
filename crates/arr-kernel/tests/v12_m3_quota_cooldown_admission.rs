#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;
use support::{Lab, Result};

use arr_kernel::{
    ipc::dto::{Effort, ParserCapabilities, Role, RunnerKind, SpanState},
    storage::repo::{
        quota_cooldowns,
        spans::{NewSpan, SpanCompletion},
    },
};
use arr_kernel_api::TestOnly;
use rusqlite::params;
use serde_json::{json, Value};

async fn queued(lab: &Lab, i: usize) -> Result<String> {
    let turn = format!("p{}", i + 1);
    lab.sql.execute("UPDATE orchestration_runs SET state='execution',ended_at=NULL,event_authority='shadow',events_schema=1 WHERE id=?1",[&lab.runs[i]])?;
    let id = lab
        .db
        .create_span(NewSpan {
            turn_id: turn,
            parent_span_id: None,
            role: Role::Codex,
            slot: None,
            seat: None,
            provider: "openai".into(),
            executable: "codex".into(),
            model_alias: "sol".into(),
            cli_model: "test".into(),
            effort: Effort::High,
            exec_node: "local".into(),
            runner: RunnerKind::Local,
            aliases_revision: "test".into(),
            parser_caps: ParserCapabilities::default(),
        })
        .await?
        .view
        .id;
    lab.sql.execute(
        "UPDATE orchestration_steps SET state='running',span_id=?1 WHERE id=?2",
        params![id, lab.steps[i]],
    )?;
    lab.sql.execute(
        "UPDATE execution_spans SET quota_scope='label:team' WHERE id=?1",
        [&id],
    )?;
    Ok(id)
}

fn http_429() -> Value {
    json!({"http_status":429, "rule_id":"structured.v1.http_429"})
}

async fn limited(lab: &Lab, id: &str, mut evidence: Value) -> Result {
    evidence["origin"] = json!({"parser":"codex-exec-json","record":"turn.failed",
        "parser_version":1,"text_source":"terminal"});
    lab.db
        .complete_span_with_evidence(
            id,
            SpanCompletion {
                state: SpanState::Failed,
                exit_code: Some(1),
                error_code: None,
                external_approval_only: false,
                error_message: Some("display only".into()),
                final_text: None,
            },
            [0; 32],
            None,
            Some(serde_json::from_value(evidence)?),
        )
        .await?;
    Ok(())
}

#[tokio::test]
async fn queued_before_failure_is_withdrawn_and_checkpoint_is_transactional() -> Result {
    let lab = Lab::new()?;
    let first = queued(&lab, 0).await?;
    let second = queued(&lab, 1).await?;
    assert!(
        lab.db
            .budget_admission_for_test(TestOnly::new(), &first, true)
            .await?
    );
    assert!(
        lab.db
            .budget_admission_for_test(TestOnly::new(), &second, false)
            .await?
    );
    lab.sql.execute("INSERT INTO card_worktrees(id,run_id,task_card_id,attempt,path,base_sha,harvest_sha,state,created_at,updated_at)
        VALUES('tree',?1,?2,1,'not-on-disk',?3,?4,'failed',1,2)",params![lab.runs[0],lab.cards[0],"a".repeat(40),"b".repeat(40)])?;
    lab.sql.execute_batch("CREATE TRIGGER reject_checkpoint BEFORE INSERT ON run_events WHEN NEW.kind='step.checkpointed'
        BEGIN SELECT RAISE(ABORT,'rollback'); END;")?;
    assert!(limited(&lab, &first, http_429()).await.is_err());
    assert!(quota_cooldowns::get(&lab.sql, "label:team")?.is_none());
    assert_eq!(
        lab.db.get_span(&first).await?.ok_or("span")?.view.state,
        SpanState::Queued
    );
    lab.sql.execute_batch("DROP TRIGGER reject_checkpoint")?;
    limited(&lab, &first, http_429()).await?;
    let cooldown = quota_cooldowns::get(&lab.sql, "label:team")?.ok_or("cooldown")?;
    assert_eq!(cooldown.until_ms, Some(cooldown.observed_at + 60_000));
    let events = lab.db.events_since(&lab.runs[0], 0, 100).await?;
    let check = events
        .iter()
        .find(|e| e.kind == "step.checkpointed")
        .ok_or("checkpoint")?;
    assert_eq!(check.payload["worktree"], "tree");
    assert_eq!(check.payload["path"], "not-on-disk");
    assert_eq!(check.payload["harvest_sha"], "b".repeat(40));
    assert_eq!(check.payload["transcript_seq"], serde_json::Value::Null);
    assert!(events.iter().any(|e| e.kind == "step.failed"
        && e.payload["class"] == "rate_limited"
        && e.payload["evidence"]["http_status"] == 429));
    assert!(events.iter().any(|e| e.kind == "quota.cooled"));
    assert!(
        !lab.db
            .budget_admission_for_test(TestOnly::new(), &second, true)
            .await?
    );
    let span = lab.db.get_span(&second).await?.ok_or("withdrawn")?;
    assert_eq!(span.view.state, SpanState::Interrupted);
    assert!(span.dispatched_at.is_none());
    let ok:bool=lab.sql.query_row("SELECT s.state='pending' AND s.attempt=1 AND
        json_type(r.pins_json,'$.awaiting_capacity')='object' AND NOT EXISTS(SELECT 1 FROM span_usage WHERE span_id=s.span_id)
        FROM orchestration_steps s JOIN orchestration_runs r ON r.id=s.run_id WHERE s.span_id=?1",[&second],|r|r.get(0))?;
    assert!(ok);
    assert!(lab
        .db
        .events_since(&lab.runs[1], 0, 100)
        .await?
        .iter()
        .any(|e| e.kind == "step.withheld" && e.payload["reason"] == "cooldown"));
    Ok(())
}

#[tokio::test]
async fn expired_rows_keep_strikes_and_double_backoff() -> Result {
    let lab = Lab::new()?;
    let id = queued(&lab, 0).await?;
    lab.sql.execute(
        "INSERT INTO quota_cooldowns VALUES ('label:team','openai','rate_limited',1,1,0,NULL)",
        [],
    )?;
    assert!(
        lab.db
            .budget_admission_for_test(TestOnly::new(), &id, true)
            .await?
    );
    limited(&lab, &id, http_429()).await?;
    let c = quota_cooldowns::get(&lab.sql, "label:team")?.ok_or("cooldown")?;
    assert_eq!(c.strikes, 2);
    assert_eq!(c.until_ms, Some(c.observed_at + 120_000));
    Ok(())
}

async fn check_ten_minute_retry(evidence: Value) -> Result {
    let lab = Lab::new()?;
    let first = queued(&lab, 0).await?;
    limited(&lab, &first, evidence).await?;
    let row = quota_cooldowns::get(&lab.sql, "label:team")?.ok_or("cooldown")?;
    assert_eq!(row.until_ms, Some(row.observed_at + 600_000));

    // Age the entire interval, preserving the actual duration chosen by W6.
    for (elapsed, admitted) in [(61_000, false), (600_000, true)] {
        lab.sql.execute(
            "UPDATE quota_cooldowns SET observed_at=?1,until_ms=?2 WHERE scope_key='label:team'",
            params![row.observed_at - elapsed, row.until_ms.map(|t| t - elapsed)],
        )?;
        let next = queued(&lab, 1).await?;
        assert_eq!(
            lab.db
                .budget_admission_for_test(TestOnly::new(), &next, true)
                .await?,
            admitted,
            "elapsed={elapsed}"
        );
    }
    Ok(())
}

#[tokio::test]
async fn structured_retry_after_outlasts_the_default_cooldown() -> Result {
    let mut evidence = http_429();
    evidence["retry_after_ms"] = json!(600_000);
    check_ten_minute_retry(evidence).await
}

#[tokio::test]
async fn text_signature_retry_after_outlasts_the_default_cooldown() -> Result {
    // Normalized evidence for "Unexpected status 429 Too Many Requests; retry after 10m."
    // No structured HTTP status or absolute reset is available to the classifier.
    check_ten_minute_retry(json!({
        "rule_id":"codex_exec_json.v1.retry_after", "retry_after_ms":600_000
    }))
    .await
}

#[tokio::test]
async fn explicit_retry_after_does_not_inherit_the_default_backoff_floor() -> Result {
    let lab = Lab::new()?;
    let id = queued(&lab, 0).await?;
    lab.sql.execute(
        "INSERT INTO quota_cooldowns VALUES ('label:team','openai','rate_limited',1000,1,0,NULL)",
        [],
    )?;
    let mut evidence = http_429();
    evidence["retry_after_ms"] = json!(5_000);
    limited(&lab, &id, evidence).await?;
    let row = quota_cooldowns::get(&lab.sql, "label:team")?.ok_or("cooldown")?;
    assert_eq!(row.until_ms, Some(row.observed_at + 5_000));
    Ok(())
}

#[test]
fn conservative_matching_is_bidirectional_and_device_aware() {
    let matches = quota_cooldowns::QuotaCooldown::scopes_match;
    for (a, b, cross, same) in [
        ("unknown:p", "label:x", false, true),
        ("key:a", "unknown:p", false, true),
        ("key:a", "key:b", false, false),
        ("key:a", "key:b", true, true),
        ("label:x", "label:y", true, false),
        ("key:a", "label:y", true, false),
        ("label:x", "label:x", true, true),
    ] {
        assert_eq!(matches(a, "p", b, "p", cross), same);
        assert_eq!(matches(b, "p", a, "p", cross), same);
    }
    assert!(!matches("unknown:p", "p", "key:a", "q", true));
}
