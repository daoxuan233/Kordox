#[path = "fixtures/v12_m4/merge_queue/lab.rs"]
mod lab;
#[path = "fixtures/v12_m4/merge_queue/module.rs"]
mod module;

use arr_kernel::{
    approval::confirm,
    storage::repo::{
        approval_audit::{self, AuditEntry},
        verify_profiles::{mark_trusted, VerifyProfileSource},
    },
};
use arr_kernel_api::{ActorContext, ConfirmReason, KernelEvent, Tier};
use lab::{card, Lab, TestResult};
use module::{Module, PROFILE};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::{atomic::Ordering::SeqCst, Arc};

const READY: &str = "EXISTS(SELECT 1 FROM merge_queue_batches WHERE state='ready')";
const MEMBERS:&str="SELECT group_concat(task_card_id,',' ORDER BY integration_pos) FROM merge_queue_entries WHERE state='batched'";

async fn trusted(lab: &mut Lab) -> TestResult<String> {
    let profile = lab
        .db
        .insert_verify_profile_snapshot("p", VerifyProfileSource::RepoFile, PROFILE)
        .await?;
    let actor = ActorContext::desktop().fill_request_id("queue-trust".into());
    let gate = confirm::issue(
        ConfirmReason::VerifyTrust,
        Tier::T2,
        &json!({"decisionId":"verify-trust","rev":"0","profileId":profile.id,"configSha256":profile.config_sha256,
        "commandDetails":"Verify","channel":"desktop"}),
    )?;
    let tx = lab.sql.transaction()?;
    tx.execute(
        "UPDATE orchestration_runs SET verify_profile_id=?1 WHERE id='r1'",
        [&profile.id],
    )?;
    tx.execute("INSERT INTO decisions(id,run_id,kind,state,title,context_json,options_json,choice,
            choice_json,actor,actor_channel,request_id,created_at,resolved_at,rev)
         VALUES ('verify-trust','r1','verify_untrusted','resolved','Confirm',json_quote('Verify'),'[]',
            'trust_and_run',?1,'user','desktop','queue-trust',1,2,1)",[json!({"confirm":gate}).to_string()])?;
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
            request_id: Some("queue-trust".into()),
            outcome: "succeeded".into(),
            detail: json!({"config_sha256":profile.config_sha256,"runId":"r1","decisionId":"verify-trust","confirm":gate}),
            occurred_at: 2,
        },
    )?;
    mark_trusted(&tx, "p", &profile.id, &actor, seq)?;
    tx.commit()?;
    let base = lab.revision(
        "",
        &[
            (".kordox/verify.toml", PROFILE.as_bytes()),
            ("file", b"initial"),
        ],
    )?;
    lab.target(&base)?;
    Ok(base)
}

async fn run(lab: &Lab, module: &Module, condition: &str) -> TestResult<Vec<KernelEvent>> {
    let before = lab.user_state()?;
    let host = lab.start(Arc::new(module.clone()), Some(module.0.launcher.clone()))?;
    lab.until(condition).await?;
    let events = host.stop().await?;
    assert_eq!(before, lab.user_state()?);
    Ok(events)
}

fn audit_states(lab: &Lab) -> TestResult {
    lab.sql.execute_batch(
        "CREATE TABLE seen(card TEXT,state TEXT);
        CREATE TRIGGER track_state AFTER UPDATE OF state ON merge_queue_entries
        BEGIN INSERT INTO seen VALUES(new.task_card_id,new.state); END;",
    )?;
    Ok(())
}

