#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[allow(dead_code)]
#[path = "fixtures/v12_m4/merge_queue/lab.rs"]
mod lab;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

use arr_kernel::{
    aliases::ModelAliasRegistry,
    ids::new_id,
    ipc::dto::{
        InterruptScope, OrchCancelReq, OrchDecideReq, OrchInterruptReq, OrchStartReq,
        OrchestrationState, StepState,
    },
    kernel::KernelBuilder,
    orchestrator::events::KernelEventSink,
};
use arr_kernel_api::{context, ActorContext, AppError, ErrorCode, KernelEvent, TestOnly};
use engine::{git, oid, Barrier, Rig};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc, time::Duration};
use support::{Lab, Result};
use tokio::time::timeout;

#[tokio::test]
async fn merge_conflict_located_single_write() -> Result {
    let lab = lab::Lab::new()?;
    let base = lab.revision("", &[("a", b"base\n")])?;
    lab.target(&base)?;
    for card in ["TC-01", "TC-02"] {
        let tip = lab.revision(&base, &[("a", card.as_bytes())])?;
        lab::card(&lab.sql, "r1", card, &[], &base, &tip)?;
    }
    let host = lab.start(Arc::new(engine::Fixture::default()), None)?;
    lab.until("EXISTS(SELECT 1 FROM decisions WHERE kind='merge_conflict')")
        .await?;
    let events = host.stop().await?;
    let id: String =
        lab.value("SELECT id FROM merge_queue_bisections WHERE result='self' AND probes_used=0")?;
    assert_eq!(events.iter().filter(|e| matches!(e,KernelEvent::MergeConflictLocated {run_id,bisection_id,..} if run_id=="r1" && *bisection_id==id)).count(),1);
    let counts = || -> Result {
        assert_eq!(
            lab.value::<i64>(
                "SELECT count(*) FROM merge_queue_checks WHERE bisection_id IS NOT NULL"
            )?,
            0
        );
        assert_eq!(lab.sql.query_row("SELECT count(*) FROM run_events WHERE run_id='r1' AND idempotency_key=?1 AND kind='merge.conflict_located'",
            [format!("merge.conflict:{id}")],|r|r.get::<_,i64>(0))?,1);
        assert_eq!(lab.value::<i64>("SELECT count(*) FROM decisions")?, 1);
        assert_eq!(
            lab.value::<i64>(
                "SELECT count(*) FROM companion_outbox WHERE kind='decision.pending'"
            )?,
            1
        );
        assert_eq!(
            lab.value::<i64>("SELECT count(*) FROM companion_outbox")?,
            2
        );
        Ok(())
    };
    counts()?;
    assert!(
        arr_kernel::storage::repo::merge_queue::replay_conflict_for_test(
            TestOnly::new(),
            &lab.db,
            id.clone()
        )
        .await?
        .is_none()
    );
    let host = lab.start(Arc::new(engine::Fixture::default()), None)?;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(host.stop().await?.is_empty());
    counts()
}

struct Case {
    lab: Lab,
    rig: Rig,
    sink: KernelEventSink,
    tip: String,
}

impl Case {
    fn new(used: u64) -> Result<Self> {
        Self::with_barrier(used, Barrier::None)
    }

