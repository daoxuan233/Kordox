//! V4-01 / K1 end-to-end acceptance: a public signature change travels through
//! the contract bus, the merge queue, pair bisection and a mediation run, and
//! the merged state is sealed as an evidence bundle.
#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[path = "fixtures/v12_m4/k1_end_to_end/mod.rs"]
mod k1;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

use arr_kernel::{ids::new_id, ipc::dto::SpanState, storage::repo::run_event_blobs};
use arr_kernel_api::{ActorContext, KernelEvent};
use arr_types::{evidence::EvidenceBundleV1, jcs::canonical_json};
use k1::{Case, CheckRun};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use support::Result;

const PAIR: &str = "EXISTS(SELECT 1 FROM merge_queue_bisections WHERE result='pair')";
const MERGED: &str = "EXISTS(SELECT 1 FROM merge_queue_entries e JOIN merge_queue_batches b
    ON b.id=e.batch_id WHERE e.source='mediation' AND e.state='batched' AND b.state='ready')";
const SECTIONS: [&str; 12] = [
    "adversarial",
    "bypasses",
    "contracts",
    "generatedAt",
    "harvestGate",
    "mergedVerifier",
    "mutation",
    "repro",
    "reviewLedger",
    "schema",
    "subject",
    "truncated",
];

fn ran(checks: &[CheckRun], api: &str, caller: &str, passed: bool) -> bool {
    checks
        .iter()
        .any(|c| c.id == "build" && c.api == api && c.caller == caller && c.passed == passed)
}

