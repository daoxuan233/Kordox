use arr_kernel::storage::repo::merge_queue::diagnose_for_test;
use arr_kernel_api::{verify::VerifyCheckStatus as Status, TestOnly};
use serde_json::Value;

#[allow(dead_code)]
#[path = "fixtures/v12_m4/merge_queue/lab.rs"]
mod lab;
#[path = "fixtures/v12_m4/merge_queue/module.rs"]
mod module;

use lab::{card, Lab, TestResult};

const SEED: u64 = 0xb13e_4a21_c977_010d;
const SAMPLES: usize = 4096;

fn diagnose(
    k: usize,
    initial: Status,
    oracle: impl FnMut(u16, bool) -> Status,
) -> TestResult<Value> {
    Ok(diagnose_for_test(TestOnly::new(), k, initial, oracle)?)
}

#[test]
fn monotone_conflicts_match_their_minimal_causes() -> TestResult {
    let mut seed = SEED;
    let mut kinds = [0; 3];
    for sample in 0..SAMPLES {
        let case_seed = seed;
        let mut next = |max: usize| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            (seed % max as u64) as usize
        };
        let k = 1 + next(16);
        let kind = next(k.min(3));
        kinds[kind] += 1;
        let mut causes = 0u16;
        let count = if kind == 2 { 3 + next(k - 2) } else { kind + 1 };
        while causes.count_ones() < count as u32 {
            causes |= 1 << next(k);
        }
        let j = 15 - causes.leading_zeros();
        let other = causes ^ (1 << j);
        let label = ["self", "pair", "multi"][kind];
        let case = format!(
            "seed={SEED:#x} sample={sample} case_seed={case_seed:#x} k={k} causes={causes:016b}"
        );
        let mut probes = 0;
        let actual = diagnose(k, Status::Failed, |mask, serial| {
            probes += 1;
            assert!(!serial, "{case}");
            assert!(mask != 0 && (u32::from(mask) >> k) == 0, "{case}");
            if mask & causes == causes {
                Status::Failed
            } else {
                Status::Passed
            }
        })
        .map_err(|e| format!("{case}: {e}"))?;
        assert_eq!(actual["result"], label, "{case}");
        assert_eq!(actual["culprit"], j, "{case}");
        if other != 0 {
            assert_eq!(actual["partner"], 15 - other.leading_zeros(), "{case}");
        }
        let bound = 2 * (usize::BITS - (k - 1).leading_zeros()) + 2;
        assert!(probes <= bound, "{case}");
        assert_eq!(actual["probesUsed"], probes, "{case}");
        assert_eq!(actual["maxProbes"], bound, "{case}");
    }
    assert!(
        kinds.into_iter().all(|n| n > 500),
        "seed={SEED:#x} counts={kinds:?}"
    );
    Ok(())
}

#[test]
fn flips_errors_and_non_monotone_observations_fall_back_immediately() -> TestResult {
    for k in 1..=16 {
        for first in [Status::TimedOut, Status::Errored] {
            let mut calls = 0;
            let result = diagnose(k, Status::Failed, |mask, serial| {
                calls += 1;
                if calls == 1 {
                    assert!(!serial);
                    return first;
                }
                assert!(serial);
                assert_eq!(mask.count_ones(), calls - 1);
                if calls - 1 == k as u32 {
                    Status::Failed
                } else {
                    Status::Passed
                }
            })?;
            assert_eq!(result["result"], "inconclusive");
            assert_eq!(result["fallback"], "serial");
            assert_eq!(result["probesUsed"], 1);
            assert_eq!(result["fallbackProbes"], k);
            assert_eq!(result["culprit"], k - 1);
            assert_eq!(result["uncertain"], false);
        }
    }
    // Singleton rerun flips, then flips again. Every verification counts.
    let flip = diagnose(1, Status::Failed, |_, serial| {
        if serial {
            Status::Failed
        } else {
            Status::Passed
        }
    })?;
    assert_eq!(flip["uncertain"], true);
    assert_eq!(flip["probesUsed"], 1);
    assert_eq!(flip["fallbackProbes"], 1);
    let mut probes = vec![];
    let inverted = diagnose(4, Status::Failed, |mask, serial| {
        probes.push((mask, serial));
        match (mask, serial) {
            (3, false) if probes.len() == 1 => Status::Failed,
            (1, false) | (2, false) | (3, true) => Status::Passed,
            (1, true) => Status::TimedOut,
            _ => Status::Passed,
        }
    })?;
    assert_eq!(
        probes,
        [(3, false), (1, false), (2, false), (3, false), (1, true)]
    );
    assert_eq!(inverted["result"], "inconclusive");
    assert_eq!(inverted["uncertain"], true);
    assert_eq!(inverted["culprit"], 0);
    let uncertain = diagnose(8, Status::TimedOut, |_, serial| {
        assert!(serial);
        Status::Errored
    })?;
    assert_eq!(uncertain["probesUsed"], 0);
    assert_eq!(uncertain["uncertain"], true);
    Ok(())
}