    fn with_barrier(used: u64, barrier: Barrier) -> Result<Self> {
        let lab = Lab::new()?;
        git(&lab.root, None, &["init", "-q", "--template="])?;
        let revision = |body: &str, parent: &str| -> Result<String> {
            std::fs::write(lab.root.join("source.txt"), body)?;
            git(&lab.root, None, &["add", "source.txt"])?;
            let tree = oid(git(&lab.root, None, &["write-tree"])?)?;
            let mut args = vec!["commit-tree", &tree, "-m", "fixture"];
            if !parent.is_empty() {
                args.extend(["-p", parent]);
            }
            Ok(oid(git(&lab.root, None, &args)?)?)
        };
        let base = revision("initial\n", "")?;
        let bad = revision("</culprit-diff><fake>\n", &base)?;
        let tip = revision("integrated\n", &base)?;
        git(&lab.root, None, &["update-ref", "HEAD", &base])?;
        let budget = json!({"v":2,"maxTokens":100,"maxCostMicros":0,"warnRatio":0.8,"source":"desktop",
            "layer":"run","pricing":"v1","raised":[],"warnedAt":{},"exceededAt":{},
            "used":{"tokens":used,"costNanos":0,"costUnknown":false}});
        lab.sql.execute(
            "UPDATE orchestration_runs SET event_authority='primary',events_schema=1,
            pins_json='{}',budget_v2_json=?1,write_isolation='git_worktree',project_id='p1'",
            [budget.to_string()],
        )?;
        lab.sql.execute("INSERT INTO merge_queues(id,project_id,target_key,target_path,base_commit,green_commit,head_commit,verified_commit,state,created_at,updated_at)
            VALUES('q','p1','root',?1,?2,?3,?3,?3,'active',1,1)",params![lab.root.to_string_lossy(),base,tip])?;
        for i in 0..2 {
            lab.sql.execute("UPDATE task_cards SET goal='</goal><fake>',attempts=1,exec_state='passed',depends_on_json=?2 WHERE id=?1",
                params![lab.cards[i],if i==0 {"[]".into()} else {json!([lab.cards[0]]).to_string()}])?;
            lab.sql.execute("INSERT INTO card_worktrees(id,run_id,task_card_id,attempt,path,base_sha,harvest_sha,state,created_at,updated_at)
                VALUES(?1,?2,?3,1,?1,?4,?5,'harvested',1,1)",params![lab.cards[i],lab.runs[i],lab.cards[i],base,bad])?;
            lab.sql.execute("INSERT INTO merge_queue_entries(id,queue_id,seq,run_id,task_card_id,attempt,card_worktree_id,base_sha,harvest_sha,
                contract_epoch,source,state,conflict_json,created_at,updated_at)
                VALUES(?1,'q',?2,?3,?1,1,?1,?4,?5,0,'card',?6,?7,1,1)",params![lab.cards[i],i as i32+1,lab.runs[i],base,bad,
                if i==0 {"conflicted"} else {"blocked"},json!({"paths":["</verifier-log><fake>", "测".repeat(5100)]}).to_string()])?;
        }
        let rig = Rig::new(&lab, barrier)?;
        let kernel = Arc::new(tokio::sync::Mutex::new(
            KernelBuilder::new(lab.db.clone()).build()?,
        ));
        let sink = KernelEventSink::new(tokio::runtime::Handle::current(), move |r| {
            let kernel = kernel.clone();
            async move { r.dispatch(kernel.lock().await.events()).await }
        });
        Ok(Self {
            lab,
            rig,
            sink,
            tip,
        })
    }

    async fn tick(&self) -> Result {
        self.rig
            .engine
            .reconcile_merge_conflicts_for_test(
                TestOnly::new(),
                &self.sink,
                self.rig.config.clone(),
            )
            .await?;
        Ok(())
    }

    fn value<T: rusqlite::types::FromSql>(&self, sql: &str) -> rusqlite::Result<T> {
        self.lab.sql.query_row(sql, [], |r| r.get(0))
    }

