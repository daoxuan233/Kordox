#[path = "../src/companion/test_support.rs"]
pub mod support;

use arr_kernel::companion::outbox::{append, project_event};
use arr_kernel_api::KernelEvent;
use serde_json::{json, Value};
use support::{Lab, Result, PHONE};

async fn push(lab: &Lab, index: usize, text: String) -> Result<u64> {
    let event = KernelEvent::Extension {
        module_id: "demo".into(),
        kind: "run.state".into(),
        payload: json!({
            "runId":lab.runs[index], "projectId":"p1", "title":text, "summary":text
        }),
    };
    let row = project_event(&event).ok_or("missing projection")?;
    Ok(append(&lab.db, row, (lab.clock)())
        .await?
        .ok_or("no event")? as u64)
}

#[tokio::test]
async fn decision_projection_exposes_only_selectable_typed_choices() -> Result {
    let lab = Lab::new()?;
    let secret = "private/project/.env".repeat(500);
    let options = json!([
        {"choice":"stop","label":secret,"recommended":true,"requiresConfirm":false},
        {"choice":"resume","label":secret,"recommended":false,"requiresConfirm":true,"disabledReason":secret},
        {"choice":"trust_and_run","label":secret,"recommended":false,"requiresConfirm":true}
    ]);
    lab.sql.execute(
        "INSERT INTO decisions(id,run_id,kind,state,title,context_json,options_json,created_at,rev)
         VALUES('decision',?1,'app_restarted','pending',?2,json_quote(?2),?3,1,7)",
        rusqlite::params![lab.runs[0], secret, options.to_string()],
    )?;
    let row = project_event(&KernelEvent::DecisionOpened {
        decision_id: "decision".into(),
    })
    .ok_or("event")?;
    append(&lab.db, row, (lab.clock)()).await?;
    let encoded: String =
        lab.sql
            .query_row("SELECT summary_json FROM companion_outbox", [], |r| {
                r.get(0)
            })?;
    assert!(encoded.len() <= 2048 && !encoded.contains("private"));
    let summary: Value = serde_json::from_str(&encoded)?;
    assert_eq!(summary["rev"], 7);
    assert_eq!(summary["kind"], "app_restarted");
    assert_eq!(
        summary["options"],
        json!([{"id":"stop","title":"stop","recommended":true}])
    );
    Ok(())
}

#[tokio::test]
async fn structural_truncation_survives_utf8_and_json_expansion() -> Result {
    let lab = Lab::new()?;
    let mut previous = 0;
    let texts = [
        "x".to_owned() + &"\u{e9}".repeat(2048),
        "\u{6c49}".repeat(2048),
        "x".to_owned() + &"\u{1f4a1}".repeat(2048),
        "\"\\\n\u{0001}".repeat(2048),
    ];
    for text in texts {
        let seq = push(&lab, 0, text.clone()).await?;
        assert!(seq > previous);
        previous = seq;
        let (valid, count, encoded): (bool, i64, String) = lab.sql.query_row(
            "SELECT json_valid(summary_json),length(CAST(summary_json AS BLOB)),summary_json
             FROM companion_outbox WHERE seq=?1",
            [i64::try_from(seq)?],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        assert!(valid && count <= 2048);
        let summary: Value = serde_json::from_str(&encoded)?;
        assert_eq!(summary["runId"], lab.runs[0]);
        let title = summary["title"].as_str().ok_or("title missing")?;
        assert!(!title.is_empty() && text.starts_with(title));
    }
    Ok(())
}

#[tokio::test]
async fn subscribe_resume_gap_scope_recheck_and_monotone_ack() -> Result {
    let mut lab = Lab::new()?;
    lab.seed()?;
    let id = lab.open().await?;
    push(&lab, 1, "hidden".into()).await?;
    let seq = push(&lab, 0, "visible".into()).await?;
    let hello = lab
        .call(
            id,
            "companion.hello",
            json!({
                "afterSeq":0, "clientVersion":"1", "features":[]
            }),
        )
        .await?;
    assert_eq!(hello["result"]["maxSeq"], seq);
    assert_eq!(hello["result"]["gap"], true);
    let response = lab
        .call(id, "inbox.subscribe", json!({"afterSeq":0}))
        .await?;
    assert_eq!(response["result"]["gap"], true);
    let page = lab.router.sessions().poll(id).await?;
    assert_eq!(page.events.len(), 1);
    let event = serde_json::to_value(&page.events[0])?;
    assert_eq!(event["method"], "inbox.event");
    assert_eq!(event["params"]["projectId"], "p1");
    assert_eq!(event["params"]["seq"], seq);
    lab.router.sessions().ack(id, seq).await?;
    lab.router.sessions().ack(id, 0).await?;
    let ack: i64 = lab.sql.query_row(
        "SELECT last_acked_seq FROM companion_devices WHERE id=?1",
        [PHONE],
        |row| row.get(0),
    )?;
    assert_eq!(ack, i64::try_from(seq)?);
    assert!(lab.router.sessions().poll(id).await?.events.is_empty());
    push(&lab, 0, "later".into()).await?;
    lab.sql
        .execute("UPDATE companion_devices SET scopes_json='[]'", [])?;
    assert!(lab.router.sessions().poll(id).await?.events.is_empty());
    Ok(())
}
