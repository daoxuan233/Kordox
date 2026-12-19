use std::time::Duration;

use arr_kernel_api::{AppError, KernelEvent, TopicPattern};
use rusqlite::{params, Transaction};
use tokio::{sync::watch, time::sleep};

use super::{
    batch,
    checkout::Git,
    enqueue_gate,
    integrate::{self, IntegrationOutcome},
    invalid,
    model::*,
    on_segment_failed,
};
use crate::{
    clock::now_utc_ms,
    orchestrator::kernel_events::KernelEventSink,
    runs::RunService,
    storage::{
        repo::merge_queue::{self as repo, Sql},
        Storage,
    },
    verification::queue as verification,
};

pub(crate) fn enqueue(
    tx: &Transaction<'_>,
    request: EnqueueRequest,
) -> Result<EnqueueOutcome, AppError> {
    enqueue_with(tx, request, enqueue_gate)
}

fn enqueue_with(
    tx: &Transaction<'_>,
    request: EnqueueRequest,
    gate: impl FnOnce(&Transaction<'_>, &str, &str, u32) -> EnqueueGate,
) -> Result<EnqueueOutcome, AppError> {
    match gate(tx, &request.run_id, &request.task_card_id, request.attempt) {
        EnqueueGate::Closed(_) => Ok(EnqueueOutcome::Deferred),
        EnqueueGate::Open(_) => repo::insert(tx, request),
    }
}

pub(crate) fn start(
    db: Storage,
    runs: RunService,
    sink: KernelEventSink,
    shutdown: watch::Receiver<bool>,
    engine: crate::orchestrator::EngineHandle,
) {
    super::bisect::start(db, runs, sink, shutdown, engine);
}

pub(super) fn start_window(
    db: Storage,
    runs: RunService,
    sink: KernelEventSink,
    mut shutdown: watch::Receiver<bool>,
) {
    let runtime = sink.runtime.clone();
    runtime.spawn(async move {
        // Tauri installs the kernel in managed state just after constructing the engine.
        let mut events = loop {
            tokio::select! {
                _ = shutdown.changed() => return,
                stream = sink.subscribe(TopicPattern::new("*")) => {
                    if let Ok(stream) = stream { break stream; }
                }
            }
            tokio::select! {
                _ = shutdown.changed() => return,
                _ = sleep(Duration::from_millis(100)) => {}
            }
        };
        while !*shutdown.borrow() {
            // Drain the bounded bus while processing a backlog. A burst costs one extra scan.
            let mut wake = false;
            let tick = reconcile(&db, &runs, &sink, shutdown.clone());
            tokio::pin!(tick);
            loop {
                tokio::select! {
                    result = &mut tick => {
                        if let Err(error) = result {
                            tracing::warn!(code = ?error.code, "Merge reconciliation failed");
                        }
                        break;
                    }
                    event = events.recv() => {
                        let Some(event) = event else { return; };
                        wake |= !matches!(event.payload,
                            KernelEvent::MergeEntryVerified { .. } |
                            KernelEvent::MergeBatchReady { .. } |
                            KernelEvent::MergeEntryQueued { .. }
                        );
                    }
                }
            }
            if !wake {
                tokio::select! {
                    _ = shutdown.changed() => return,
                    _ = sink.queue_wake.notified() => {},
                    _ = sleep(Duration::from_secs(60)) => {},
                    event = events.recv() => if event.is_none() { return; },
                }
            }
        }
    });
}

async fn publish(sink: &KernelEventSink, event: KernelEvent) {
    // Publication may already have reached subscribers on error. Never replay a commit here.
    if let Err(error) = sink.publish(event).await {
        tracing::warn!(code=?error.code,"Merge notification failed");
    }
}

async fn reconcile(
    db: &Storage,
    runs: &RunService,
    sink: &KernelEventSink,
    stop: watch::Receiver<bool>,
) -> Result<(), AppError> {
    let inserted = repo::write(db, |tx| {
        let mut events = vec![];
        for request in repo::candidates(tx)? {
            if let EnqueueOutcome::Inserted(event) = enqueue(tx, request)? {
                events.push(event);
            }
        }
        Ok(events)
    })
    .await?;
    for event in inserted {
        publish(sink, event).await;
    }
    for id in repo::active(db).await? {
        if *stop.borrow() {
            break;
        }
        if let Err(error) = advance(db, runs, sink, &stop, id.clone()).await {
            tracing::warn!(queue_id=%id,code=?error.code,message=%error.message,"Merge queue stopped for this tick");
        }
    }
    Ok(())
}

#[derive(PartialEq, Eq)]
enum Readiness {
    Ready,
    Waiting,
    Blocked,
    Cancelled,
}

fn readiness(q: &Queue, entry: &Entry) -> Readiness {
    use EntryState::*;
    let mut result = Readiness::Ready;
    for dependency in &entry.deps {
        let Some(mut dep) =
            q.entries.iter().rev().find(|e| {
                e.card == *dependency || (e.run_id == entry.run_id && e.key == *dependency)
            })
        else {
            if result == Readiness::Ready {
                result = Readiness::Waiting;
            }
            continue;
        };
        // A mediation card has a different task ID, possibly in another run.
        while dep.state == Superseded {
            let Some(next) = q
                .entries
                .iter()
                .find(|e| e.seq > dep.seq && e.supersedes.as_ref() == Some(&dep.id))
            else {
                break;
            };
            dep = next;
        }
        match dep.state {
            Cancelled => return Readiness::Cancelled,
            Conflicted | Ejected | Mediating | Superseded | Blocked => result = Readiness::Blocked,
            Applied => {}
            _ if dep.pos.is_some() => {}
            _ if result == Readiness::Ready => result = Readiness::Waiting,
            _ => {}
        }
    }
    result
}

async fn next_candidate(db: &Storage, q: &mut Queue) -> Result<Option<Entry>, AppError> {
    use EntryState::*;
    loop {
        let mut changes = Vec::new();
        let mut ready = Vec::new();
        for entry in &q.entries {
            if !matches!(entry.state, Queued | Blocked | Stale) {
                continue;
            }
            match readiness(q, entry) {
                Readiness::Cancelled => changes.push((entry.id.clone(), "cancelled")),
                Readiness::Blocked if entry.state != Blocked => {
                    changes.push((entry.id.clone(), "blocked"))
                }
                Readiness::Ready if entry.state == Blocked => {
                    changes.push((entry.id.clone(), "queued"))
                }
                Readiness::Ready => ready.push(entry),
                _ => {}
            }
        }
        if changes.is_empty() {
            if q.window.entries.len() >= WINDOW_LIMIT {
                return Ok(None);
            }
            return Ok(ready
                .into_iter()
                .min_by_key(|e| {
                    if e.state == Stale {
                        (0, e.updated)
                    } else {
                        (1, e.seq)
                    }
                })
                .cloned());
        }
        repo::change(db, q, move |tx, _| {
            for (id, state) in changes {
                tx.execute(
                    "UPDATE merge_queue_entries SET state=?2,updated_at=?3 WHERE id=?1",
                    params![id, state, now_utc_ms()],
                )
                .db()?;
            }
            Ok(())
        })
        .await?;
    }
}

async fn invalidate(db: &Storage, q: &mut Queue) -> Result<(), AppError> {
    repo::change(db, q, |tx, q| {
        batch::supersede(tx, q)?;
        // Stale entries cannot keep integration_pos (0014). Stamp this transition
        // in chain order with distinct milliseconds so a restart replays in order.
        let chain = q.chain();
        let now = now_utc_ms();
        for (i, entry) in chain.iter().enumerate() {
            let order = now - (chain.len() - 1 - i) as i64;
            tx.execute(
                "UPDATE merge_queue_entries SET state='stale',integration_pos=NULL,
                    integration_commit=NULL,updated_at=?2 WHERE id=?1",
                params![entry.id, order],
            )
            .db()?;
        }
        tx.execute(
            "UPDATE merge_queues SET verified_commit=green_commit,head_commit=green_commit,
                updated_at=?2 WHERE id=?1",
            params![q.id, now],
        )
        .db()?;
        Ok(())
    })
    .await
}

async fn integrate_entry(
    db: &Storage,
    q: &mut Queue,
    git: &Git,
    method: integrate::Method,
    entry: Entry,
) -> Result<(), AppError> {
    if entry.pos.is_none() {
        let id = entry.id.clone();
        repo::change(db, q, move |tx, q| {
            tx.execute(
                "UPDATE merge_queue_entries SET state='integrating',integration_pos=?2,
                    contract_epoch=?3,updated_at=?4 WHERE id=?1",
                params![id, q.window.entries.len() as u32 + 1, q.epoch, now_utc_ms()],
            )
            .db()?;
            Ok(())
        })
        .await?;
    }
    let result = integrate::integrate(git, method, &entry.base, q.tip()?, &entry.harvest).await;
    // Commit the release of a provisional slot even on failure. Propagating the
    // integration error inside change() would roll the release back.
    let error = repo::change(db, q, move |tx, q| {
        let now = now_utc_ms();
        let (conflict, error) = match result {
            Ok(IntegrationOutcome::Integrated(commit)) => {
                tx.execute(
                    "UPDATE merge_queue_entries SET state='verifying',integration_commit=?2,
                        updated_at=?3 WHERE id=?1",
                    params![entry.id, commit, now],
                ).db()?;
                tx.execute(
                    "UPDATE merge_queues SET head_commit=?2,updated_at=?3 WHERE id=?1",
                    params![q.id, commit, now],
                ).db()?;
                return Ok(None);
            }
            Ok(IntegrationOutcome::Conflicted(paths)) => (Some(paths), None),
            Ok(IntegrationOutcome::Unsupported) => (None, Some(invalid(
                "Unsupported patch merge; use Git with explicit merge-tree --merge-base support",
            ))),
            Err(error) => (None, Some(error)),
        };
        // 0014 reserves pause_reason for a red baseline or explicit user pause.
        let state = if conflict.is_some() {
            "conflicted"
        } else {
            "queued"
        };
        tx.execute(
            "UPDATE merge_queue_entries SET state=?2,integration_pos=NULL,conflict_json=?3,
                updated_at=?4 WHERE id=?1",
            params![entry.id, state, conflict, now],
        )
        .db()?;
        Ok(error)
    })
    .await?;
    if let Some(error) = error {
        return Err(error);
    }
    git.sync_refs(q).await
}

async fn advance(
    db: &Storage,
    runs: &RunService,
    sink: &KernelEventSink,
    stop: &watch::Receiver<bool>,
    id: QueueId,
) -> Result<(), AppError> {
    let mut q = repo::snapshot(db, id).await?;
    let git = Git::open(&runs.sandbox.exec, &runs.data_dir, &q).await?;
    let target = git.target_head().await?;
    let baseline = q.base != target || q.window.anchor_green.is_none();
    if (baseline || q.chain().iter().any(|e| e.epoch < q.epoch)) && !q.window.entries.is_empty() {
        invalidate(db, &mut q).await?;
    }
    git.sync_refs(&q).await?;
    if baseline {
        let checks =
            verification::verify(db, runs, &git, &q.project, &target, &target, stop.clone())
                .await?;
        if git.target_head().await? != target || *stop.borrow() {
            return Ok(());
        }
        // Baselines have no entry or bisection, so are not entry checks under 0014.
        if !verification::passed(&checks) {
            return repo::pause_baseline(db, q).await;
        }
        repo::change(db, &mut q, move |tx, q| {
            tx.execute(
                "UPDATE merge_queues SET base_commit=?2,green_commit=?2,head_commit=?2,
                    verified_commit=?2,updated_at=?3 WHERE id=?1",
                params![q.id, target, now_utc_ms()],
            )
            .db()?;
            Ok(())
        })
        .await?;
        git.sync_refs(&q).await?;
    }
    if q.chain()
        .iter()
        .any(|e| matches!(e.state, EntryState::FailedVerify | EntryState::Bisecting))
    {
        return Ok(());
    }
    let mut method = None;
    loop {
        if *stop.borrow() {
            return Ok(());
        }
        let interrupted = q
            .chain()
            .last()
            .filter(|e| e.state == EntryState::Integrating)
            .map(|e| (*e).clone());
        let entry = if let Some(e) = interrupted {
            e
        } else if let Some(e) = next_candidate(db, &mut q).await? {
            e
        } else {
            break;
        };
        let selected = match method {
            Some(m) => m,
            None => {
                git.fresh().await?;
                let m = integrate::probe(&git, q.anchor()?).await?;
                method = Some(m);
                m
            }
        };
        if let Err(error) = integrate_entry(db, &mut q, &git, selected, entry).await {
            // Do not strand the already integrated part of this segment behind
            // a persistently unsupported next candidate.
            if q.chain().iter().any(|e| e.state == EntryState::Integrating) {
                return Err(error);
            }
            tracing::warn!(queue_id = %q.id, message = %error.message, "Stopped filling merge window");
            break;
        }
    }
    let segment = q.window.entries[q.window.verified_prefix_len..].to_vec();
    if !segment.is_empty() {
        let checks =
            verification::verify(db, runs, &git, &q.project, &q.base, q.tip()?, stop.clone())
                .await?;
        if git.target_head().await? != q.base || *stop.borrow() {
            return Ok(());
        }
        let passed = verification::passed(&checks);
        let events =
            repo::change(db, &mut q, move |tx, q| repo::record_segment(tx, q, checks)).await?;
        for event in events {
            publish(sink, event).await;
        }
        git.sync_refs(&q).await?;
        if !passed {
            on_segment_failed(&q.id, &segment);
        }
    }
    if q.window.verified_prefix_len > 0 && q.ready != q.verified {
        git.fresh().await?;
        if let Some(event) = batch::form(db, &git, &mut q).await? {
            publish(sink, event).await;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    mod fixture {
        use crate as arr_kernel;
        include!("../../../tests/fixtures/v12_m4/merge_queue/database.rs");
    }

    #[tokio::test]
    async fn replaying_each_merge_fact_does_not_republish_or_reproject() -> fixture::TestResult {
        use crate::orchestrator::events::{Kind, Writer};
        let dir = tempfile::tempdir()?;
        let (_, _db, mut sql) = fixture::database(dir.path(), dir.path())?;
        let tx = sql.transaction()?;
        let commit = "b".repeat(40);
        let facts = [
            (
                Kind::MergeQueued,
                "merge.queued:e".to_owned(),
                json!({"queueId":"q","entryId":"e","seq":1,"taskCardId":"c","attempt":1,"source":"card"}),
                0,
            ),
            (
                Kind::MergeVerified,
                format!("merge.verified:e:{commit}"),
                json!({"queueId":"q","entryId":"e","integrationCommit":commit,"passed":true,"checks":{"passed":1,"total":1}}),
                0,
            ),
            (
                Kind::MergeBatchReady,
                "merge.batch_ready:b".to_owned(),
                json!({"queueId":"q","batchId":"b","batchDigest":"0".repeat(64),"entries":1,"runIds":["r1"]}),
                1,
            ),
        ];
        for (kind, key, payload, rows) in facts {
            assert!(repo::fact(&tx, "r1", kind, &key, payload.clone())?);
            let before = tx.total_changes();
            assert!(!repo::fact(&tx, "r1", kind, &key, payload.clone())?);
            Writer::new(&tx, "r1", now_utc_ms())?
                .ok_or("writer")?
                .append(kind, payload, Some(&key))?;
            assert_eq!(tx.total_changes(), before);
            assert_eq!(
                tx.query_row(
                    "SELECT count(*) FROM run_events WHERE run_id='r1' AND idempotency_key=?1",
                    [key],
                    |r| r.get::<_, i64>(0)
                )?,
                1
            );
            assert_eq!(
                tx.query_row("SELECT count(*) FROM companion_outbox", [], |r| r
                    .get::<_, i64>(0))?,
                rows
            );
        }
        tx.commit()?;
        Ok(())
    }

    #[tokio::test]
    async fn all_sources_gate_once_in_transaction_and_defer_without_writes() -> fixture::TestResult
    {
        let dir = tempfile::tempdir()?;
        let (_, _db, mut sql) = fixture::database(dir.path(), dir.path())?;
        let sha = "a".repeat(40);
        let mut supersedes = None;
        for (i, source) in [
            EntrySource::Card,
            EntrySource::RaceWinner,
            EntrySource::Mediation,
            EntrySource::Requeue,
        ]
        .into_iter()
        .enumerate()
        {
            let card = format!("TC-{i:02}");
            fixture::card(&sql, "r1", &card, &[], &sha, &sha)?;
            let tx = sql.transaction()?;
            let req = EnqueueRequest {
                queue_target: QueueTarget {
                    project_id: "p".into(),
                    worktree_id: None,
                    path: "root".into(),
                },
                run_id: "r1".into(),
                task_card_id: card.clone(),
                attempt: 1,
                card_worktree_id: format!("w{card}"),
                base_sha: sha.clone(),
                harvest_sha: sha.clone(),
                source,
                supersedes_entry_id: supersedes.take(),
            };
            let mut calls = 0;
            let before = tx.total_changes();
            let result = enqueue_with(&tx, req.clone(), |inside, run, id, attempt| {
                calls += 1;
                assert!(std::ptr::eq(inside, &tx) && !inside.is_autocommit());
                assert_eq!((run, id, attempt), ("r1", card.as_str(), 1));
                EnqueueGate::Closed(GateReason::Drift)
            })?;
            assert!(matches!(result, EnqueueOutcome::Deferred));
            assert_eq!(calls, 1);
            assert_eq!(tx.total_changes(), before);
            let EnqueueOutcome::Inserted(KernelEvent::MergeEntryQueued { entry_id, .. }) =
                enqueue(&tx, req.clone())?
            else {
                return Err("not inserted".into());
            };
            assert!(matches!(enqueue(&tx, req)?, EnqueueOutcome::AlreadyQueued));
            let (stored, payload): (String, String) = tx.query_row(
                "SELECT e.source,r.payload_json FROM merge_queue_entries e JOIN run_events r
                ON r.idempotency_key='merge.queued:'||e.id WHERE e.id=?1",
                [&entry_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            assert_eq!(json!(source), stored);
            let payload = serde_json::from_str(&payload)?;
            assert!(!repo::fact(
                &tx,
                "r1",
                crate::orchestrator::events::Kind::MergeQueued,
                &format!("merge.queued:{entry_id}"),
                payload
            )?);
            if i == 1 {
                tx.execute(
                    "UPDATE merge_queue_entries SET state='mediating' WHERE id=?1",
                    [&entry_id],
                )?;
                supersedes = Some(entry_id);
            }
            tx.commit()?;
        }
        Ok(())
    }
}
