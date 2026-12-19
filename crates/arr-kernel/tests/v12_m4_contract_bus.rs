#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[path = "fixtures/v12_m4/contract_bus/lab.rs"]
mod lab;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

use arr_kernel::{
    clock::now_utc_ms,
    companion::outbox::spawn_outbox_projector,
    ipc::dto::{Role, RunTarget, SpanState},
    kernel::KernelBuilder,
    orchestrator::events::KernelEventSink,
    runner::contract::RunProfile,
    runs::{RunService, StepSpawn, StepStarted},
    sandbox::SandboxSeed,
};
use arr_kernel_api::{
    contracts::{
        ContractDelta, ContractIndex, ContractIndexer, ContractInput, SymbolChange,
        CAP_CONTRACTS_INDEX,
    },
    AppError, EventBus, KernelEvent, KernelModule, ModuleManifest, Registrar, TestOnly,
    TopicPattern,
};
use lab::{Case, Module, Result};
use rusqlite::params;
use serde_json::json;
use std::{sync::Arc, time::Duration};

#[tokio::test]
async fn contract_delta_single_write() -> Result {
    let case = Case::new()?;
    case.queue()?;
    let kernel = case.kernel(Some(Module::default()))?;
    let runs = case.service(&kernel);
    let db = &case.lab.db;
    let projector = spawn_outbox_projector(kernel.events(), db.clone(), Arc::new(now_utc_ms));
    let mut stream = kernel.events().subscribe(TopicPattern::new("*"));
    let kernel = Arc::new(tokio::sync::Mutex::new(kernel));
    let sink = KernelEventSink::new(tokio::runtime::Handle::current(), move |req| {
        let kernel = kernel.clone();
        async move { req.dispatch(kernel.lock().await.events()).await }
    });
    let runs = runs.with_kernel_events(sink.clone());
    case.harvested(0, &case.head)?;
    let outbox = || case.value::<i64>("SELECT count(*) FROM companion_outbox");
    let initial = outbox()?;
    for _ in 0..2 {
        runs.recover_contracts(db).await?;
        for kind in ["delta", "gate"] {
            let suffix = if kind == "gate" { ":clean" } else { "" };
            let count: i64 = case.lab.sql.query_row(
                "SELECT count(*) FROM run_events WHERE run_id=?1 AND idempotency_key=?2",
                params![
                    case.lab.runs[0],
                    format!("contract.{kind}:{}:1{suffix}", case.lab.cards[0])
                ],
                |r| r.get(0),
            )?;
            assert_eq!(count, 1);
        }
        assert_eq!(outbox()?, initial);
        assert_eq!(
            case.value::<i64>("SELECT count(*) FROM contract_deltas")?,
            1
        );
        assert_eq!(
            case.value::<i64>("SELECT count(*) FROM contract_notices")?,
            1
        );
        assert_eq!(
            case.value::<i64>("SELECT contract_epoch FROM merge_queues")?,
            1
        );
    }
    let event = tokio::time::timeout(Duration::from_secs(2), stream.recv())
        .await?
        .ok_or("missing delta")?
        .payload;
    assert!(
        matches!(&event,KernelEvent::ContractDeltaRecorded{run_id,task_card_id,attempt:1,deltas:1,notices:1}
        if run_id==&case.lab.runs[0]&&task_card_id==&case.lab.cards[0])
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(100), stream.recv())
            .await
            .is_err()
    );
    sink.publish(event).await?;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(outbox()?, initial);
    projector.abort();
    Ok(())
}

#[tokio::test]
async fn consumer_priority_and_whole_notice_limit() -> Result {
    let case = Case::new()?;
    let l = &case.lab;
    l.sql.execute(
        "UPDATE task_cards SET depends_on_json=json_array(?1),write_scope_json=json_array('src/')
         WHERE id=?2",
        params![l.cards[0], l.cards[1]],
    )?;
    let runs = case.service(&case.kernel(Some(Module {
        extra_symbols: 7,
        ..Default::default()
    }))?);
    case.harvested(0, &case.head)?;
    runs.recover_contracts(&l.db).await?;
    assert_eq!(
        case.value::<i64>("SELECT count(*) FROM contract_notices WHERE reason='depends_on'")?,
        8
    );
    let summary = runs
        .dispatch_amend_for_test(TestOnly::new(), &l.db, &l.runs[1], &l.steps[1], &l.cards[1])
        .await?
        .ok_or("missing summary")?;
    assert!(summary.text.len() <= 4096);
    assert_eq!(summary.notice_ids.len(), 5);
    assert!(summary.text.ends_with("(3 notices omitted)"));
    assert_eq!(summary.text.matches(&"x".repeat(900)).count(), 4);
    Ok(())
}