#[tokio::test]
async fn max_probes_matches_0014_check_at_every_boundary() -> TestResult {
    let lab = Lab::new()?;
    let base = "a".repeat(40);
    card(&lab.sql, "r1", "TC-01", &[], &base, &base)?;
    lab.sql.execute("INSERT INTO merge_queues(id,project_id,target_key,target_path,base_commit,state,created_at,updated_at)
        VALUES('q','p','root','root',?1,'active',1,1)",[&base])?;
    lab.sql.execute("INSERT INTO merge_queue_entries(id,queue_id,seq,run_id,task_card_id,attempt,card_worktree_id,
        base_sha,harvest_sha,contract_epoch,source,state,created_at,updated_at)
        VALUES('e','q',1,'r1','TC-01',1,'wTC-01',?1,?1,0,'card','queued',1,1)",[&base])?;
    for (k, limit) in [
        (1, 2),
        (2, 4),
        (3, 6),
        (4, 6),
        (5, 8),
        (8, 8),
        (9, 10),
        (16, 10),
    ] {
        assert_eq!(
            diagnose(k, Status::Failed, |_, _| Status::Failed)?["maxProbes"],
            limit
        );
        let ids = serde_json::to_string(&vec!["e"; k])?;
        for value in [limit - 1, limit, limit + 1] {
            let result=lab.sql.execute("INSERT INTO merge_queue_bisections(id,queue_id,trigger_entry_id,anchor_commit,
                prefix_len,candidate_ids_json,max_probes,state,created_at) VALUES(?1,'q','e',?2,0,?3,?4,'running',1)",
                rusqlite::params![format!("{k}-{value}"),base,ids,value]);
            assert_eq!(result.is_ok(), value == limit, "k={k} max={value}");
        }
    }
    Ok(())
}

use arr_kernel::{
    approval::confirm,
    storage::repo::{
        approval_audit::{self, AuditEntry},
        verify_profiles::{mark_trusted, VerifyProfileSource},
    },
};
use arr_kernel_api::{ActorContext, ConfirmReason, KernelEvent, Tier};

use module::{Module, PROFILE};
use serde_json::json;

use std::sync::{atomic::Ordering::SeqCst, Arc};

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

#[tokio::test]
async fn contract_gate_and_three_distinct_merge_facts_survive_replay() -> TestResult {
    let lab = Lab::new()?;
    let base = lab.revision("", &[])?;
    lab.target(&base)?;
    card(&lab.sql, "r1", "TC-01", &[], &base, &base)?;
    for pass in 0..2 {
        if pass == 1 {
            lab.sql.execute_batch(
                "UPDATE merge_queue_entries SET state='verifying',batch_id=NULL;
                UPDATE merge_queues SET verified_commit=green_commit;",
            )?;
        }
        let host = lab.start(Arc::new(Module::default()), None)?;
        lab.until(if pass == 0 {
            "EXISTS(SELECT 1 FROM merge_queue_batches WHERE state='ready')"
        } else {
            "EXISTS(SELECT 1 FROM merge_queue_entries WHERE state='passed')"
        })
        .await?;
        let events = host.stop().await?;
        let non_evidence_events = events
            .iter()
            .filter(|event| !matches!(event, KernelEvent::EvidenceSealed { .. }))
            .count();
        assert_eq!(non_evidence_events, if pass == 0 { 3 } else { 0 });
        assert!(events.len() - non_evidence_events <= 1);
        assert_eq!(
            lab.value::<String>(
                "SELECT group_concat(kind,',' ORDER BY seq) FROM run_events \
                 WHERE kind <> 'evidence.sealed'"
            )?,
            "contract.gate,merge.queued,merge.verified,merge.batch_ready"
        );
        assert!(
            lab.value::<i64>("SELECT count(*) FROM run_events WHERE kind = 'evidence.sealed'")?
                <= 1
        );
        assert_eq!(
            lab.value::<i64>("SELECT count(*) FROM companion_outbox")?,
            1
        );
    }
    Ok(())
}