#[tokio::test]
async fn topological_window_verifies_only_anchor_and_whole_segment_then_rebuilds() -> TestResult {
    let mut lab = Lab::new()?;
    let base = trusted(&mut lab).await?;
    let module = Module::default();
    for (id, deps, file) in [
        ("TC-03", vec!["TC-02"], ".kordox/verify.toml"),
        ("TC-01", vec![], "a"),
        ("TC-02", vec!["TC-01"], "b"),
    ] {
        let tip = lab.revision(&base, &[(file, b"card cannot replace suite")])?;
        card(&lab.sql, "r1", id, &deps, &base, &tip)?;
    }
    run(&lab, &module, READY).await?;
    assert_eq!(lab.value::<String>(MEMBERS)?, "TC-01,TC-02,TC-03");
    assert_eq!(
        lab.value::<String>(
            "SELECT group_concat(seq,',' ORDER BY integration_pos) FROM merge_queue_entries"
        )?,
        "2,3,1"
    );
    assert_eq!(module.0.checks.load(SeqCst), 2);
    assert_eq!(module.0.launcher.calls.load(SeqCst), 2);
    assert_eq!(
        lab.value::<i64>("SELECT count(*) FROM merge_queue_checks")?,
        1
    );
    assert_eq!(lab.value::<String>("SELECT e.task_card_id FROM merge_queue_checks c JOIN merge_queue_entries e ON c.entry_id=e.id
        WHERE c.check_id='anchor' AND c.suite='profile' AND c.state='passed' AND c.integration_commit=e.integration_commit")?,"TC-03");
    let queue: String = lab.value("SELECT id FROM merge_queues")?;
    let prefix = format!("refs/kordox/queue/{queue}");
    assert_eq!(lab.git(&["rev-parse", &format!("{prefix}/green")])?, base);
    let tip: String = lab.value(
        "SELECT integration_commit FROM merge_queue_batches WHERE first_seq=1 AND last_seq=3",
    )?;
    for name in ["head", "verified", "e3"] {
        assert_eq!(lab.git(&["rev-parse", &format!("{prefix}/{name}")])?, tip);
    }
    // Simulate a crash between the SQLite transition and its ref mirror.
    lab.git(&["update-ref", "-d", &format!("{prefix}/verified")])?;
    lab.db = arr_kernel::storage::Storage::attach(&lab.paths.db_path)?;
    let host = lab.start(Arc::new(module.clone()), None)?;
    for _ in 0..100 {
        if lab.git(&[
            "for-each-ref",
            "--format=%(objectname)",
            &format!("{prefix}/verified"),
        ])? == tip
        {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(host.stop().await?.is_empty());
    assert_eq!(lab.git(&["rev-parse", &format!("{prefix}/verified")])?, tip);
    assert_eq!(lab.value::<String>(MEMBERS)?, "TC-01,TC-02,TC-03");
    assert_eq!(module.0.checks.load(SeqCst), 2);
    Ok(())
}

#[tokio::test]
async fn conflict_releases_slot_blocked_does_not_split_batch_and_cancellation_propagates(
) -> TestResult {
    let lab = Lab::new()?;
    let base = lab.revision("", &[("a file", b"base\n")])?;
    lab.target(&base)?;
    for (id, deps, file) in [
        ("TC-01", vec![], "a file"),
        ("TC-02", vec![], "a file"),
        ("TC-03", vec!["TC-02"], "dependent"),
        ("TC-04", vec![], "unrelated"),
    ] {
        let tip = lab.revision(&base, &[(file, id.as_bytes())])?;
        card(&lab.sql, "r1", id, &deps, &base, &tip)?;
    }
    let module = Module::default();
    run(&lab, &module, READY).await?;
    assert_eq!(lab.value::<String>(MEMBERS)?, "TC-01,TC-04");
    assert_eq!(
        lab.value::<i64>("SELECT integration_pos FROM merge_queue_entries WHERE seq=4")?,
        2
    );
    assert_eq!(lab.value::<String>("SELECT json_extract(conflict_json,'$.paths[0]') FROM merge_queue_entries
        WHERE state='conflicted' AND integration_pos IS NULL AND length(CAST(conflict_json AS BLOB))<=16384")?,"a file");
    assert_eq!(
        lab.value::<String>("SELECT state FROM merge_queue_entries WHERE seq=3")?,
        "blocked"
    );
    lab.sql.execute(
        "UPDATE merge_queue_entries SET state='cancelled' WHERE seq=2",
        [],
    )?;
    run(
        &lab,
        &module,
        "(SELECT state FROM merge_queue_entries WHERE seq=3)='cancelled'",
    )
    .await?;
    assert_eq!(lab.value::<i64>("SELECT count(*) FROM decisions")?, 0);
    Ok(())
}

#[tokio::test]
async fn full_window_keeps_seventeenth_queued_and_excludes_race_seat() -> TestResult {
    let lab = Lab::new()?;
    let base = lab.revision("", &[])?;
    lab.target(&base)?;
    for i in 1..=17 {
        card(&lab.sql, "r1", &format!("TC-{i:02}"), &[], &base, &base)?;
    }
    lab.sql.execute("UPDATE orchestration_runs SET pins_json=json_object('raceWorktrees',json_array('seat')) WHERE id='r2'",[])?;
    card(&lab.sql, "r2", "TC-18", &[], &base, &base)?;
    let host = lab.start(Arc::new(Module::default()), None)?;
    lab.until(READY).await?;
    assert_eq!(
        lab.value::<i64>("SELECT count(*) FROM merge_queue_entries")?,
        17
    );
    assert_eq!(
        lab.value::<i64>("SELECT count(*) FROM merge_queue_entries WHERE state='batched'")?,
        16
    );
    assert_eq!(lab.value::<String>("SELECT task_card_id FROM merge_queue_entries WHERE state='queued' AND integration_pos IS NULL")?,"TC-17");
    assert_eq!(
        lab.value::<i64>("SELECT count(*) FROM merge_queue_entries WHERE run_id='r2'")?,
        0
    );
    // Simulate only the post-apply database boundary owned by B14.
    lab.sql.execute_batch(
        "BEGIN IMMEDIATE;
         UPDATE merge_queue_batches SET state='applied',applied_at=42,
             shadow_ref='refs/kordox/shadows/pre-merge/fixture' WHERE state='ready';
         UPDATE merge_queue_entries SET state='applied',integration_pos=NULL WHERE state='batched';
         UPDATE merge_queues SET green_commit=verified_commit;
         COMMIT;",
    )?;
    host.sink.notify_batch_applied();
    tokio::time::timeout(std::time::Duration::from_secs(45), lab.until(READY)).await??;
    host.stop().await?;
    assert_eq!(lab.value::<String>(MEMBERS)?, "TC-17");
    assert_eq!(
        lab.value::<i64>("SELECT count(*) FROM companion_outbox")?,
        2
    );
    Ok(())
}

#[tokio::test]
async fn replay_after_epoch_and_head_advance_red_baseline_pauses_without_bisection() -> TestResult {
    let mut lab = Lab::new()?;
    let base = trusted(&mut lab).await?;
    let module = Module::default();
    audit_states(&lab)?;
    for (id, deps) in [("TC-02", vec!["TC-01"]), ("TC-01", vec![])] {
        let h = lab.revision(&base, &[(id, b"content")])?;
        card(&lab.sql, "r1", id, &deps, &base, &h)?;
    }
    run(&lab, &module, READY).await?;
    lab.sql
        .execute("UPDATE merge_queues SET contract_epoch=1", [])?;
    run(
        &lab,
        &module,
        "(SELECT count(*) FROM merge_queue_entries WHERE contract_epoch=1 AND state='batched')=2",
    )
    .await?;
    assert_eq!(module.0.checks.load(SeqCst), 3);
    let advanced = lab.revision(&base, &[("new", b"advanced")])?;
    lab.target(&advanced)?;
    run(
        &lab,
        &module,
        "(SELECT count(*) FROM merge_queue_batches)=3",
    )
    .await?;
    assert_eq!(
        lab.value::<String>("SELECT green_commit FROM merge_queues")?,
        advanced
    );
    assert_eq!(lab.value::<String>(MEMBERS)?, "TC-01,TC-02");
    assert_eq!(module.0.checks.load(SeqCst), 5);
    lab.target(&lab.revision(&advanced, &[("red", b"fail")])?)?;
    run(
        &lab,
        &module,
        "EXISTS(SELECT 1 FROM merge_queues WHERE state='paused' AND pause_reason='baseline_red')",
    )
    .await?;
    assert_eq!(module.0.checks.load(SeqCst), 6);
    assert_eq!(
        lab.value::<i64>("SELECT count(*) FROM seen WHERE state='stale'")?,
        6
    );
    assert_eq!(lab.value::<i64>("SELECT count(*) FROM merge_queue_entries WHERE state='stale' AND integration_pos IS NULL AND batch_id IS NULL")?,2);
    assert_eq!(
        lab.value::<i64>("SELECT count(*) FROM merge_queue_bisections")?,
        0
    );
    assert_eq!(
        lab.value::<i64>("SELECT count(*) FROM merge_queue_batches WHERE state='ready'")?,
        0
    );
    Ok(())
}

#[tokio::test]
async fn failed_segment_stops_without_moving_verified_prefix() -> TestResult {
    let mut lab = Lab::new()?;
    let base = trusted(&mut lab).await?;
    let module = Module::default();
    card(&lab.sql, "r1", "TC-01", &[], &base, &base)?;
    run(&lab, &module, READY).await?;
    let tip: String = lab.value("SELECT verified_commit FROM merge_queues")?;
    card(
        &lab.sql,
        "r1",
        "TC-02",
        &[],
        &base,
        &lab.revision(&base, &[("red", b"fail")])?,
    )?;
    card(&lab.sql, "r1", "TC-03", &[], &base, &base)?;
    audit_states(&lab)?;
    // On fast Linux runners, bisect can advance TC-02 -> ejected and TC-03 -> batched
    // between 50ms polls; track transient failed_verify transitions via the trigger.
    let events = run(
        &lab,
        &module,
        "EXISTS(SELECT 1 FROM seen WHERE card='TC-02' AND state='failed_verify') AND EXISTS(SELECT 1 FROM seen WHERE card='TC-03' AND state='failed_verify')",
    )
    .await?;
    assert_eq!(
        events
            .iter()
            .filter(|e| matches!(e, KernelEvent::MergeEntryVerified { passed: false, .. }))
            .count(),
        2
    );
    assert_eq!(
        lab.value::<String>("SELECT verified_commit FROM merge_queues")?,
        tip
    );
    let members: String = lab.value(MEMBERS)?;
    let failed_checks: i64 =
        lab.value("SELECT count(*) FROM merge_queue_checks WHERE state='failed'")?;
    let tc02_state: String =
        lab.value("SELECT state FROM merge_queue_entries WHERE task_card_id='TC-02'")?;
    assert_ne!(tc02_state, "batched");
    if members == "TC-01" {
        // Bisect may also finish TC-02's standalone and confirmation checks before TC-03 re-batches.
        assert!(
            failed_checks >= 1,
            "expected failed check rows, got {failed_checks}"
        );
        assert!(module.0.checks.load(SeqCst) >= 3);
    } else {
        assert_eq!(members, "TC-01,TC-03");
        assert_eq!(tc02_state, "ejected");
        assert!(
            failed_checks >= 1,
            "expected failed check rows, got {failed_checks}"
        );
        assert!(module.0.checks.load(SeqCst) >= 3);
    }
    Ok(())
}

#[tokio::test]
async fn extended_prefix_supersedes_batch_and_binds_jcs_manifest() -> TestResult {
    let lab = Lab::new()?;
    let base = lab.revision("", &[("z", b"removed"), ("mode", b"same")])?;
    lab.target(&base)?;
    let h = lab.revision(&base, &[("-z", b""), ("+mode", b"same")])?;
    card(&lab.sql, "r1", "TC-01", &[], &base, &h)?;
    let module = Module::default();
    let host = lab.start(Arc::new(module), None)?;
    lab.until(READY).await?;
    let old: String = lab.value("SELECT batch_digest FROM merge_queue_batches")?;
    let h = lab.revision(&base, &[("a", b"added")])?;
    card(&lab.sql, "r2", "TC-02", &[], &base, &h)?;
    host.sink
        .publish(KernelEvent::ContractDeltaRecorded {
            run_id: "r2".into(),
            task_card_id: "TC-02".into(),
            attempt: 1,
            deltas: 0,
            notices: 0,
        })
        .await?;
    tokio::time::timeout(
        std::time::Duration::from_secs(45),
        lab.until("(SELECT count(*) FROM merge_queue_batches)=2"),
    )
    .await??;
    let events = host.stop().await?;
    assert_eq!(
        events
            .iter()
            .filter(|e| matches!(e, KernelEvent::MergeBatchReady { .. }))
            .count(),
        2
    );
    assert_eq!(
        lab.value::<String>(
            "SELECT batch_digest FROM merge_queue_batches WHERE state='superseded'"
        )?,
        old
    );
    let (tip,digest,files):(String,String,String)=lab.sql.query_row("SELECT integration_commit,batch_digest,files_json FROM merge_queue_batches WHERE state='ready'",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
    assert_ne!(digest, old);
    let files: Value = serde_json::from_str(&files)?;
    assert_eq!(
        files,
        json!([
            {"path":"a","change":"added","sha256":hex::encode(Sha256::digest(b"added"))},
            {"path":"mode","change":"modified","sha256":hex::encode(Sha256::digest(b"same"))},
            {"path":"z","change":"deleted","sha256":null}
        ])
    );
    let members:Value=serde_json::from_str(&lab.value::<String>("SELECT json_group_array(json_object('entryId',id,'taskCardId',task_card_id,
        'attempt',attempt,'harvestSha',harvest_sha) ORDER BY integration_pos) FROM merge_queue_entries")?)?;
    let doc = json!({"queueId":lab.value::<String>("SELECT id FROM merge_queues")?,"baseCommit":base,"integrationCommit":tip,"entries":members,"files":files});
    assert_eq!(
        digest,
        hex::encode(Sha256::digest(arr_types::jcs::canonical_json(&doc)?))
    );
    assert_eq!(lab.value::<String>("SELECT json_extract(payload_json,'$.runIds') FROM run_events WHERE kind='merge.batch_ready' AND run_id='r2'")?,r#"["r1","r2"]"#);
    Ok(())
}

#[tokio::test]
async fn merge_queued_single_write_verified_single_write_and_batch_ready_single_write() -> TestResult
{
    let lab = Lab::new()?;
    let base = lab.revision("", &[])?;
    lab.target(&base)?;
    card(&lab.sql, "r1", "TC-01", &[], &base, &base)?;
    let module = Module::default();
    let events = run(&lab, &module, READY).await?;
    let queue_events: Vec<_> = events
        .iter()
        .filter(|event| !matches!(event, KernelEvent::EvidenceSealed { .. }))
        .collect();
    assert!(matches!(
        queue_events.as_slice(),
        [
            KernelEvent::MergeEntryQueued { .. },
            KernelEvent::MergeEntryVerified { passed: true, .. },
            KernelEvent::MergeBatchReady { entries: 1, .. }
        ]
    ));
    let (entry, commit, batch): (String, String, String) = lab.sql.query_row(
        "SELECT id,integration_commit,batch_id FROM merge_queue_entries",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let mut sealed_batches = events.iter().filter_map(|event| match event {
        KernelEvent::EvidenceSealed { batch_id, .. } => Some(batch_id),
        _ => None,
    });
    if let Some(batch_id) = sealed_batches.next() {
        assert_eq!(batch_id, &batch);
        assert!(sealed_batches.next().is_none());
    }
    let keys = [
        format!("merge.queued:{entry}"),
        format!("merge.verified:{entry}:{commit}"),
        format!("merge.batch_ready:{batch}"),
    ];
    let evidence_count_sql = "SELECT count(*) FROM run_events WHERE kind = 'evidence.sealed'";
    let evidence_count = lab.value::<i64>(evidence_count_sql)?;
    assert!(evidence_count <= 1);
    for round in 0..2 {
        if round == 1 {
            // Re-run the producer with exactly the same verification identity.
            lab.sql.execute_batch(
                "UPDATE merge_queue_entries SET state='verifying',batch_id=NULL;
                UPDATE merge_queues SET verified_commit=green_commit;",
            )?;
            assert!(run(
                &lab,
                &module,
                "(SELECT state FROM merge_queue_entries)='passed'"
            )
            .await?
            .is_empty());
            assert_eq!(lab.value::<i64>(evidence_count_sql)?, evidence_count);
        }
        for key in &keys {
            assert_eq!(
                lab.sql.query_row(
                    "SELECT count(*) FROM run_events WHERE run_id='r1' AND idempotency_key=?1",
                    [key],
                    |r| r.get::<_, i64>(0)
                )?,
                1
            );
        }
        assert_eq!(
            lab.value::<i64>(
                "SELECT count(*) FROM run_events WHERE kind NOT IN ('contract.gate', 'evidence.sealed')"
            )?,
            3
        );
        assert_eq!(
            lab.value::<i64>("SELECT count(*) FROM companion_outbox")?,
            1
        );
        let summary: Value = serde_json::from_str(&lab.value::<String>(
            "SELECT summary_json FROM companion_outbox WHERE kind='merge.ready'",
        )?)?;
        assert_eq!(
            summary,
            json!({"type":"merge.ready","runId":"r1","batchId":batch,"entries":1})
        );
    }
    Ok(())
}