#[tokio::test]
async fn normalized_scope_and_exact_mention_only() -> Result {
    for (scope, goal, reason) in [
        ("src/old/../", "calculate()", Some("write_scope")),
        ("src\\consumer.rs", "edit", Some("write_scope")),
        ("../src/", "recalculate()", None),
        ("elsewhere/a.rs", "calculate_later()", None),
        ("elsewhere/a.rs", "calculate()", Some("mention")),
        (
            "SRC/",
            "edit",
            cfg!(any(windows, target_os = "macos")).then_some("write_scope"),
        ),
    ] {
        let case = Case::new()?;
        let l = &case.lab;
        l.sql.execute(
            "UPDATE task_cards SET write_scope_json=json_array(?1),goal=?2 WHERE id=?3",
            params![scope, goal, l.cards[1]],
        )?;
        let runs = case.service(&case.kernel(Some(Module::default()))?);
        case.harvested(0, &case.head)?;
        runs.recover_contracts(&l.db).await?;
        let actual = case.value::<Option<String>>("SELECT max(reason) FROM contract_notices")?;
        assert_eq!(actual.as_deref(), reason, "{scope}");
    }
    Ok(())
}

#[tokio::test]
async fn restart_and_enqueue_recheck_are_fail_closed() -> Result {
    let case = Case::new()?;
    case.harvested(0, &case.head)?;
    assert!(!case.enqueue(0)?);
    let kernel = case.kernel(Some(Module::default()))?;
    let runs = case.service(&kernel);
    assert!(!case.enqueue(0)?);
    runs.recover_contracts(&case.lab.db).await?;
    assert_eq!(case.state(0, 1)?, "clean");
    {
        let tx = case.lab.sql.unchecked_transaction()?;
        tx.execute("INSERT INTO run_events(run_id,seq,kind,schema_version,payload_json,idempotency_key,created_at)
            SELECT run_id,seq+1,kind,schema_version,json_set(payload_json,'$.state','stopped'),'test-stopped',created_at
            FROM run_events WHERE kind='contract.gate'",[])?;
        let before = tx.total_changes();
        assert!(!arr_kernel::storage::repo::contracts::enqueue_for_test(
            TestOnly::new(),
            &tx,
            &case.lab.cards[0]
        )?);
        assert_eq!(tx.total_changes(), before);
        tx.rollback()?;
    }
    assert!(case.enqueue(0)?);
    Ok(())
}

#[tokio::test]
async fn failed_ledger_transaction_is_retried_not_bypassed() -> Result {
    let case = Case::new()?;
    let l = &case.lab;
    let runs = case.service(&case.kernel(Some(Module::default()))?);
    case.queue()?;
    case.harvested(0, &case.head)?;
    l.sql.execute_batch(
        "CREATE TRIGGER interrupt_gate BEFORE INSERT ON run_events WHEN NEW.kind='contract.gate'
         BEGIN SELECT RAISE(ABORT,'simulated write failure'); END;",
    )?;
    assert!(runs.recover_contracts(&l.db).await.is_err());
    assert!(!case.enqueue(0)?);
    assert_eq!(
        case.value::<i64>("SELECT count(*) FROM contract_deltas")?,
        0
    );
    assert_eq!(
        case.value::<i64>("SELECT count(*) FROM contract_notices")?,
        0
    );
    assert_eq!(
        case.value::<i64>("SELECT contract_epoch FROM merge_queues")?,
        0
    );
    assert_eq!(
        case.value::<i64>("SELECT count(*) FROM run_events WHERE kind='contract.delta'")?,
        0
    );
    l.sql.execute_batch("DROP TRIGGER interrupt_gate")?;
    runs.recover_contracts(&l.db).await?;
    assert_eq!(case.state(0, 1)?, "clean");
    assert!(case.enqueue(0)?);
    Ok(())
}

#[tokio::test]
async fn bypass_requires_a_persisted_reason_and_no_delta() -> Result {
    for failed in [false, true] {
        let case = Case::new()?;
        let kernel = case.kernel(failed.then(Module::default))?;
        let runs = case.service(&kernel);
        case.harvested(
            0,
            if failed {
                "0000000000000000000000000000000000000000"
            } else {
                &case.head
            },
        )?;
        runs.recover_contracts(&case.lab.db).await?;
        assert_eq!(case.state(0, 1)?, "bypassed");
        assert_eq!(case.value::<String>("SELECT json_extract(payload_json,'$.reason') FROM run_events WHERE kind='contract.gate'")?,
            if failed{"index_failed"}else{"indexer_unavailable"});
        assert_eq!(
            case.value::<i64>("SELECT count(*) FROM contract_deltas")?,
            0
        );
        assert_eq!(
            case.value::<i64>("SELECT count(*) FROM contract_notices")?,
            0
        );
        assert!(case.enqueue(0)?);
    }
    Ok(())
}

#[tokio::test]
async fn zero_deltas_recorded_but_only_new_tokens_drift() -> Result {
    let case = Case::new()?;
    case.queue()?;
    let runs = case.service(&case.kernel(Some(Module::default()))?);
    case.drift(&runs, "recalculate(); calculate_later();")
        .await?;
    assert_eq!(case.state(1, 1)?, "clean");
    assert_eq!(
        case.value::<String>("SELECT status FROM contract_notices")?,
        "stale"
    );
    assert_eq!(case.value::<i64>("SELECT count(*) FROM decisions")?, 0);
    assert_eq!(case.value::<i64>("SELECT count(*) FROM run_events WHERE kind='contract.delta' AND json_extract(payload_json,'$.deltas')=0")?,1);
    assert_eq!(
        case.value::<i64>("SELECT contract_epoch FROM merge_queues")?,
        1
    );
    Ok(())
}

#[tokio::test]
async fn dismissed_is_not_an_enqueue_verdict() -> Result {
    for (choice, state, open) in [
        ("stop", "stopped", false),
        ("accept_drift", "accepted_drift", true),
    ] {
        let case = Case::new()?;
        let runs = case.service(&case.kernel(Some(Module::default()))?);
        case.drift(&runs, "calculate();").await?;
        assert_eq!(case.state(1, 1)?, "drift");
        assert_eq!(
            case.value::<String>("SELECT status FROM contract_notices")?,
            "drift"
        );
        assert!(!case.enqueue(1)?);
        case.resolve(choice).await?;
        assert!(!case.enqueue(1)?);
        for _ in 0..2 {
            runs.recover_contracts(&case.lab.db).await?;
        }
        assert_eq!(case.state(1, 1)?, state);
        assert_eq!(
            case.value::<String>("SELECT status FROM contract_notices")?,
            "dismissed"
        );
        assert_eq!(case.enqueue(1)?, open);
    }
    Ok(())
}

async fn start_consumer(case: &Case, runs: &RunService) -> Result<StepStarted> {
    let lab = &case.lab;
    lab.sql.execute(
        "UPDATE orchestration_runs SET state='execution',ended_at=NULL WHERE id=?1",
        [&lab.runs[1]],
    )?;
    let spawn = StepSpawn {
        output_schema: None,
        turn_id: "p2".into(),
        parent_span_id: None,
        target: RunTarget {
            role: Role::Codex,
            alias: None,
            effort: None,
            node: None,
        },
        prompt: "edit".into(),
        refs: vec![],
        profile: RunProfile::SandboxWrite,
        seed: Some(SandboxSeed {
            run_id: lab.runs[1].clone(),
            project_root: lab.root.clone(),
            card_key: "TC-01".into(),
            attempt: 1,
            base_head: None,
            write_scope: vec!["source.txt".into()],
        }),
    };
    let job = runs
        .queue_contract_step_for_test(
            TestOnly::new(),
            &lab.db,
            case.rig.config.clone(),
            &case.runners,
            spawn,
            lab.steps[1].clone(),
        )
        .await?;
    Ok(job)
}

#[tokio::test]
async fn real_card_dispatch_delivers_at_admission() -> Result {
    let case = Case::new()?;
    let lab = &case.lab;
    let module = Module::default();
    let runs = case.service(&case.kernel(Some(module.clone()))?);
    case.harvested(0, &case.head)?;
    runs.recover_contracts(&lab.db).await?;
    assert_eq!(
        case.value::<String>("SELECT status FROM contract_notices")?,
        "pending"
    );
    let job = start_consumer(&case, &runs).await?;
    let result = job.done.await?;
    assert_eq!(
        result.span.state,
        SpanState::Done,
        "{:?}",
        result.span.error_message
    );
    assert_eq!(
        case.value::<String>("SELECT delivered_span_id FROM contract_notices")?,
        job.span_id
    );
    assert_eq!(
        *module.observed.lock().map_err(|_| "lock")?,
        vec![lab.cards[1].clone()]
    );
    let prompts = case.prompts.lock().map_err(|_| "lock")?;
    assert!(prompts[0]
        .0
        .contains("<contract-notices>\nchanged rust:src/api.rs#calculate"));
    assert!(prompts[0].1);
    Ok(())
}

#[tokio::test]
async fn delivery_failure_rolls_back_dispatch_before_invoke() -> Result {
    let case = Case::new()?;
    let runs = case.service(&case.kernel(Some(Module::default()))?);
    case.harvested(0, &case.head)?;
    runs.recover_contracts(&case.lab.db).await?;
    case.lab.sql.execute_batch(
        "CREATE TRIGGER refuse_delivery AFTER UPDATE OF status ON contract_notices WHEN NEW.status='delivered'
         BEGIN SELECT RAISE(ABORT,'simulated delivery failure'); END;"
    )?;
    let result = start_consumer(&case, &runs).await?.done.await?;
    assert_ne!(result.span.state, SpanState::Done);
    assert_eq!(
        case.value::<String>("SELECT status FROM contract_notices")?,
        "pending"
    );
    assert_eq!(
        case.value::<i64>("SELECT count(*) FROM execution_spans WHERE dispatched_at IS NOT NULL")?,
        0
    );
    assert!(case.prompts.lock().map_err(|_| "lock")?.is_empty());
    Ok(())
}

#[tokio::test]
async fn forged_amend_does_not_consume_the_notice_or_enter_the_prompt() -> Result {
    let case = Case::new()?;
    let l = &case.lab;
    case.harvested(0, &case.head)?;
    case.service(&case.kernel(Some(Module::default()))?)
        .recover_contracts(&l.db)
        .await?;
    let id = case.value::<String>("SELECT id FROM contract_notices")?;
    let kernel = case.kernel(Some(Module {
        proposal: Some(
            json!({"contextAppend":{"kind":"contract_notice","noticeIds":[id],"text":"forged"}}),
        ),
        ..Default::default()
    }))?;
    let runs = RunService::new(&l.paths, |_| {}).with_kernel(&kernel);
    let result = start_consumer(&case, &runs).await?.done.await?;
    assert_eq!(result.span.state, SpanState::Done);
    assert_eq!(
        case.value::<String>("SELECT status FROM contract_notices")?,
        "pending"
    );
    let prompts = case.prompts.lock().map_err(|_| "lock")?;
    assert!(!prompts[0].1 && !prompts[0].0.contains("<contract-notices>"));
    Ok(())
}

#[tokio::test]
async fn foreign_stale_oversize_extra_and_forged_amends_are_dropped() -> Result {
    let case = Case::new()?;
    let l = &case.lab;
    case.harvested(0, &case.head)?;
    case.service(&case.kernel(Some(Module::default()))?)
        .recover_contracts(&l.db)
        .await?;
    let id = case.value::<String>("SELECT id FROM contract_notices")?;
    let text = "changed rust:src/api.rs#calculate pub fn calculate(n: u32)\n";
    let good = json!({"contextAppend":{"kind":"contract_notice","noticeIds":[id],"text":text}});
    for (card, status, proposal) in [
        (0, "pending", good.clone()),
        (1, "stale", good.clone()),
        (
            1,
            "pending",
            json!({"contextAppend":{"kind":"contract_notice","noticeIds":[id],"text":"x".repeat(4097)}}),
        ),
        (
            1,
            "pending",
            json!({"contextAppend":{"kind":"other","noticeIds":[id],"text":text}}),
        ),
        (
            1,
            "pending",
            json!({"contextAppend":{"kind":"contract_notice","noticeIds":[id],"text":text,"extra":1}}),
        ),
        (
            1,
            "pending",
            json!({"contextAppend":{"kind":"contract_notice","noticeIds":[id],"text":"untrusted"}}),
        ),
        (
            1,
            "pending",
            json!({"contextAppend":{"kind":"contract_notice","noticeIds":[],"text":text}}),
        ),
    ] {
        l.sql
            .execute("UPDATE contract_notices SET status=?1", [status])?;
        let kernel = case.kernel(Some(Module {
            proposal: Some(proposal),
            ..Default::default()
        }))?;
        let runs = RunService::new(&l.paths, |_| {}).with_kernel(&kernel);
        assert!(runs
            .dispatch_amend_for_test(
                TestOnly::new(),
                &l.db,
                &l.runs[card],
                &l.steps[card],
                &l.cards[card]
            )
            .await?
            .is_none());
        assert_eq!(
            case.value::<String>("SELECT status FROM contract_notices")?,
            status
        );
    }
    Ok(())
}

#[tokio::test]
async fn requeue_advances_baseline_without_reopening_original_run() -> Result {
    for live in [false, true] {
        let case = Case::new()?;
        let l = &case.lab;
        let module = Module::default();
        let runs = case.service(&case.kernel(Some(module.clone()))?);
        if live {
            l.sql.execute(
                "UPDATE orchestration_runs SET state='execution',ended_at=NULL WHERE id=?1",
                [&l.runs[1]],
            )?;
        } else {
            case.queue()?;
        }
        case.drift(&runs, "calculate();").await?;
        if !live {
            l.sql
                .execute("UPDATE merge_queues SET head_commit=?1", [&case.head])?;
        }
        case.resolve("requeue_with_notice").await?;
        let snapshot = || {
            case.value::<String>("SELECT json_array(r.state,r.pins_json,s.state,s.span_id,s.attempt,s.output_json)
            FROM orchestration_runs r JOIN orchestration_steps s ON r.id=s.run_id WHERE r.turn_id='p2' AND s.attempt=1")
        };
        let before = snapshot()?;
        runs.reconcile_contracts(&l.db, case.rig.config.clone(), &case.runners)
            .await?;
        assert_eq!(case.state(1, 1)?, "superseded");
        assert!(!case.enqueue(1)?);
        tokio::time::timeout(Duration::from_secs(60),async{
            loop {
                let status=case.value::<Option<String>>("SELECT e.state FROM orchestration_steps s JOIN execution_spans e ON s.span_id=e.id WHERE s.attempt=2")?;
                if let Some(state)=status.filter(|s|matches!(s.as_str(),"done"|"failed"|"interrupted")){
                    assert_eq!(state,"done","{:?}",case.value::<Option<String>>("SELECT error_message FROM execution_spans WHERE error_message IS NOT NULL LIMIT 1").ok());
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Ok::<_,Box<dyn std::error::Error>>(())
        }).await??;
        runs.reconcile_contracts(&l.db, case.rig.config.clone(), &case.runners)
            .await?;
        assert_eq!(case.state(1, 2)?, "clean");
        assert_eq!(
            case.value::<String>("SELECT base_sha FROM card_worktrees WHERE attempt=2")?,
            if live {
                case.base.clone()
            } else {
                case.head.clone()
            }
        );
        assert_eq!(
            case.value::<i64>(
                "SELECT count(*) FROM merge_queue_entries WHERE source='requeue' AND attempt=2"
            )?,
            1
        );
        assert_eq!(snapshot()?, before);
        assert_eq!(
            *module.observed.lock().map_err(|_| "lock")?,
            vec![l.cards[1].clone()]
        );
        let prompts = case.prompts.lock().map_err(|_| "lock")?;
        assert_eq!(prompts.len(), 1);
        assert!(prompts[0].1 && prompts[0].0.contains("<contract-notices>"));
    }
    Ok(())
}

#[test]
fn no_await_after_final_admission() -> Result {
    let service = include_str!("../src/runs/service.rs");
    let gate = service.rsplit_once("launch_gate(").ok_or("gate")?.1;
    assert_eq!(
        gate.split_once("runner::invoke")
            .ok_or("invoke")?
            .0
            .matches(".await")
            .count(),
        2
    );
    Ok(())
}

#[derive(Clone, Copy)]
struct DeltaFixture(fn(&mut Vec<ContractDelta>));

impl ContractIndexer for DeltaFixture {
    fn index(&self, inputs: &[ContractInput]) -> ContractIndex {
        let mut index = Module::default().index(inputs);
        if !index.deltas.is_empty() {
            (self.0)(&mut index.deltas);
        }
        index
    }
}

impl KernelModule for DeltaFixture {
    fn manifest(&self) -> ModuleManifest {
        Module::default().manifest()
    }

    fn register(&self, r: &mut dyn Registrar) -> std::result::Result<(), AppError> {
        let indexer: Arc<dyn ContractIndexer> = Arc::new(*self);
        r.provide_typed(CAP_CONTRACTS_INDEX, Arc::new(indexer))
    }
}

fn with_deltas(case: &Case, edit: fn(&mut Vec<ContractDelta>)) -> Result<RunService> {
    let kernel = KernelBuilder::new(case.lab.db.clone())
        .with_module(Arc::new(engine::Fixture::default()))
        .with_module(Arc::new(DeltaFixture(edit)))
        .build()?;
    Ok(case.service(&kernel))
}

#[tokio::test]
async fn long_signature_is_truncated_at_utf8_boundary_and_delivered() -> Result {
    let case = Case::new()?;
    let runs = with_deltas(&case, |deltas| {
        deltas[0].signature_after = Some("\u{754c}".repeat(600));
    })?;
    case.harvested(0, &case.head)?;
    runs.recover_contracts(&case.lab.db).await?;
    let signature = case.value::<String>("SELECT signature_after FROM contract_deltas")?;
    assert_eq!(signature, "\u{754c}".repeat(341));
    assert_eq!(signature.len(), 1023);
    assert_eq!(case.state(0, 1)?, "clean");
    assert!(case.enqueue(0)?);
    let job = start_consumer(&case, &runs).await?;
    assert_eq!(job.done.await?.span.state, SpanState::Done);
    assert_eq!(
        case.value::<String>(
            "SELECT delivered_span_id FROM contract_notices WHERE status='delivered'"
        )?,
        job.span_id
    );
    assert!(case.prompts.lock().map_err(|_| "lock")?[0]
        .0
        .contains(&signature));
    Ok(())
}

#[tokio::test]
async fn invalid_deltas_are_partial_without_blocking_the_next_harvest() -> Result {
    let case = Case::new()?;
    let runs = with_deltas(&case, |deltas| {
        let valid = deltas[0].clone();
        deltas.push(ContractDelta {
            path: "src/../bad.rs".into(),
            symbol: "bad_path".into(),
            ..valid.clone()
        });
        deltas.push(ContractDelta {
            symbol: "\u{754c}".repeat(171),
            ..valid.clone()
        });
        deltas.push(ContractDelta {
            symbol: "bad_hash".into(),
            change: SymbolChange::Added {
                after_sha256: "z".repeat(64),
            },
            ..valid.clone()
        });
        deltas.push(valid);
    })?;
    case.harvested(0, &case.head)?;
    case.harvested(1, &case.base)?;
    runs.recover_contracts(&case.lab.db).await?;
    assert_eq!(
        case.value::<i64>("SELECT count(*) FROM contract_deltas")?,
        1
    );
    assert_eq!(
        case.value::<String>("SELECT coverage FROM contract_deltas")?,
        "partial"
    );
    assert_eq!(
        case.value::<i64>("SELECT count(*) FROM run_events WHERE kind='contract.delta'
            AND json_extract(payload_json,'$.coverage')='partial' AND json_extract(payload_json,'$.deltas')=1")?,
        1
    );
    for i in 0..2 {
        assert_eq!(case.state(i, 1)?, "clean");
        assert!(case.enqueue(i)?);
    }
    Ok(())
}

#[tokio::test]
async fn failed_harvest_does_not_block_later_gate_or_requeue_completion() -> Result {
    let case = Case::new()?;
    let runs = case.service(&case.kernel(Some(Module::default()))?);
    let db = &case.lab.db;
    case.drift(&runs, "calculate();").await?;
    case.resolve("requeue_with_notice").await?;
    runs.recover_contracts(db).await?;
    // Recover two attempts in order: a failing producer and a completed consumer retry.
    case.lab.sql.execute_batch(
        "UPDATE orchestration_steps SET state='done' WHERE attempt=2;
         INSERT INTO card_worktrees(id,run_id,task_card_id,attempt,path,base_sha,harvest_sha,state,created_at,updated_at)
         SELECT 'retry-'||id,run_id,task_card_id,2,'retry-'||path,base_sha,harvest_sha,state,3,4
         FROM card_worktrees WHERE attempt=1 ORDER BY rowid;
         CREATE TRIGGER fail_producer BEFORE INSERT ON contract_deltas
         BEGIN SELECT RAISE(ABORT,'simulated write failure'); END;",
    )?;
    assert!(runs.recover_contracts(db).await.is_err());
    assert_eq!(case.state(0, 2)?, "");
    assert_eq!(case.state(1, 2)?, "clean");
    assert_eq!(
        case.value::<String>(
            "SELECT task_card_id FROM merge_queue_entries WHERE source='requeue' AND attempt=2"
        )?,
        case.lab.cards[1]
    );
    Ok(())
}