#[tokio::test]
async fn signature_change_is_noticed_bisected_mediated_and_sealed() -> Result {
    let mut case = Case::new().await?;
    let (a, b, c) = (case.a.clone(), case.b.clone(), case.c.clone());

    // 1. C is already running when A's harvest is judged; B is still waiting.
    case.dispatched(&c).await?;
    case.harvested(&a, &case.a_tip)?;
    case.runs.recover_contracts(&case.lab.db).await?;
    assert_eq!(case.gate(&a)?, "clean");
    let (symbol, signature, producer): (String, String, String) = case.lab.sql.query_row(
        "SELECT symbol,signature_after,task_card_id FROM contract_deltas",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    assert_eq!(
        (symbol.as_str(), signature.as_str(), producer.as_str()),
        (k1::SYMBOL, k1::SIGNATURE, a.card.as_str())
    );
    assert_eq!(case.notice(&b)?, ("pending".into(), "mention".into()));
    assert_eq!(case.notice(&c)?, ("stale".into(), "write_scope".into()));
    assert_eq!(
        case.value::<i64>("SELECT count(*) FROM contract_notices")?,
        2
    );

    // 2. B is dispatched for real and receives A's notice at BeforeDispatch.
    let job = case.dispatch(&b, "docs/report.md").await?;
    let span = job.span_id.clone();
    let outcome = job.done.await?;
    assert_eq!(
        outcome.span.state,
        SpanState::Done,
        "{:?}",
        outcome.span.error_message
    );
    assert_eq!(case.notice(&b)?.0, "delivered");
    assert_eq!(
        case.row::<String>(
            "SELECT delivered_span_id FROM contract_notices WHERE target_task_card_id=?1",
            &b.card
        )?,
        span
    );
    assert_eq!(case.module.observed(), vec![b.card.clone()]);
    let prompts = case.agent.prompts();
    assert_eq!(prompts.len(), 1);
    assert_eq!(prompts[0].card.as_deref(), Some(b.card.as_str()));
    assert!(prompts[0].delivered && prompts[0].text.contains(k1::NOTICE));
    // The notice carries the new signature (prompt rendering may escape `->`).
    assert!(prompts[0].text.contains("pub fn calculate(n: u32)"));
    case.settle(&b)?;

    // 3. C's harvest calls the changed symbol: contract drift, which the user accepts.
    case.harvested(&c, &case.c_tip)?;
    case.runs.recover_contracts(&case.lab.db).await?;
    assert_eq!(case.gate(&c)?, "drift");
    assert_eq!(case.notice(&c)?.0, "drift");
    assert_eq!(
        case.row::<String>(
            "SELECT state FROM decisions WHERE kind='contract_drift' AND run_id=?1",
            &c.run
        )?,
        "pending"
    );
    assert!(!case.enqueue(&c)?);
    let view = case.lab.db.get_run_view(&c.run).await?;
    case.rig
        .decide(engine::decision(&view, "accept_drift")?)
        .await?;
    case.runs.recover_contracts(&case.lab.db).await?;
    assert_eq!(case.gate(&c)?, "accepted_drift");
    assert_eq!(case.notice(&c)?.0, "dismissed");
    case.rig.engine.stop().await;

    // 4. Both cards enter one merge window: A first, then C.
    assert!(case.enqueue(&a)?);
    assert!(case.enqueue(&c)?);
    assert_eq!(
        case.value::<String>(
            "SELECT group_concat(task_card_id,',' ORDER BY seq) FROM merge_queue_entries"
        )?,
        format!("{},{}", a.card, c.card)
    );
    let entry = |card: &str| {
        case.row::<String>(
            "SELECT id FROM merge_queue_entries WHERE task_card_id=?1 AND source='card'",
            card,
        )
    };
    let (a_entry, c_entry) = (entry(&a.card)?, entry(&c.card)?);
    // Card runs must not re-read the repository profile; queue verification
    // freezes it from its own checkout of the queue base.
    std::fs::remove_dir_all(case.lab.root.join(".kordox"))?;
    let host = case.engine();

    // 5. The window fails as a whole although A and C each pass alone: a pair.
    case.until(PAIR, 120).await?;
    let (bisection, decision, culprit, partner): (String, String, String, String) =
        case.lab.sql.query_row(
            "SELECT id,decision_id,culprit_entry_id,partner_entry_id
             FROM merge_queue_bisections WHERE result='pair'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?;
    assert_eq!(
        (culprit.as_str(), partner.as_str()),
        (c_entry.as_str(), a_entry.as_str())
    );
    assert_eq!(
        case.row::<String>(
            "SELECT kind||':'||state||':'||run_id FROM decisions WHERE id=?1",
            &decision
        )?,
        format!("merge_conflict:pending:{}", c.run)
    );
    let checks = case.module.checks();
    assert!(
        ran(&checks, k1::API_AFTER, k1::CALLER_BASE, true),
        "A alone"
    );
    assert!(ran(&checks, k1::API_BEFORE, k1::CALLER_C, true), "C alone");
    assert!(ran(&checks, k1::API_AFTER, k1::CALLER_C, false), "A+C");
    assert!(
        case.value::<i64>(
            "SELECT count(*) FROM merge_queue_checks WHERE check_id='build' AND state='failed'"
        )? >= 1
    );

    // 6. Resolve the conflict with a mediation run.
    let req = serde_json::from_value(json!({"runId":c.run,"decisionId":decision,
        "choice":"mediate","requestId":new_id(),"rev":0}))?;
    host.decide_as(ActorContext::desktop(), Some(case.rig.config.clone()), req)
        .await?;
    case.until(MERGED, 180).await?;

    // 7. The merged state contains A plus the mediated call site, and is green.
    let child = case.row::<String>(
        "SELECT mediation_run_id FROM merge_queue_bisections WHERE id=?1",
        &bisection,
    )?;
    assert_eq!(
        case.row::<String>(
            "SELECT json_extract(pins_json,'$.workflowId') FROM orchestration_runs WHERE id=?1",
            &child
        )?,
        k1::MEDIATE
    );
    let mediation = case.agent.prompts();
    let mediation = mediation
        .iter()
        .find(|p| p.workflow.as_deref() == Some(k1::MEDIATE))
        .ok_or("mediation prompt")?;
    assert!(mediation.text.contains("<culprit-diff") && mediation.text.contains("<partner-diff"));
    let (batch, integration, batch_base): (String, String, String) = case.lab.sql.query_row(
        "SELECT id,integration_commit,base_commit FROM merge_queue_batches WHERE state='ready'",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    assert_eq!(batch_base, case.base);
    let (m_card, m_supersedes): (String, String) = case.lab.sql.query_row(
        "SELECT task_card_id,supersedes_entry_id FROM merge_queue_entries WHERE source='mediation'",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    assert_eq!(m_supersedes, c_entry);
    assert_eq!(
        case.row::<String>("SELECT run_id FROM task_cards WHERE id=?1", &m_card)?,
        child
    );
    assert_eq!(
        case.row::<String>(
            "SELECT group_concat(task_card_id,',' ORDER BY integration_pos)
             FROM merge_queue_entries WHERE batch_id=?1",
            &batch
        )?,
        format!("{},{}", a.card, m_card)
    );
    assert_eq!(
        case.row::<String>(
            "SELECT state FROM merge_queue_entries WHERE id=?1",
            &c_entry
        )?,
        "superseded"
    );
    assert_eq!(
        case.row::<String>(
            "SELECT state FROM merge_queue_bisections WHERE id=?1",
            &bisection
        )?,
        "closed"
    );
    let show = |path: &str| -> Result<String> {
        Ok(String::from_utf8(engine::git(
            &case.lab.root,
            None,
            &["show", &format!("{integration}:{path}")],
        )?)?)
    };
    assert_eq!(show("src/api.rs")?, k1::API_AFTER);
    assert_eq!(show("src/caller.rs")?, k1::CALLER_MEDIATED);
    assert_eq!(
        case.row::<String>(
            "SELECT group_concat(check_id||':'||state,',' ORDER BY check_id)
             FROM merge_queue_checks WHERE integration_commit=?1 AND entry_id IS NOT NULL",
            &integration
        )?,
        "build:passed,regression:passed"
    );
    assert!(ran(
        &case.module.checks(),
        k1::API_AFTER,
        k1::CALLER_MEDIATED,
        true
    ));
    assert_eq!(
        case.module.observed().first(),
        Some(&b.card),
        "B was the first card admitted"
    );
    assert!(!case.module.observed().contains(&c.card));

    // 8. Evidence: JCS canonical bytes, hash, every section, mutation null.
    let index = case
        .lab
        .db
        .seal_evidence(&batch, &case.runs, &case.sink)
        .await?
        .ok_or("evidence not sealed")?;
    assert_eq!(
        Some(&index),
        case.lab
            .db
            .seal_evidence(&batch, &case.runs, &case.sink)
            .await?
            .as_ref()
    );
    let bytes = run_event_blobs::get(&case.lab.sql, &index.anchor_run_id, &index.sha256)?
        .ok_or("evidence blob")?;
    assert_eq!(bytes.len(), index.bytes as usize);
    assert_eq!(hex::encode(Sha256::digest(&bytes)), index.sha256);
    let doc: Value = serde_json::from_slice(&bytes)?;
    assert_eq!(canonical_json(&doc)?.as_bytes(), bytes.as_slice());
    let mut typed: EvidenceBundleV1 = serde_json::from_slice(&bytes)?;
    assert!(typed.mutation.is_none() && typed.contracts.is_some());
    typed.mutation = Some(());
    assert_eq!(
        canonical_json(&serde_json::to_value(&typed)?)?.as_bytes(),
        bytes.as_slice()
    );
    let object = doc.as_object().ok_or("bundle object")?;
    for key in SECTIONS {
        assert!(object.contains_key(key), "missing section {key}");
    }
    assert_eq!(doc["schema"], "kordox.evidence/1");
    assert_eq!(doc["mutation"], Value::Null);
    assert_eq!(doc["subject"]["batchId"], batch.as_str());
    assert_eq!(doc["subject"]["baseCommit"], case.base.as_str());
    assert_eq!(doc["subject"]["integrationCommit"], integration.as_str());
    assert_eq!(doc["repro"]["commit"], integration.as_str());
    let cards: Vec<&str> = doc["subject"]["cards"]
        .as_array()
        .ok_or("cards")?
        .iter()
        .filter_map(|card| card["taskCardId"].as_str())
        .collect();
    assert_eq!(cards, [a.card.as_str(), m_card.as_str()]);
    let verifier = doc["mergedVerifier"]["checks"].as_array().ok_or("checks")?;
    assert_eq!(verifier.len(), 2);
    assert!(verifier.iter().all(|check| check["state"] == "passed"));
    assert_eq!(doc["contracts"]["deltas"][0]["symbol"], k1::SYMBOL);
    if doc["adversarial"].is_null() {
        assert!(doc["truncated"]
            .as_array()
            .ok_or("truncated")?
            .iter()
            .any(|gap| gap["field"] == "adversarial"));
    }
    assert_eq!(
        case.row::<String>(
            "SELECT mutation_state FROM evidence_bundles WHERE batch_id=?1",
            &batch
        )?,
        "disabled"
    );

    // 9. Each fact was published once on the kernel bus.
    host.shutdown().await;
    let events = case.drain().await;
    let count = |f: &dyn Fn(&KernelEvent) -> bool| events.iter().filter(|e| f(e)).count();
    assert_eq!(
        count(
            &|e| matches!(e, KernelEvent::ContractDeltaRecorded { task_card_id, deltas: 1, notices: 2, .. } if *task_card_id == a.card)
        ),
        1
    );
    assert_eq!(
        count(
            &|e| matches!(e, KernelEvent::MergeConflictLocated { run_id, bisection_id, .. } if *run_id == c.run && *bisection_id == bisection)
        ),
        1
    );
    assert_eq!(
        count(
            &|e| matches!(e, KernelEvent::EvidenceSealed { batch_id, sha256, .. } if *batch_id == batch && *sha256 == index.sha256)
        ),
        1
    );
    Ok(())
}
