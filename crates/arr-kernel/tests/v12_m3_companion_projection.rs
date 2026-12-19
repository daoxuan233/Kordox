#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

use arr_kernel::{orchestrator::events::project, storage::repo::run_events::RunEvent};
use serde_json::{json, Value};
use support::{Lab, Result};

#[test]
fn projection_is_closed_to_known_topics_and_safe_summary_values() -> Result {
    let lab = Lab::new()?;
    let sentinel = "/private/path/account@example.test".repeat(400);
    for (kind, expected) in [
        ("run.started", Some("run.state")),
        ("run.finished", Some("run.state")),
        ("run.interrupted", Some("run.state")),
        ("decision.opened", Some("decision.pending")),
        ("decision.resolved", Some("decision.resolved")),
        ("budget.warned", Some("budget.warn")),
        ("budget.exceeded", Some("budget.exceeded")),
        ("verify.finished", Some("verify.result")),
        ("verify.started", None),
        ("step.dispatched", None),
        ("merge.applied", None),
        ("device.updated", None),
        ("decision.queued", None),
        ("snapshot", None),
    ] {
        let event = RunEvent {
            run_id: sentinel.clone(),
            kind: kind.into(),
            schema_version: 1,
            seq: 1,
            idempotency_key: Some(sentinel.clone()),
            created_at: 1,
            payload: json!({"state":sentinel,"title":sentinel,"account":sentinel,
                "kind":"budget_exceeded","rev":4,"status":"passed","level":"blocking",
                "spans":[sentinel],"consumedTokens":10,"maxTokens":8}),
        };
        let row = project(&event);
        assert_eq!(row.as_ref().map(|row| row.kind), expected);
        if let Some(row) = row {
            assert!(row.summary_json.len() <= 2048);
            assert!(!row.summary_json.contains("/private/"));
            let data: Value = serde_json::from_str(&row.summary_json)?;
            assert_eq!(data["type"], row.kind);
            lab.sql.execute(
                "INSERT INTO companion_outbox(project_id,run_id,kind,summary_json,created_at)
                 VALUES ('p1',?1,?2,?3,1)",
                rusqlite::params![lab.runs[0], row.kind, row.summary_json],
            )?;
        }
    }
    let n: i64 = lab
        .sql
        .query_row("SELECT count(*) FROM companion_outbox", [], |r| r.get(0))?;
    assert_eq!(n, 8);
    Ok(())
}

#[tokio::test]
async fn verification_result_rolls_back_if_its_outbox_insert_fails() -> Result {
    use arr_kernel::{
        approval::confirm,
        storage::repo::{
            approval_audit::{self, AuditEntry},
            card_verifications::CardVerification,
            verify_profiles::{mark_trusted, VerifyProfileSource},
        },
    };
    use arr_kernel_api::{
        verify::{VerifyCheckStatus, VerifyLevel},
        ActorContext, ConfirmReason, Tier,
    };
    use rusqlite::params;

    let mut lab = Lab::new()?;
    let run = &lab.runs[0];
    let profile = lab
        .db
        .insert_verify_profile_snapshot("p1", VerifyProfileSource::RepoFile, "version = 1")
        .await?;
    let actor = ActorContext::desktop().fill_request_id("trust-test".into());
    let gate = confirm::issue(
        ConfirmReason::VerifyTrust,
        Tier::T2,
        &json!({
            "decisionId":"verify-trust","rev":"0","profileId":profile.id,"configSha256":profile.config_sha256,
            "commandDetails":"Verify","channel":"desktop",
        }),
    )?;
    let tx = lab.sql.transaction()?;
    tx.execute("UPDATE orchestration_runs SET verify_profile_id=?1,event_authority='shadow',events_schema=1 WHERE id=?2",
        params![profile.id,run])?;
    tx.execute(
        "UPDATE task_cards SET attempts=1,exec_state='running',verify_state='running' WHERE id=?1",
        [&lab.cards[0]],
    )?;
    tx.execute(
        "INSERT INTO decisions(id,run_id,kind,state,title,context_json,options_json,choice,
            choice_json,actor,actor_channel,request_id,created_at,resolved_at,rev)
         VALUES ('verify-trust',?1,'verify_untrusted','resolved','Confirm',json_quote('Verify'),'[]',
            'trust_and_run',?2,'user','desktop','trust-test',1,2,1)",
        params![run,json!({"confirm":gate}).to_string()],
    )?;
    let seq = approval_audit::append(
        &tx,
        &AuditEntry {
            action: "verify.trust".into(),
            target_id: profile.id.clone(),
            tier: "t2".into(),
            actor_kind: "user".into(),
            channel: "desktop".into(),
            actor_device_id: None,
            webauthn_used: false,
            request_id: Some("trust-test".into()),
            outcome: "succeeded".into(),
            detail: json!({"config_sha256":profile.config_sha256,"runId":run,"decisionId":"verify-trust","confirm":gate}),
            occurred_at: 2,
        },
    )?;
    mark_trusted(&tx, "p1", &profile.id, &actor, seq)?;
    tx.commit()?;

    let result = CardVerification {
        id: String::new(),
        task_card_id: lab.cards[0].clone(),
        attempt: 1,
        round: 0,
        profile_id: profile.id,
        harvest_sha: None,
        check_id: "test".into(),
        level: Some(VerifyLevel::Unit),
        status: VerifyCheckStatus::Passed,
        exit_code: Some(0),
        duration_ms: Some(2),
        log_sha256: None,
        log_bytes: None,
        excerpt: Some("private log".into()),
        full_artifact_id: None,
        started_at: 5,
        ended_at: Some(7),
    };
    lab.sql.execute_batch(
        "CREATE TRIGGER abort_verify BEFORE INSERT ON companion_outbox
        WHEN NEW.kind='verify.result' BEGIN SELECT RAISE(ABORT,'injected'); END;",
    )?;
    assert!(lab
        .db
        .insert_card_verification(result.clone())
        .await
        .is_err());
    assert!(lab
        .db
        .card_verifications_for_round(&lab.cards[0], 1, 0)
        .await?
        .is_empty());
    assert!(lab.db.events_since(run, 0, 10).await?.is_empty());
    lab.sql.execute_batch("DROP TRIGGER abort_verify")?;
    lab.db.insert_card_verification(result).await?;
    let events = lab.db.events_since(run, 0, 10).await?;
    assert_eq!(events.len(), 1);
    let projected = project(&events[0]).ok_or("verification outbox")?;
    let summary: String = lab.sql.query_row(
        "SELECT summary_json FROM companion_outbox WHERE kind='verify.result'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(summary, projected.summary_json);
    assert!(!summary.contains("private log"));
    Ok(())
}