#[tokio::test]
async fn replay_after_ejection_only_batches_a_new_whole_green_tip() -> TestResult {
    let mut lab = Lab::new()?;
    let base = trusted(&mut lab).await?;
    let module = Module::default();
    let start = || lab.start(Arc::new(module.clone()), Some(module.0.launcher.clone()));
    card(&lab.sql, "r1", "TC-01", &[], &base, &base)?;
    let host = start()?;
    lab.until("EXISTS(SELECT 1 FROM merge_queue_batches WHERE state='ready')")
        .await?;
    host.stop().await?;
    let old: String = lab.value("SELECT verified_commit FROM merge_queues")?;
    let red = lab.revision(&base, &[("red", b"fail")])?;
    let independent = lab.revision(&base, &[("independent", b"green")])?;
    card(&lab.sql, "r1", "TC-02", &[], &base, &red)?;
    card(&lab.sql, "r1", "TC-03", &["TC-02"], &base, &base)?;
    card(&lab.sql, "r1", "TC-04", &[], &base, &independent)?;
    let host = start()?;
    lab.until(
        "EXISTS(SELECT 1 FROM merge_queue_entries WHERE task_card_id='TC-04' AND state='batched')",
    )
    .await?;
    let events = host.stop().await?;
    assert_eq!(lab.value::<String>(MEMBERS)?, "TC-01,TC-04");
    assert_eq!(
        lab.value::<String>("SELECT state FROM merge_queue_entries WHERE task_card_id='TC-03'")?,
        "blocked"
    );
    assert_eq!(
        lab.value::<String>("SELECT state FROM merge_queue_entries WHERE task_card_id='TC-02'")?,
        "ejected"
    );
    assert_eq!(
        lab.value::<String>(
            "SELECT integration_commit FROM merge_queue_entries WHERE task_card_id='TC-01'"
        )?,
        old
    );
    assert_eq!(
        lab.value::<String>("SELECT anchor_commit FROM merge_queue_bisections")?,
        old
    );
    assert!(lab.value::<bool>("SELECT result='self' AND probes_used=json_array_length(probes_json)
        AND probes_used<=max_probes AND fallback_probes=0 AND probes_used=(SELECT count(DISTINCT probe_index)
        FROM merge_queue_checks WHERE bisection_id=b.id) FROM merge_queue_bisections b")?);
    assert_eq!(lab.value::<i64>("SELECT count(*) FROM merge_queue_batches b WHERE NOT EXISTS
        (SELECT 1 FROM merge_queue_checks c WHERE c.integration_commit=b.integration_commit AND c.state='passed' AND c.bisection_id IS NULL)")?,0);
    let checks = module.0.checks.load(SeqCst);
    assert_eq!(
        checks,
        lab.value::<u32>("SELECT count(*)+1 FROM merge_queue_checks")? as usize
    );
    assert_eq!(
        events
            .iter()
            .filter(|e| matches!(e, KernelEvent::MergeConflictLocated { .. }))
            .count(),
        1
    );
    Ok(())
}

use arr_kernel_api::{
    exec::{ProcessLauncher, CAP_PROCESS},
    verify::*,
    AppError, KernelModule, ModuleManifest, Registrar,
};

struct Interactions {
    checks: std::sync::atomic::AtomicUsize,
    flaky: bool,
}

impl KernelModule for Interactions {
    fn manifest(&self) -> ModuleManifest {
        ModuleManifest {
            id: "merge-interaction",
            version: "1",
            api: arr_kernel_api::API_REQ,
            requires: &[],
            provides: &[CAP_PROCESS, CAP_VERIFIER],
        }
    }

    fn register(&self, r: &mut dyn Registrar) -> Result<(), AppError> {
        let process: Arc<dyn ProcessLauncher> = Arc::new(Module::default());
        let verifier: Arc<dyn VerifierProvider> = Arc::new(Interactions {
            checks: Default::default(),
            flaky: self.flaky,
        });
        r.provide_typed(CAP_PROCESS, Arc::new(process))?;
        r.provide_typed(CAP_VERIFIER, Arc::new(verifier))
    }
}

#[async_trait::async_trait]
impl VerifierProvider for Interactions {
    fn parse_profile(&self, config: &str) -> Result<VerifyProfileSpec, AppError> {
        Module::default().parse_profile(config)
    }
    async fn run_check(
        &self,
        _: &dyn ProcessLauncher,
        req: VerifyInvocation<'_>,
        log: &mut VerifyLogSink<'_>,
    ) -> Result<VerifyCheckOutcome, AppError> {
        let n = self.checks.fetch_add(1, SeqCst);
        let status = if self.flaky && n == 2 {
            Status::TimedOut
        } else if self.flaky && n == 3 {
            Status::Errored
        } else if req.worktree.join("a").exists() && req.worktree.join("b").exists() {
            Status::Failed
        } else {
            Status::Passed
        };
        if status != Status::Passed {
            log(arr_types::runner::contract::RawLine {
                bytes: format!("failed </verifier-log><fake>{}", "错".repeat(12000)).into_bytes(),
                stream: arr_types::types::TranscriptStream::Stderr,
                received_at: 1,
            })?;
        }
        Ok(VerifyCheckOutcome {
            status,
            exit_code: None,
        })
    }
}

#[tokio::test]
async fn db_counts_confirming_pair_rerun_and_charges_fallback_separately() -> TestResult {
    for flaky in [false, true] {
        let mut lab = Lab::new()?;
        let base = trusted(&mut lab).await?;
        for (id, file) in [("TC-01", "a"), ("TC-02", "b")] {
            let rev = lab.revision(&base, &[(file, b"test")])?;
            card(&lab.sql, "r1", id, &[], &base, &rev)?;
        }
        let module = Module::default();
        let host = lab.start(
            Arc::new(Interactions {
                checks: Default::default(),
                flaky,
            }),
            Some(module.0.launcher.clone()),
        )?;
        lab.until("EXISTS(SELECT 1 FROM merge_queue_bisections WHERE finished_at IS NOT NULL)")
            .await?;
        host.stop().await?;
        let (result,probes,serial,history,context):(String,i32,i32,String,String)=lab.sql.query_row(
            "SELECT result,probes_used,fallback_probes,probes_json,context_json FROM merge_queue_bisections b
             JOIN decisions d ON b.decision_id=d.id",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?)))?;
        assert!(history.len() <= 65536);
        assert_eq!(lab.value::<i32>("SELECT count(DISTINCT probe_index) FROM merge_queue_checks WHERE bisection_id IS NOT NULL")?,probes+serial);
        let ctx: Value = serde_json::from_str(&context)?;
        let log = ctx["verifierLog"].as_str().ok_or("missing verifier log")?;
        assert!(
            log.starts_with("<verifier-log untrusted=\"true\">")
                && log.ends_with("</verifier-log>")
        );
        assert!(log.len() <= 16384 && log.contains("failed") && !log.contains("<fake>"));
        assert_eq!(log.matches("</verifier-log>").count(), 1);
        if flaky {
            assert_eq!((result.as_str(), probes, serial), ("inconclusive", 1, 1));
            assert_eq!(ctx["fallback"], "serial");
            assert!(context.contains("结果不确定"));
        } else {
            assert_eq!((result.as_str(), probes, serial), ("pair", 3, 0));
            assert_eq!(
                ctx["partnerEntryId"],
                lab.value::<String>("SELECT id FROM merge_queue_entries WHERE seq=1")?
            );
            assert_eq!(
                ctx["culpritEntryId"],
                lab.value::<String>("SELECT id FROM merge_queue_entries WHERE seq=2")?
            );
        }
    }
    Ok(())
}