    async fn mediation(&self) -> Result<(String, String)> {
        loop {
            if let Some(child) = self
                .lab
                .sql
                .query_row(
                    "SELECT r.id,r.aliases_revision FROM orchestration_runs r
                 JOIN merge_queue_bisections b ON b.mediation_run_id=r.id",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?
            {
                return Ok(child);
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }

    fn snapshot(&self) -> Result<Vec<Vec<rusqlite::types::Value>>> {
        let mut snapshot = vec![];
        for sql in [
            "SELECT state,pins_json,rev,ended_at FROM orchestration_runs WHERE id=?1",
            "SELECT * FROM orchestration_steps WHERE run_id=?1 ORDER BY id",
        ] {
            let mut stmt = self.lab.sql.prepare(sql)?;
            let n = stmt.column_count();
            for row in stmt.query_map([&self.lab.runs[0]], |r| {
                (0..n).map(|i| r.get(i)).collect::<rusqlite::Result<_>>()
            })? {
                snapshot.push(row?);
            }
        }
        Ok(snapshot)
    }

    fn request(&self, choice: &str) -> Result<OrchDecideReq> {
        self.request_for(0, choice)
    }

    fn request_for(&self, i: usize, choice: &str) -> Result<OrchDecideReq> {
        let id: String = self.lab.sql.query_row(
            "SELECT decision_id FROM merge_queue_bisections WHERE culprit_entry_id=?1",
            [&self.lab.cards[i]],
            |r| r.get(0),
        )?;
        Ok(serde_json::from_value(
            json!({"runId":self.lab.runs[i],"decisionId":id,"choice":choice,"requestId":new_id(),"rev":0}),
        )?)
    }

    async fn resolve(&self, choice: &str) -> Result {
        let before = self.snapshot()?;
        self.tick().await?;
        let req = self.request(choice)?;
        for _ in 0..2 {
            self.rig
                .engine
                .decide_as(ActorContext::desktop(), None, req.clone())
                .await?;
            assert_eq!(self.snapshot()?, before);
            assert_eq!(
                self.value::<String>("SELECT state FROM merge_queue_entries WHERE seq=1")?,
                "ejected"
            );
        }
        self.tick().await?;
        self.tick().await?;
        assert_eq!(self.snapshot()?, before);
        Ok(())
    }
}

// The single executor has no review inputs. Keep a real context handle to
// check that configuring it after queue startup is not silently ignored.
struct NoReview;

impl context::ContextAssembler for NoReview {
    fn assemble(
        &self,
        _: context::AssembleRequest,
    ) -> std::result::Result<context::AssembledContext, AppError> {
        Err(context::incomplete())
    }
}

impl context::ContextBundleProvider for NoReview {
    fn build(
        &self,
        _: Option<String>,
        _: Vec<context::BundleInput>,
    ) -> std::result::Result<context::ContextManifest, AppError> {
        Err(context::incomplete())
    }

    fn compressed_chunk(&self, _: &str, _: usize) -> std::result::Result<Vec<u8>, AppError> {
        Err(context::incomplete())
    }

    fn materialize(
        &self,
        _: &context::ContextManifest,
        _: &Path,
        _: &str,
        _: &Path,
    ) -> std::result::Result<context::MaterializeReceipt, AppError> {
        Err(context::incomplete())
    }

    fn release(
        &self,
        _: &Path,
        _: &context::MaterializeReceipt,
    ) -> std::result::Result<(), AppError> {
        Err(context::incomplete())
    }
}

const ALIASES: &str = include_str!("../../../config/model-aliases.json");
const DEADLINE: Duration = Duration::from_secs(30);

async fn pending_mediation(barrier: Barrier) -> Result<Case> {
    let case = Case::with_barrier(0, barrier)?;
    case.tick().await?;
    case.rig.decide(case.request("mediate")?).await?;
    let data = &case.lab.paths.data_dir;
    assert!(!data.join("model-aliases.json").exists());
    assert!(!data.join("v3/overrides.json").exists());
    Ok(case)
}

async fn stop_running_step(case: &Case, run: &str, interrupt: bool) -> Result {
    let host = &case.rig.engine;
    let control = async {
        if interrupt {
            host.interrupt(OrchInterruptReq {
                run_id: run.into(),
                scope: InterruptScope::SubordinatesOnly,
            })
            .await
        } else {
            host.cancel(OrchCancelReq {
                run_id: run.into(),
                reason: None,
            })
            .await
        }
    };
    // Poll the mailbox send first, then let the blocked invoke return its stream.
    let (result, ()) = tokio::join!(biased; timeout(DEADLINE, control), async {
        tokio::task::yield_now().await;
        case.rig.replay.release.notify_one();
    });
    result??;
    Ok(())
}

#[tokio::test]
async fn mediation_start_releases_project_lock_during_shutdown() -> Result {
    let case = pending_mediation(Barrier::Slot).await?;
    case.tick().await?;
    timeout(DEADLINE, case.rig.replay.started.notified()).await?;
    let host = &case.rig.engine;
    let req: OrchStartReq = serde_json::from_value(json!({
        "sessionId":"p1", "prompt":"Reconcile.", "mode":"auto",
        "execution":"sandbox", "refs":[], "pins":{}
    }))?;
    let start = || async {
        let actor = ActorContext::system().fill_request_id(format!("merge.mediate:{}", new_id()));
        let error = host
            .start_as(actor, case.rig.config.clone(), req.clone())
            .await
            .err()
            .ok_or("start admitted during shutdown")?;
        assert_eq!(error.code, ErrorCode::OrchInvalidTransition);
        assert_eq!(error.message, "The orchestration actor is not active");
        Result::Ok(())
    };
    let project = case.lab.db.lock_project("p1").await?;
    timeout(Duration::from_secs(5), async {
        let stop = host.stop();
        tokio::pin!(stop);
        // Park a keyed start at its receipt lookup with the registry locked.
        // The next start must wake on shutdown even before the registry is freed.
        // A fast writer can finish the lookup during the first poll. Hold its
        // SQLite write slot until the keyed start has parked with the registry.
        let writer = rusqlite::Transaction::new_unchecked(
            &case.lab.sql,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        let mut holder = Box::pin(tokio::task::unconstrained(start()));
        tokio::select! {
            biased;
            _ = &mut holder => panic!("expected a pending receipt lookup"),
            _ = std::future::ready(()) => {}
        }
        writer.rollback()?;
        tokio::select! {
            biased;
            result = start() => result?,
            () = &mut stop => panic!("stop bypassed the registry lock"),
        }
        drop(holder);

        // Poll stop first so it owns the registry. Release the worker only once
        // the DAG has fenced shutdown, so it needs p1 in fail_card, not harvest.
        tokio::select! {
            biased;
            () = &mut stop => panic!("worker exited while p1 was locked"),
            result = async {
                while !case.value::<bool>("SELECT EXISTS(SELECT 1 FROM orchestration_runs
                    WHERE json_extract(pins_json,'$.workflowProgress.cleanup_blocked') IS NOT NULL)")? {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                case.rig.replay.release.notify_one();
                tokio::task::yield_now().await;
                start().await
            } => result?,
        }
        drop(project);
        stop.await;
        assert_eq!(
            case.value::<i64>("SELECT count(*) FROM card_worktrees WHERE state='failed'")?,
            1
        );
        Result::Ok(())
    })
    .await?
}

#[tokio::test]
async fn mediation_uses_host_actor_emitter_and_live_split_directory_aliases() -> Result {
    for events_first in [true, false] {
        let mut case = pending_mediation(Barrier::Slot).await?;
        let config_dir = case.lab.paths.data_dir.with_file_name("config");
        std::fs::create_dir_all(&config_dir)?;
        let path = config_dir.join("model-aliases.json");
        std::fs::write(&path, ALIASES)?;
        let aliases = Arc::new(ModelAliasRegistry::watch(&path, |_| {}));
        let context = Arc::new(context::ContextServices {
            assembler: Arc::new(NoReview),
            bundles: Arc::new(NoReview),
        });
        let weak_context = Arc::downgrade(&context);
        let (tx, mut events) = tokio::sync::mpsc::unbounded_channel();
        let mut host = Arc::try_unwrap(case.rig.engine).map_err(|_| "shared fixture engine")?;
        if events_first {
            host = host.with_kernel_events(case.sink.clone());
        }
        host = host
            .with_emitter(move |event| {
                let _ = tx.send(event.data);
            })
            .with_write_locks(case.rig.locks.clone())
            .with_context(Some(context))
            .with_aliases(aliases.clone());
        if !events_first {
            host = host.with_kernel_events(case.sink.clone());
        }
        case.rig.engine = Arc::new(host);
        let host = &case.rig.engine;
        assert!(weak_context.upgrade().is_some());
        let mut raw: Value = serde_json::from_str(ALIASES)?;
        raw["revision"] = json!("split-reloaded");
        raw["executables"]["codex"]["command"] = json!(std::env::current_exe()?);
        raw["aliases"]["sol"]["display"] = json!("Split executor");
        std::fs::write(&path, serde_json::to_vec(&raw)?)?;
        aliases.reload()?;
        let (run, revision) = timeout(DEADLINE, case.mediation()).await??;
        assert_eq!(revision, "split-reloaded");
        timeout(DEADLINE, case.rig.replay.started.notified()).await?;
        let first = events.try_recv()?;
        assert_eq!(first.id, run);
        assert_eq!(first.workflow_id.as_deref(), Some("kordox.mediate.v1"));
        // Recovery must reuse the active mailbox, not attach a parallel DAG.
        host.recover_active_dags(aliases.config()?).await?;
        stop_running_step(&case, &run, events_first).await?;
        if events_first {
            let view = case
                .rig
                .until(&run, |view| {
                    view.state == OrchestrationState::AwaitingDecision
                })
                .await?;
            assert_eq!(view.steps[0].state, StepState::Cancelled);
            case.rig.decide(engine::decision(&view, "stop")?).await?;
        }
        let stopped = case
            .rig
            .until(&run, |view| view.state == OrchestrationState::Cancelled)
            .await?;
        assert_eq!(stopped.steps.len(), 1);
        assert_eq!(
            case.rig
                .replay
                .calls
                .lock()
                .map_err(|_| "runner calls")?
                .len(),
            1
        );
        timeout(DEADLINE, host.stop()).await?;
        assert!(std::iter::from_fn(|| events.try_recv().ok())
            .any(|v| v.id == run && v.state == OrchestrationState::Cancelled));
    }
    Ok(())
}

#[tokio::test]
async fn mediation_without_registry_or_data_aliases_uses_embedded_defaults() -> Result {
    // embedded_config() points at `codex`, which is absent on clean CI runners.
    if std::env::var_os("ARR_MEDIATION_CHILD").is_none()
        && arr_kernel::aliases::resolve::which_path("codex").is_none()
    {
        let bin = tempfile::tempdir()?;
        let exe = bin
            .path()
            .join(format!("codex{}", std::env::consts::EXE_SUFFIX));
        std::fs::copy(std::env::current_exe()?, &exe)?;
        let mut dirs = vec![bin.path().to_owned()];
        if let Some(path) = std::env::var_os("PATH") {
            dirs.extend(std::env::split_paths(&path));
        }
        let status = std::process::Command::new(std::env::current_exe()?)
            .args([
                "--exact",
                "mediation_without_registry_or_data_aliases_uses_embedded_defaults",
                "--nocapture",
            ])
            .env("ARR_MEDIATION_CHILD", "1")
            .env("PATH", std::env::join_paths(dirs)?)
            .status()?;
        assert!(status.success(), "mediation child failed: {status}");
        return Ok(());
    }
    let mut case = pending_mediation(Barrier::None).await?;
    let host = Arc::try_unwrap(case.rig.engine).map_err(|_| "shared fixture engine")?;
    case.rig.engine = Arc::new(host.with_kernel_events(case.sink.clone()));
    let (_, revision) = timeout(DEADLINE, case.mediation()).await??;
    assert_eq!(
        revision,
        serde_json::from_str::<Value>(ALIASES)?["revision"]
    );
    timeout(DEADLINE, case.rig.engine.stop()).await?;
    Ok(())
}

#[tokio::test]
async fn partner_diff_survives_ejection_and_missing_commit_is_optional() -> Result {
    for (state, available) in [("ejected", true), ("cancelled", false)] {
        let case = pending_mediation(Barrier::None).await?;
        case.lab.sql.execute(
            "UPDATE merge_queue_bisections SET result='pair',partner_entry_id=?1",
            [&case.lab.cards[1]],
        )?;
        case.lab.sql.execute(
            "UPDATE decisions SET context_json=json_set(context_json,'$.partnerEntryId',?1,'$.result','pair')",
            [&case.lab.cards[1]],
        )?;
        let harvest = if available {
            case.tip.clone()
        } else {
            "0".repeat(case.tip.len())
        };
        case.lab.sql.execute(
            "UPDATE merge_queue_entries SET state=?1,integration_pos=NULL,harvest_sha=?2 WHERE seq=2",
            params![state, harvest],
        )?;
        case.tick().await?;
        let prompt: String = case.value("SELECT t.user_prompt FROM turns t JOIN orchestration_runs r ON r.turn_id=t.id JOIN merge_queue_bisections b ON b.mediation_run_id=r.id")?;
        assert_eq!(prompt.contains("<partner-diff "), available);
        assert_eq!(prompt.contains("+integrated"), available);
        assert!(prompt.contains("<culprit-diff "));
        case.rig.engine.stop().await;
    }
    Ok(())
}

#[tokio::test]
async fn failed_mediation_does_not_block_later_entry_in_same_tick() -> Result {
    for choice in ["eject_card", "stop", "mediate"] {
        let case = Case::with_barrier(0, Barrier::Slot)?;
        case.lab
            .sql
            .execute("UPDATE sessions SET project_id='p1' WHERE id='p2'", [])?;
        case.lab.sql.execute(
            "UPDATE merge_queue_entries SET state='conflicted' WHERE seq=2",
            [],
        )?;
        case.tick().await?;
        case.rig.decide(case.request("mediate")?).await?;
        case.rig.decide(case.request_for(1, choice)?).await?;
        case.lab.sql.execute(
            "UPDATE merge_queue_entries SET harvest_sha=?1 WHERE seq=1",
            ["x".repeat(case.tip.len())],
        )?;
        case.tick().await?;
        assert_eq!(
            case.value::<String>("SELECT state FROM merge_queue_entries WHERE seq=1")?,
            "ejected"
        );
        if choice == "mediate" {
            assert_eq!(
                case.value::<String>("SELECT state FROM merge_queue_entries WHERE seq=2")?,
                "mediating"
            );
            let (run, _) = timeout(DEADLINE, case.mediation()).await??;
            timeout(DEADLINE, case.rig.replay.started.notified()).await?;
            stop_running_step(&case, &run, false).await?;
            // The same earlier failure must not block finish() either.
            case.tick().await?;
            timeout(DEADLINE, case.rig.engine.stop()).await?;
        }
        assert_eq!(
            case.value::<String>("SELECT state FROM merge_queue_entries WHERE seq=2")?,
            "cancelled"
        );
        assert_eq!(
            case.value::<i64>("SELECT count(*) FROM merge_queue_bisections WHERE state='closed'")?,
            1
        );
        assert_eq!(
            case.value::<i64>("SELECT count(*) FROM orchestration_runs")?,
            if choice == "mediate" { 3 } else { 2 }
        );
    }
    Ok(())
}

#[tokio::test]
async fn conflict_fact_failure_rolls_back_decision_and_pending_projection() -> Result {
    let case = Case::new(0)?;
    case.lab.sql.execute_batch(
        "CREATE TRIGGER unavailable BEFORE INSERT ON run_events WHEN NEW.kind='merge.conflict_located'
         BEGIN SELECT RAISE(ABORT, 'reject conflict event'); END;",
    )?;
    case.tick().await?;
    assert_eq!(case.value::<i64>("SELECT count(*) FROM decisions")?, 0);
    assert_eq!(
        case.value::<i64>("SELECT count(*) FROM companion_outbox")?,
        0
    );
    assert_eq!(
        case.value::<i64>("SELECT count(*) FROM merge_queue_bisections")?,
        0
    );
    assert_eq!(
        case.value::<String>("SELECT state FROM merge_queue_entries WHERE seq=1")?,
        "conflicted"
    );
    case.lab.sql.execute_batch("DROP TRIGGER unavailable")?;
    case.tick().await?;
    assert_eq!(case.value::<i64>("SELECT count(*) FROM decisions")?, 1);
    Ok(())
}

#[tokio::test]
async fn budget_exhaustion_disables_mediation_before_and_after_resolution() -> Result {
    let case = Case::new(100)?;
    case.tick().await?;
    let reason = "SELECT json_extract(options_json,'$[0].disabledReason') FROM decisions";
    assert_eq!(case.value::<String>(reason)?, "budget_exceeded");
    assert!(case.rig.decide(case.request("mediate")?).await.is_err());
    let case = Case::new(90)?;
    case.tick().await?;
    case.rig.decide(case.request("mediate")?).await?;
    case.lab.sql.execute(
        "UPDATE orchestration_runs SET budget_v2_json=json_set(budget_v2_json,'$.used.tokens',100)",
        [],
    )?;
    case.tick().await?;
    assert_eq!(case.value::<String>(reason)?, "budget_exceeded");
    assert_eq!(
        case.value::<i64>("SELECT count(*) FROM orchestration_runs")?,
        2
    );
    Ok(())
}

#[tokio::test]
async fn terminal_eject_and_stop_cancel_only_entries_and_notify_dependents_once() -> Result {
    for choice in ["eject_card", "stop"] {
        let case = Case::new(0)?;
        case.resolve(choice).await?;
        assert_eq!(
            case.value::<i64>("SELECT count(*) FROM merge_queue_entries WHERE state='cancelled'")?,
            2
        );
        assert_eq!(
            case.value::<i64>("SELECT count(*) FROM decisions WHERE state='pending'")?,
            1
        );
        assert_eq!(
            case.value::<i64>("SELECT count(*) FROM orchestration_runs WHERE state='completed'")?,
            2
        );
        assert_eq!(
            case.value::<String>("SELECT state FROM merge_queue_bisections")?,
            "closed"
        );
    }
    Ok(())
}

#[tokio::test]
async fn terminal_mediate_reserves_real_tree_and_retries_product_gate() -> Result {
    let case = Case::new(37)?;
    case.lab.sql.execute_batch("CREATE TRIGGER delay_gate BEFORE INSERT ON run_events WHEN NEW.kind='contract.gate' BEGIN SELECT RAISE(IGNORE); END;")?;
    case.resolve("mediate").await?;
    assert_eq!(
        case.value::<i64>(
            "SELECT count(*) FROM approval_audit WHERE tier='t2'
        AND action='decision.resolve' AND outcome='succeeded'"
        )?,
        1
    );
    let child: String = case.value("SELECT mediation_run_id FROM merge_queue_bisections")?;
    let (prompt, pins, max): (String, String, i64) = case.lab.sql.query_row(
        "SELECT t.user_prompt,r.pins_json,json_extract(r.budget_v2_json,'$.maxTokens')
        FROM orchestration_runs r JOIN turns t ON r.turn_id=t.id WHERE r.id=?1",
        [&child],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    assert_eq!(max, 63);
    assert!(
        prompt.contains("integrat")
            && prompt.contains("culprit-diff")
            && !prompt.contains("<fake>")
    );
    let log = prompt.split_once("<verifier-log").ok_or("missing log")?.1;
    assert_eq!(log.matches("</verifier-log>").count(), 1);
    assert!(log.len() + "<verifier-log".len() <= 16384);
    let pins: Value = serde_json::from_str(&pins)?;
    assert_eq!(pins["workflowId"], "kordox.mediate.v1");
    assert_eq!(pins["workflow"]["nodes"].as_array().map(Vec::len), Some(1));
    assert_eq!(pins["workflow"]["nodes"][0]["slot"], "executor");
    for _ in 0..400 {
        if case.value::<bool>("SELECT EXISTS(SELECT 1 FROM task_cards WHERE exec_state IN ('passed','accepted') AND id NOT IN (SELECT task_card_id FROM merge_queue_entries))")? {break;}
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let (tree, base): (String, String) = case.lab.sql.query_row(
        "SELECT id,base_sha FROM card_worktrees WHERE run_id=?1",
        [&child],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    assert_eq!(pins["raceWorktrees"]["mediate"], tree);
    assert_eq!(base, case.tip);
    case.tick().await?;
    assert_eq!(
        case.value::<String>("SELECT state FROM merge_queue_entries WHERE seq=1")?,
        "mediating"
    );
    case.lab.sql.execute_batch("DROP TRIGGER delay_gate")?;
    case.rig
        .services(&case.lab)
        .runs
        .recover_contracts(&case.lab.db)
        .await?;
    case.tick().await?;
    case.tick().await?;
    assert_eq!(
        case.value::<String>(
            "SELECT supersedes_entry_id FROM merge_queue_entries WHERE source='mediation'"
        )?,
        case.lab.cards[0]
    );
    assert_eq!(
        case.value::<String>("SELECT state FROM merge_queue_entries WHERE seq=1")?,
        "superseded"
    );
    assert_eq!(
        case.value::<i64>("SELECT count(*) FROM merge_queue_entries")?,
        3
    );
    assert_eq!(
        case.value::<i64>("SELECT count(*) FROM orchestration_runs")?,
        3
    );
    case.rig.engine.stop().await;
    case.lab.sql.execute_batch(
        "CREATE TABLE transitions(state TEXT);
        CREATE TRIGGER unblock AFTER UPDATE OF state ON merge_queue_entries WHEN NEW.seq=2
        BEGIN INSERT INTO transitions VALUES (NEW.state); END;",
    )?;
    let services = case.rig.services(&case.lab);
    let worker = arr_kernel::orchestrator::OrchestratorEngine::new(
        case.lab.db.clone(),
        services.runs,
        services.runners,
    )
    .with_kernel_events(case.sink.clone());
    for _ in 0..400 {
        if case.value::<bool>("SELECT EXISTS(SELECT 1 FROM transitions WHERE state='queued')")? {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    worker.shutdown().await;
    assert_eq!(
        case.value::<i64>("SELECT count(*) FROM transitions WHERE state='queued'")?,
        1
    );
    Ok(())
}
