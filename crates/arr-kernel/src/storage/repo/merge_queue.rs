use arr_kernel_api::{verify::VerifyCheckStatus as Status, AppError, KernelEvent};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde_json::json;

use crate::{
    clock::now_utc_ms,
    ids::new_id,
    ipc::dto::{DecisionChoiceKind, DecisionKind, DecisionOption},
    orchestrator::{
        events::{Kind, Writer},
        merge_queue::{
            bisect::{self, Location, Measurement, Probe},
            invalid, mediate,
            model::*,
        },
    },
    storage::{db::db_error, Storage},
};

use super::{
    decisions::{self, DecisionWrite, NewDecision},
    encode_tag, read_json, read_tag,
};

#[derive(Debug, PartialEq, Eq)]
pub struct BatchEntry {
    pub id: String,
    pub run_id: String,
    pub task_card_id: String,
    pub attempt: u32,
    pub seq: u64,
}

/// Admission order, not integration order. Purged runs may leave gaps.
pub fn batch_entries(conn: &Connection, batch_id: &str) -> rusqlite::Result<Vec<BatchEntry>> {
    let mut stmt = conn.prepare(
        "SELECT id, run_id, task_card_id, attempt, seq
         FROM merge_queue_entries WHERE batch_id = ?1 ORDER BY seq",
    )?;
    let rows = stmt.query_map([batch_id], |row| {
        Ok(BatchEntry {
            id: row.get(0)?,
            run_id: row.get(1)?,
            task_card_id: row.get(2)?,
            attempt: row.get(3)?,
            seq: super::read_count(row, 4)?,
        })
    })?;
    rows.collect()
}

pub(crate) trait Sql<T> {
    fn db(self) -> Result<T, AppError>;
}

impl<T> Sql<T> for rusqlite::Result<T> {
    fn db(self) -> Result<T, AppError> {
        self.map_err(db_error)
    }
}

pub(crate) async fn write<T: Send + 'static>(
    db: &Storage,
    f: impl FnOnce(&Transaction<'_>) -> Result<T, AppError> + Send + 'static,
) -> Result<T, AppError> {
    db.write(move |conn| {
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .db()?;
        let result = f(&tx)?;
        tx.commit().db()?;
        Ok(result)
    })
    .await
}

pub(crate) fn fact(
    tx: &Transaction<'_>,
    run: &str,
    kind: Kind,
    key: &str,
    payload: serde_json::Value,
) -> Result<bool, AppError> {
    if super::run_events::by_idempotency(tx, run, key)?.is_some() {
        return Ok(false);
    }
    Writer::new(tx, run, now_utc_ms())?
        .ok_or_else(|| invalid("Queue requires an event-authoritative run"))?
        .append(kind, payload, Some(key))?;
    Ok(true)
}

pub(crate) fn candidates(tx: &Transaction<'_>) -> Result<Vec<EnqueueRequest>, AppError> {
    // raceWorktrees is reserved at launch, before race_entries can exist.
    let mut stmt = tx.prepare(
        "SELECT r.project_id,p.root_path,r.id,c.id,w.attempt,w.id,w.base_sha,w.harvest_sha
         FROM card_worktrees w JOIN task_cards c ON c.id=w.task_card_id AND c.attempts=w.attempt
         JOIN orchestration_runs r ON c.run_id=r.id AND w.run_id=r.id
         JOIN projects p ON p.id=r.project_id
         WHERE r.write_isolation='git_worktree' AND r.event_authority<>'none'
           AND c.exec_state IN ('passed','accepted') AND w.harvest_sha IS NOT NULL
           AND w.state IN ('harvested','merged_to_run')
           AND json_type(r.pins_json,'$.raceWorktrees') IS NULL
           AND json_type(r.pins_json,'$.race') IS NULL
           AND COALESCE(json_extract(r.pins_json,'$.workflow.name'),'')<>'Companion race'
           AND COALESCE(json_extract(r.pins_json,'$.workflowId'),'')<>'kordox.mediate.v1'
           AND NOT EXISTS (SELECT 1 FROM race_entries x WHERE x.run_id=r.id)
           AND NOT EXISTS (SELECT 1 FROM merge_queue_bisections b WHERE b.mediation_run_id=r.id)
           AND NOT EXISTS (SELECT 1 FROM merge_queue_entries e WHERE e.task_card_id=c.id AND e.attempt=w.attempt)
         ORDER BY w.updated_at,w.rowid",
    ).db()?;
    let rows = stmt
        .query_map([], |r| {
            Ok(EnqueueRequest {
                queue_target: QueueTarget {
                    project_id: r.get(0)?,
                    path: r.get(1)?,
                    worktree_id: None,
                },
                run_id: r.get(2)?,
                task_card_id: r.get(3)?,
                attempt: r.get(4)?,
                card_worktree_id: r.get(5)?,
                base_sha: r.get(6)?,
                harvest_sha: r.get(7)?,
                source: EntrySource::Card,
                supersedes_entry_id: None,
            })
        })
        .db()?;
    rows.collect::<rusqlite::Result<_>>().db()
}

pub(crate) fn insert(
    tx: &Transaction<'_>,
    req: EnqueueRequest,
) -> Result<EnqueueOutcome, AppError> {
    let target = req.queue_target;
    let key = target
        .worktree_id
        .as_ref()
        .map_or_else(|| "root".to_owned(), |id| format!("wt:{id}"));
    let now = now_utc_ms();
    let existing: Option<(String, String)> = tx
        .query_row(
            "SELECT id,target_path FROM merge_queues
         WHERE project_id=?1 AND target_key=?2 AND state<>'closed'",
            params![target.project_id, key],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .db()?;
    let queue = if let Some((id, path)) = existing {
        if path != target.path {
            return Err(invalid("Merge target changed"));
        }
        id
    } else {
        let id = new_id();
        tx.execute(
            "INSERT INTO merge_queues(id,project_id,target_key,target_worktree_id,target_path,
                base_commit,state,created_at,updated_at) VALUES(?1,?2,?3,?4,?5,?6,'active',?7,?7)",
            params![
                id,
                target.project_id,
                key,
                target.worktree_id,
                target.path,
                req.base_sha,
                now
            ],
        )
        .db()?;
        id
    };
    let entry = new_id();
    let seq: Option<i64> = tx.query_row(
        "INSERT INTO merge_queue_entries(id,queue_id,seq,run_id,task_card_id,attempt,
            card_worktree_id,base_sha,harvest_sha,contract_epoch,source,supersedes_entry_id,
            state,created_at,updated_at)
         SELECT ?1,q.id,1+COALESCE((SELECT MAX(seq) FROM merge_queue_entries WHERE queue_id=q.id),0),
                ?3,?4,?5,?6,?7,?8,q.contract_epoch,?9,?10,'queued',?11,?11 FROM merge_queues q WHERE q.id=?2
         ON CONFLICT(queue_id,task_card_id,attempt) DO NOTHING RETURNING seq",
        params![
            entry, queue, req.run_id, req.task_card_id, req.attempt, req.card_worktree_id,
            req.base_sha, req.harvest_sha, encode_tag(req.source)?, req.supersedes_entry_id, now
        ],
        |r| r.get(0),
    ).optional().db()?;
    let Some(seq) = seq else {
        return Ok(EnqueueOutcome::AlreadyQueued);
    };
    if let Some(old) = req.supersedes_entry_id {
        super::require_changed(tx.execute("UPDATE merge_queue_entries SET state='superseded',updated_at=?3
            WHERE id=?1 AND queue_id=?2 AND state IN ('mediating','ejected','cancelled','conflicted')",
            params![old,queue,now]).db()?,"Superseded entry")?;
    }
    fact(
        tx,
        &req.run_id,
        Kind::MergeQueued,
        &format!("merge.queued:{entry}"),
        json!({"queueId":queue,"entryId":entry,"seq":seq,"taskCardId":req.task_card_id,"attempt":req.attempt,"source":req.source}),
    )?;
    Ok(EnqueueOutcome::Inserted(KernelEvent::MergeEntryQueued {
        run_id: req.run_id,
        queue_id: queue,
        entry_id: entry,
    }))
}

pub(crate) async fn active(db: &Storage) -> Result<Vec<QueueId>, AppError> {
    db.read(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT id FROM merge_queues q WHERE state='active'
             AND NOT EXISTS (SELECT 1 FROM merge_queue_batches b
                WHERE b.queue_id=q.id AND b.state='applying')
             ORDER BY created_at",
            )
            .db()?;
        let rows = stmt.query_map([], |r| r.get(0)).db()?;
        rows.collect::<rusqlite::Result<_>>().db()
    })
    .await
}

fn load(conn: &Connection, id: &str) -> Result<Queue, AppError> {
    let mut q = conn.query_row(
        "SELECT project_id,target_path,base_commit,head_commit,verified_commit,contract_epoch,green_commit,
          (SELECT integration_commit FROM merge_queue_batches WHERE queue_id=q.id AND state='ready')
         FROM merge_queues q WHERE id=?1 AND state='active'
          AND NOT EXISTS(SELECT 1 FROM merge_queue_batches WHERE queue_id=q.id AND state='applying')",
        [id],
        |r| Ok(Queue {
            id: id.to_owned(),
            project: r.get(0)?,
            path: r.get(1)?,
            base: r.get(2)?,
            head: r.get(3)?,
            verified: r.get(4)?,
            epoch: r.get(5)?,
            window: Window { anchor_green: r.get(6)?, verified_prefix_len: 0, entries: vec![] },
            entries: vec![],
            ready: r.get(7)?,
        }),
    ).db()?;
    let mut stmt = conn.prepare(
        "SELECT e.id,e.seq,e.run_id,e.task_card_id,c.card_key,c.depends_on_json,e.attempt,e.base_sha,e.harvest_sha,
                e.integration_pos,e.integration_commit,e.state,e.contract_epoch,e.supersedes_entry_id,e.updated_at,
                EXISTS(SELECT 1 FROM sandbox_outputs o WHERE o.task_card_id=c.id AND o.attempt=e.attempt AND o.in_scope=0)
         FROM merge_queue_entries e JOIN task_cards c ON e.task_card_id=c.id WHERE queue_id=?1 ORDER BY e.seq").db()?;
    q.entries = stmt
        .query_map([id], |r| {
            Ok(Entry {
                id: r.get(0)?,
                seq: r.get(1)?,
                run_id: r.get(2)?,
                card: r.get(3)?,
                key: r.get(4)?,
                deps: read_json(r, 5)?,
                attempt: r.get(6)?,
                base: r.get(7)?,
                harvest: r.get(8)?,
                pos: r.get::<_, Option<u8>>(9)?.map(usize::from),
                commit: r.get(10)?,
                state: read_tag(r, 11)?,
                epoch: r.get(12)?,
                supersedes: r.get(13)?,
                updated: r.get(14)?,
                out_of_scope: r.get(15)?,
            })
        })
        .db()?
        .collect::<rusqlite::Result<_>>()
        .db()?;
    q.rebuild()?;
    Ok(q)
}

pub(crate) async fn snapshot(db: &Storage, id: QueueId) -> Result<Queue, AppError> {
    db.read(move |conn| {
        let tx = conn.unchecked_transaction().db()?;
        load(&tx, &id)
    })
    .await
}

pub(crate) async fn pause_baseline(db: &Storage, expected: Queue) -> Result<(), AppError> {
    write(db, move |tx| {
        if load(tx, &expected.id)? != expected {
            return Err(invalid("Merge queue changed during baseline verification"));
        }
        tx.execute(
            "UPDATE merge_queues SET state='paused',pause_reason='baseline_red',updated_at=?2
            WHERE id=?1",
            params![expected.id, now_utc_ms()],
        )
        .db()?;
        Ok(())
    })
    .await
}

pub(crate) fn record_segment(
    tx: &Transaction<'_>,
    q: &Queue,
    checks: Vec<crate::verification::queue::Check>,
) -> Result<Vec<KernelEvent>, AppError> {
    let chain = q.chain();
    let segment = &chain[q.window.verified_prefix_len..];
    let last = segment
        .last()
        .ok_or_else(|| invalid("Empty verification segment"))?;
    let passed = crate::verification::queue::passed(&checks);
    let counts = json!({"passed":checks.iter().filter(|check|check.outcome.status==arr_kernel_api::verify::VerifyCheckStatus::Passed).count(),
                      "total":checks.len()});
    let now = now_utc_ms();
    for check in checks {
        tx.execute("INSERT INTO merge_queue_checks(id,queue_id,entry_id,integration_commit,suite,profile_id,check_id,state,
            exit_code,duration_ms,log_sha256,log_bytes,started_at,ended_at)
            VALUES(?1,?2,?3,?4,'profile',?5,?6,?7,?8,?9,?10,?11,?12,?13)",
            params![new_id(),q.id,last.id,q.tip()?,check.profile,check.id,encode_tag(check.outcome.status)?,
                check.outcome.exit_code,check.end-check.start,check.hash,super::bind_count(check.bytes)?,check.start,check.end]).db()?;
    }
    let mut events = Vec::new();
    for entry in segment {
        let commit = entry
            .commit
            .as_ref()
            .ok_or_else(|| invalid("No integration commit"))?;
        let state = if passed { "passed" } else { "failed_verify" };
        super::require_changed(
            tx.execute(
                "UPDATE merge_queue_entries SET state=?2,updated_at=?3
            WHERE id=?1 AND state='verifying'",
                params![entry.id, state, now],
            )
            .db()?,
            "Verifying entry",
        )?;
        if fact(
            tx,
            &entry.run_id,
            Kind::MergeVerified,
            &format!("merge.verified:{}:{commit}", entry.id),
            json!({"queueId":q.id,"entryId":entry.id,"integrationCommit":commit,"passed":passed,"checks":counts}),
        )? {
            events.push(KernelEvent::MergeEntryVerified {
                run_id: entry.run_id.clone(),
                queue_id: q.id.clone(),
                entry_id: entry.id.clone(),
                passed,
            });
        }
    }
    if passed {
        tx.execute(
            "UPDATE merge_queues SET verified_commit=head_commit,updated_at=?2 WHERE id=?1",
            params![q.id, now],
        )
        .db()?;
    }
    Ok(events)
}

/// Never hold the SQLite writer across a Git command or sandbox invocation.
pub(crate) async fn change<T: Send + 'static>(
    db: &Storage,
    q: &mut Queue,
    f: impl FnOnce(&Transaction<'_>, &Queue) -> Result<T, AppError> + Send + 'static,
) -> Result<T, AppError> {
    let expected = q.clone();
    let (next, value) = write(db, move |tx| {
        if load(tx, &expected.id)? != expected {
            return Err(invalid("Merge queue changed during computation"));
        }
        let value = f(tx, &expected)?;
        Ok((load(tx, &expected.id)?, value))
    })
    .await?;
    *q = next;
    Ok(value)
}

pub(crate) struct Case {
    pub id: String,
    pub k: usize,
    pub initial: Status,
    pub history: Vec<Probe>,
}

fn new_case(
    tx: &Transaction<'_>,
    q: &Queue,
    entries: &[&Entry],
    prefix: usize,
    initial: Status,
) -> Result<String, AppError> {
    let trigger = entries
        .last()
        .ok_or_else(|| invalid("Missing failed segment"))?;
    let id = new_id();
    let ids: Vec<_> = entries.iter().map(|e| &e.id).collect();
    let serial = initial != Status::Failed;
    tx.execute(
        "INSERT INTO merge_queue_bisections(id,queue_id,trigger_entry_id,anchor_commit,prefix_len,
             candidate_ids_json,max_probes,state,result,fallback,created_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,
            CASE WHEN ?8 THEN 'inconclusive' ELSE 'running' END,
            CASE WHEN ?8 THEN 'inconclusive' END,
            CASE WHEN ?8 THEN 'serial' ELSE 'none' END,?9)",
        params![
            id,
            q.id,
            trigger.id,
            q.verified,
            prefix as u32,
            json!(ids).to_string(),
            bisect::max_probes(ids.len()) as u32,
            serial,
            now_utc_ms()
        ],
    )
    .db()?;
    Ok(id)
}

pub(crate) fn begin_case(tx: &Transaction<'_>, q: &Queue) -> Result<Case, AppError> {
    let chain = q.chain();
    let p = q.window.verified_prefix_len;
    let entries = &chain[p..];
    let trigger = entries
        .last()
        .ok_or_else(|| invalid("Missing failed segment"))?;
    let initial = tx
        .query_row(
            "SELECT state FROM merge_queue_checks WHERE entry_id=?1 AND integration_commit=?2
           AND state IN ('failed','timed_out','errored') ORDER BY state='failed' LIMIT 1",
            params![trigger.id, q.tip()?],
            |r| read_tag(r, 0),
        )
        .db()?;
    let k = entries.len();
    if entries.iter().all(|e| e.state == EntryState::Bisecting) {
        let ids: Vec<_> = entries.iter().map(|e| &e.id).collect();
        return tx
            .query_row(
                "SELECT id,probes_json FROM merge_queue_bisections WHERE queue_id=?1
             AND trigger_entry_id=?2 AND anchor_commit=?3 AND candidate_ids_json=?4
             AND state IN ('running','inconclusive') AND finished_at IS NULL",
                params![q.id, trigger.id, q.verified, json!(ids).to_string()],
                |r| {
                    Ok(Case {
                        id: r.get(0)?,
                        k,
                        initial,
                        history: read_json(r, 1)?,
                    })
                },
            )
            .db();
    }
    let now = now_utc_ms();
    // A target/epoch replay invalidates the old probe history, even with identical IDs.
    tx.execute(
        "UPDATE merge_queue_bisections SET state='closed',result='inconclusive',finished_at=?2
        WHERE queue_id=?1 AND finished_at IS NULL AND state IN ('running','inconclusive')",
        params![q.id, now],
    )
    .db()?;
    let id = new_case(tx, q, entries, p, initial)?;
    if tx
        .execute(
            "UPDATE merge_queue_entries SET state='bisecting',updated_at=?2
        WHERE queue_id=?1 AND state='failed_verify'",
            params![q.id, now],
        )
        .db()?
        != k
    {
        return Err(invalid("Inconsistent failed segment"));
    }
    Ok(Case {
        id,
        k,
        initial,
        history: vec![],
    })
}

pub(crate) fn record_probe(
    tx: &Transaction<'_>,
    queue: &str,
    id: &str,
    index: usize,
    sample: Measurement,
    fallback: bool,
) -> Result<(), AppError> {
    let probe = sample.probe;
    let index = index as u32;
    super::require_changed(
        tx.execute(
            "UPDATE merge_queue_bisections SET
           probes_json=json_insert(probes_json,'$[#]',json(?3)),
           probes_used=probes_used+(1-?4), fallback_probes=fallback_probes+?4,
           fallback=CASE WHEN ?5 THEN 'serial' ELSE fallback END,
           result=CASE WHEN ?5 THEN 'inconclusive' ELSE result END,
           state=CASE WHEN ?5 THEN 'inconclusive' ELSE state END
         WHERE id=?1 AND queue_id=?6 AND finished_at IS NULL AND probes_used+fallback_probes=?2
           AND (fallback='serial')=?4
           AND EXISTS(SELECT 1 FROM merge_queue_entries e WHERE e.id=trigger_entry_id AND e.state='bisecting')",
            params![
                id,
                index,
                json!(probe).to_string(),
                probe.serial,
                fallback,
                queue
            ],
        )
        .db()?,
        "Bisection probe",
    )?;
    if sample.checks.is_empty() {
        tx.execute("INSERT INTO merge_queue_checks(id,queue_id,bisection_id,probe_index,integration_commit,
             suite,check_id,state,started_at,ended_at)
             VALUES(?1,?2,?3,?4,?5,'profile','merge.probe',?6,?7,?7)",
            params![new_id(),queue,id,index,sample.tip,encode_tag(probe.status)?,now_utc_ms()]).db()?;
    }
    for c in sample.checks {
        tx.execute("INSERT INTO merge_queue_checks(id,queue_id,bisection_id,probe_index,integration_commit,
             suite,profile_id,check_id,state,exit_code,duration_ms,log_sha256,log_bytes,started_at,ended_at,excerpt)
             VALUES(?1,?2,?3,?4,?5,'profile',?6,?7,?8,?9,?10,?11,?12,?13,?14,?15)",
            params![new_id(),queue,id,index,sample.tip,c.profile,c.id,encode_tag(c.outcome.status)?,
                c.outcome.exit_code,c.end-c.start,c.hash,super::bind_count(c.bytes)?,c.start,c.end,
                (!matches!(c.outcome.status, Status::Passed | Status::Skipped)).then_some(&sample.excerpt)]).db()?;
    }
    Ok(())
}

pub(crate) fn text_conflict(
    tx: &Transaction<'_>,
    q: &Queue,
    entry: &Entry,
) -> Result<Option<KernelEvent>, AppError> {
    // A textual conflict never entered the window. Use a singleton at the
    // verified anchor even if independent cards have since filled all 16 slots.
    let id = new_case(tx, q, &[entry], 0, Status::Failed)?;
    locate(tx, q, &id, 0, Location::single(0), Some(entry))
}

pub(crate) fn locate(
    tx: &Transaction<'_>,
    q: &Queue,
    id: &str,
    count: usize,
    found: Location,
    text: Option<&Entry>,
) -> Result<Option<KernelEvent>, AppError> {
    let chain = q.chain();
    let entries = &chain[q.window.verified_prefix_len..];
    let culprit = text.unwrap_or_else(|| entries[found.culprit]);
    let partner = found.partner.map(|i| &entries[i].id);
    // 0014 only permits a partner foreign key for a confirmed pair.
    let pair = partner.filter(|_| found.result == "pair");
    let (fallback, trigger): (String, String) = tx
        .query_row(
            "SELECT fallback,trigger_entry_id FROM merge_queue_bisections
             WHERE id=?1 AND queue_id=?2 AND probes_used+fallback_probes=?3",
            params![id, q.id, count as u32],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .db()?;
    let key = format!("merge.conflict:{id}");
    if super::run_events::by_idempotency(tx, &culprit.run_id, &key)?.is_some() {
        return Ok(None);
    }
    let now = now_utc_ms();
    let log = if text.is_some() {
        let paths: String = tx
            .query_row(
                "SELECT conflict_json FROM merge_queue_entries WHERE id=?1",
                [&culprit.id],
                |r| r.get(0),
            )
            .db()?;
        mediate::log(&paths)
    } else {
        let (excerpt, summary): (Option<String>, String) = tx.query_row(
            "SELECT excerpt,check_id||': '||state||COALESCE(' (exit '||exit_code||')','')
             FROM merge_queue_checks WHERE (bisection_id=?1 OR (entry_id=?2 AND integration_commit=?3))
             AND state NOT IN ('passed','skipped') ORDER BY excerpt IS NOT NULL DESC, probe_index DESC LIMIT 1",
            params![id,trigger,q.tip()?], |r| Ok((r.get(0)?,r.get(1)?))
        ).db()?;
        excerpt.unwrap_or_else(|| mediate::log(&summary))
    };
    let mut context = json!({"bisectionId":id,"result":found.result,"fallback":fallback,
        "culpritEntryId":culprit.id,"partnerEntryId":partner,"verifierLog":log});
    if let Some(i) = found.partner {
        context["contextEntryIds"] = json!(entries[i..=found.culprit]
            .iter()
            .map(|e| &e.id)
            .collect::<Vec<_>>());
    }
    if fallback == "serial" {
        context["notice"] = json!(if found.uncertain {
            "二分前提不成立，已逐条验证；结果不确定"
        } else {
            "二分前提不成立，已逐条验证"
        });
    }
    let decision = new_id();
    let disabled = mediate::remaining(tx, &culprit.run_id)?.is_none();
    use DecisionChoiceKind::{EjectCard, Mediate, Stop};
    let options = [
        (Mediate, "Mediate"),
        (EjectCard, "Eject card"),
        (Stop, "Stop"),
    ]
    .into_iter()
    .map(|(choice, label)| DecisionOption {
        choice,
        label: label.into(),
        recommended: false,
        requires_confirm: choice == Mediate,
        disabled_reason: (choice == Mediate && disabled).then(|| "budget_exceeded".into()),
    })
    .collect();
    decisions::write(
        tx,
        &culprit.run_id,
        vec![DecisionWrite::Insert(NewDecision {
            id: decision.clone(),
            kind: DecisionKind::MergeConflict,
            task_card_id: Some(culprit.card.clone()),
            step_id: None,
            anchor_span_id: None,
            title: if found.uncertain {
                "合并冲突：结果不确定"
            } else {
                "合并冲突"
            }
            .into(),
            context: context.to_string(),
            options,
        })],
        now,
    )?;
    super::require_changed(tx.execute(
        "UPDATE merge_queue_bisections SET state=CASE WHEN result='inconclusive' THEN 'inconclusive' ELSE 'located' END,
           result=?2,culprit_entry_id=?3,partner_entry_id=?4,decision_id=?5,finished_at=?6
         WHERE id=?1 AND finished_at IS NULL",
        params![id,found.result,culprit.id,pair,decision,now]).db()?,"Bisection")?;
    super::require_changed(tx.execute("UPDATE merge_queue_entries SET state='ejected',decision_id=?2,
        integration_pos=NULL,integration_commit=NULL,updated_at=?3 WHERE id=?1 AND state IN ('bisecting','conflicted')",
        params![culprit.id,decision,now]).db()?,"Culprit")?;
    if text.is_none() {
        // Reuse the stale replay order from B12. Never mark a probe combination passed.
        for (i, e) in entries.iter().enumerate() {
            if e.id == culprit.id {
                continue;
            }
            tx.execute("UPDATE merge_queue_entries SET state='stale',integration_pos=NULL,integration_commit=NULL,
                updated_at=?2 WHERE id=?1",params![e.id,now-(entries.len()-i) as i64]).db()?;
        }
        tx.execute(
            "UPDATE merge_queues SET head_commit=verified_commit,updated_at=?2 WHERE id=?1",
            params![q.id, now],
        )
        .db()?;
    }
    conflict_fact(tx, id)
}

fn conflict_fact(tx: &Transaction<'_>, id: &str) -> Result<Option<KernelEvent>, AppError> {
    let (run_id, queue_id, culprit_entry_id, payload) = tx
        .query_row(
            "SELECT e.run_id,b.queue_id,e.id,json_object('queueId',b.queue_id,'bisectionId',b.id,
           'result',b.result,'culpritEntryId',e.id,'partnerEntryId',b.partner_entry_id,
           'probesUsed',b.probes_used,'fallback',b.fallback)
         FROM merge_queue_bisections b JOIN merge_queue_entries e ON b.culprit_entry_id=e.id
         WHERE b.id=?1 AND b.finished_at IS NOT NULL",
            [id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    read_json(r, 3)?,
                ))
            },
        )
        .db()?;
    let inserted = fact(
        tx,
        &run_id,
        Kind::MergeConflictLocated,
        &format!("merge.conflict:{id}"),
        payload,
    )?;
    Ok(inserted.then(|| KernelEvent::MergeConflictLocated {
        run_id,
        queue_id,
        bisection_id: id.into(),
        culprit_entry_id,
    }))
}

#[doc(hidden)]
pub async fn replay_conflict_for_test(
    _: arr_kernel_api::TestOnly,
    db: &Storage,
    id: String,
) -> Result<Option<KernelEvent>, AppError> {
    write(db, move |tx| conflict_fact(tx, &id)).await
}

pub(crate) async fn pending_queues(db: &Storage) -> Result<Vec<QueueId>, AppError> {
    db.read(|c| {
        let mut stmt = c.prepare("SELECT q.id FROM merge_queues q WHERE q.state='active'
            AND NOT EXISTS(SELECT 1 FROM merge_queue_batches b WHERE b.queue_id=q.id AND b.state='applying')
            AND EXISTS(SELECT 1 FROM merge_queue_entries e LEFT JOIN decisions d ON e.decision_id=d.id
              WHERE e.queue_id=q.id AND (e.state IN ('failed_verify','bisecting','conflicted','mediating')
                OR (e.state='ejected' AND d.state='resolved')))").db()?;
        let rows = stmt.query_map([], |r| r.get(0)).db()?;
        rows.collect::<rusqlite::Result<_>>().db()
    }).await
}

/// Drive the same restartable protocol used by the Git worker with a test oracle.
#[doc(hidden)]
pub fn diagnose_for_test(
    _: arr_kernel_api::TestOnly,
    k: usize,
    initial: Status,
    mut verify: impl FnMut(u16, bool) -> Status,
) -> Result<serde_json::Value, AppError> {
    let mut history = vec![];
    loop {
        match bisect::plan(k, initial, &history)? {
            bisect::Step::Check(mask, serial) => history.push(Probe {
                mask,
                serial,
                status: verify(mask, serial),
            }),
            bisect::Step::Done(found) => {
                let fallback = history.iter().filter(|p| p.serial).count();
                return Ok(
                    json!({"result":found.result,"culprit":found.culprit,"partner":found.partner,
                    "uncertain":found.uncertain,"maxProbes":bisect::max_probes(k),
                    "probesUsed":history.len()-fallback,"fallbackProbes":fallback,
                    "fallback":if fallback>0 {"serial"} else {"none"}}),
                );
            }
        }
    }
}

use super::sandbox_merges::{interrupted, stale};
use crate::{
    approval::guard::Guard,
    error::ErrorCode,
    ipc::dto::{
        MergeBatchFile, MergeBatchReceipt, MergeBisectionView, MergeQueueApplyReq,
        MergeQueueEntryView, MergeQueueGetReq, MergeQueueView,
    },
};

pub(crate) fn require_unqueued(conn: &Connection, run: &str, card: &str) -> Result<(), AppError> {
    if conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM merge_queue_entries e JOIN merge_queues q ON e.queue_id=q.id
         WHERE e.run_id=?1 AND e.task_card_id=?2 AND q.state<>'closed'
           AND e.state NOT IN ('applied','cancelled','superseded'))",
        params![run,card], |r| r.get::<_,bool>(0),
    ).db()? {
        return Err(AppError::new(ErrorCode::MergeQueued, "This card belongs to the merge queue"));
    }
    Ok(())
}

#[derive(PartialEq, Eq)]
pub(crate) struct Member {
    pub id: String,
    pub run: String,
    pub card: String,
    pub attempt: u32,
    pub commit: String,
    pub harvest: String,
    pub scope: Vec<String>,
    pub outside: Vec<String>,
}

#[derive(PartialEq, Eq)]
pub(crate) struct Batch {
    pub id: String,
    pub queue: String,
    pub project: String,
    pub target: String,
    pub worktree: Option<String>,
    pub head: String,
    pub base: String,
    pub tip: String,
    pub digest: String,
    pub files: Vec<MergeBatchFile>,
    pub out_of_scope: bool,
    pub anchor: String,
    pub members: Vec<Member>,
}

pub(crate) fn ready(conn: &Connection, queue: &str, id: &str) -> Result<Batch, AppError> {
    let mut batch = conn
        .query_row(
            "SELECT q.project_id,q.target_path,q.target_worktree_id,q.base_commit,b.base_commit,
                b.integration_commit,b.batch_digest,b.files_json,b.out_of_scope,
                (SELECT run_id FROM merge_queue_entries WHERE batch_id=b.id AND seq=b.last_seq)
         FROM merge_queue_batches b JOIN merge_queues q ON q.id=b.queue_id
         WHERE q.id=?1 AND b.id=?2 AND q.state='active' AND b.state='ready'
           AND q.green_commit=b.base_commit AND q.verified_commit=b.integration_commit",
            params![queue, id],
            |r| {
                Ok(Batch {
                    id: id.to_owned(),
                    queue: queue.to_owned(),
                    project: r.get(0)?,
                    target: r.get(1)?,
                    worktree: r.get(2)?,
                    head: r.get(3)?,
                    base: r.get(4)?,
                    tip: r.get(5)?,
                    digest: r.get(6)?,
                    files: read_json(r, 7)?,
                    out_of_scope: r.get(8)?,
                    anchor: r.get(9)?,
                    members: vec![],
                })
            },
        )
        .optional()
        .db()?
        .ok_or_else(|| stale("batch_changed"))?;
    let mut stmt = conn
        .prepare(
            "SELECT e.id,e.run_id,e.task_card_id,e.attempt,e.integration_commit,e.harvest_sha,
                c.write_scope_json,e.integration_pos,
                (SELECT json_group_array(DISTINCT o.rel_path) FROM sandbox_outputs o
                 WHERE o.task_card_id=e.task_card_id AND o.attempt=e.attempt AND o.in_scope=0)
         FROM merge_queue_entries e JOIN merge_queues q ON q.id=e.queue_id
         JOIN task_cards c ON c.id=e.task_card_id AND c.run_id=e.run_id
         JOIN orchestration_runs r ON r.id=e.run_id AND r.project_id=q.project_id
         WHERE e.queue_id=?1 AND e.batch_id=?2 AND e.state='batched'
           AND e.contract_epoch=q.contract_epoch ORDER BY e.integration_pos",
        )
        .db()?;
    let mut rows = stmt.query(params![queue, id]).db()?;
    while let Some(r) = rows.next().db()? {
        if r.get::<_, u32>(7).db()? as usize != batch.members.len() + 1 {
            return Err(stale("batch_position"));
        }
        batch.members.push(Member {
            id: r.get(0).db()?,
            run: r.get(1).db()?,
            card: r.get(2).db()?,
            attempt: r.get(3).db()?,
            commit: r.get(4).db()?,
            harvest: r.get(5).db()?,
            scope: read_json(r, 6).db()?,
            outside: read_json(r, 8).db()?,
        });
    }
    if batch.members.last().map(|m| &m.commit) != Some(&batch.tip) {
        return Err(stale("batch_members"));
    }
    for m in &batch.members {
        if super::harvest_findings::attempt_blocked(conn, &m.run, &m.card, m.attempt)? {
            return Err(AppError::new(
                ErrorCode::GuardForbidden,
                "Unresolved sandbox harvest findings",
            ));
        }
    }
    Ok(batch)
}

pub(crate) fn view(
    conn: &Connection,
    req: &MergeQueueGetReq,
) -> Result<(MergeQueueView, Option<Batch>), AppError> {
    let mut view = MergeQueueView {
        queue_id: None,
        entries: vec![],
        ready_batch: None,
        last_bisection: None,
        interrupted_merge_id: None,
    };
    let Some((id,ready_id)) = conn.query_row(
        "SELECT q.id,(SELECT id FROM merge_queue_batches WHERE queue_id=q.id AND state='ready' AND q.state='active')
         FROM merge_queues q WHERE project_id=?1 AND target_worktree_id IS ?2 AND state<>'closed'",
        params![req.project_id,req.target_worktree_id], |r| Ok((r.get::<_,String>(0)?,r.get::<_,Option<String>>(1)?)),
    ).optional().db()? else { return Ok((view,None)) };
    view.entries = conn.prepare(
        "SELECT id,run_id,task_card_id,attempt,seq,integration_pos,state FROM merge_queue_entries
         WHERE queue_id=?1 ORDER BY seq",
    ).db()?.query_map([&id], |r| Ok(MergeQueueEntryView {
        entry_id:r.get(0)?,run_id:r.get(1)?,task_card_id:r.get(2)?,attempt:r.get(3)?,
        seq:super::read_count(r,4)?,integration_pos:r.get(5)?,state:r.get(6)?,
    })).db()?.collect::<rusqlite::Result<_>>().db()?;
    view.last_bisection = conn
        .query_row(
            "SELECT result,culprit_entry_id,partner_entry_id,fallback FROM merge_queue_bisections
         WHERE queue_id=?1 AND result IS NOT NULL ORDER BY created_at DESC,rowid DESC LIMIT 1",
            [&id],
            |r| {
                Ok(MergeBisectionView {
                    result: r.get(0)?,
                    culprit_entry_id: r.get(1)?,
                    partner_entry_id: r.get(2)?,
                    fallback: r.get(3)?,
                })
            },
        )
        .optional()
        .db()?;
    view.interrupted_merge_id = conn
        .query_row(
            "SELECT m.id FROM sandbox_merges m JOIN merge_queue_batches b ON m.queue_batch_id=b.id
         WHERE b.queue_id=?1 AND b.state='applying' AND m.state='applying' LIMIT 1",
            [&id],
            |r| r.get(0),
        )
        .optional()
        .db()?;
    let batch = ready_id.map(|batch| ready(conn, &id, &batch)).transpose()?;
    view.queue_id = Some(id);
    Ok((view, batch))
}

pub(crate) fn batch_replay(
    tx: &Transaction<'_>,
    guard: &Guard,
    req: &MergeQueueApplyReq,
    payload: &str,
) -> Result<Option<MergeBatchReceipt>, AppError> {
    let row = tx
        .query_row(
            "SELECT b.id,b.queue_id,b.state,b.receipt_json,b.actor_channel,b.actor_device_id,
                (SELECT payload_digest FROM sandbox_merges WHERE queue_batch_id=b.id LIMIT 1),
                (SELECT id FROM sandbox_merges WHERE queue_batch_id=b.id LIMIT 1)
         FROM merge_queue_batches b WHERE b.idempotency_key=?1",
            [&req.idempotency_key],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    super::read_optional_json::<MergeBatchReceipt>(r, 3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, Option<String>>(5)?,
                    r.get::<_, Option<String>>(6)?,
                    r.get::<_, Option<String>>(7)?,
                ))
            },
        )
        .optional()
        .db()?;
    let Some((id, queue, state, receipt, channel, device, digest, merge)) = row else {
        return Ok(None);
    };
    if id != req.batch_id
        || queue != req.queue_id
        || channel != encode_tag(guard.actor.channel())?
        || device.as_deref() != guard.actor.device_id()
        || digest.as_deref() != Some(payload)
    {
        return Err(AppError::new(
            ErrorCode::IdempotencyConflict,
            "Batch key belongs to another request",
        ));
    }
    match state.as_str() {
        "applied" | "rolled_back" => receipt.map(Some).ok_or_else(|| stale("missing_receipt")),
        "applying" => Err(interrupted(merge.ok_or_else(|| stale("missing_receipt"))?)),
        _ => Err(stale("previously_failed")),
    }
}

pub(crate) fn fail_batch(tx: &Transaction<'_>, id: &str) -> Result<(), AppError> {
    super::require_changed(
        tx.execute(
            "UPDATE merge_queue_batches SET state='failed' WHERE id=?1 AND state='applying'",
            [id],
        )
        .db()?,
        "Applying batch",
    )?;
    tx.execute("UPDATE sandbox_merges SET state='failed',updated_at=?2 WHERE queue_batch_id=?1 AND state='applying'",
        params![id,now_utc_ms()]).db()?;
    tx.execute(
        "UPDATE merge_queue_entries SET state='passed',batch_id=NULL,updated_at=?2
        WHERE batch_id=?1 AND state='batched'",
        params![id, now_utc_ms()],
    )
    .db()?;
    Ok(())
}

pub(crate) fn finish_batch(
    tx: &Transaction<'_>,
    batch: &Batch,
    receipt: &MergeBatchReceipt,
    manifest: &serde_json::Value,
) -> Result<(), AppError> {
    let now = now_utc_ms();
    let n = batch.members.len();
    let rows = tx
        .execute(
            "UPDATE sandbox_merges SET state='applied',updated_at=?2,post_merge_state=?3,
         receipt_json=json_set(receipt_json,'$.post_merge_manifest',json(?4),'$.postMergeState',?3)
         WHERE queue_batch_id=?1 AND state='applying'",
            params![
                batch.id,
                now,
                receipt.post_merge_state,
                manifest.to_string()
            ],
        )
        .db()?;
    if rows != n
        || tx
            .execute(
                "UPDATE merge_queue_entries SET state='applied',integration_pos=NULL,updated_at=?3
         WHERE batch_id=?1 AND queue_id=?2 AND state='batched'",
                params![batch.id, batch.queue, now],
            )
            .db()?
            != n
    {
        return Err(stale("batch_members"));
    }
    tx.execute("UPDATE task_cards SET risk_flags_json=json_insert(risk_flags_json,'$[#]','out_of_scope_forced')
        WHERE id IN (SELECT task_card_id FROM sandbox_merges WHERE queue_batch_id=?1 AND json_array_length(forced_out_of_scope_json)>0)
          AND NOT EXISTS (SELECT 1 FROM json_each(risk_flags_json) WHERE value='out_of_scope_forced')",[&batch.id]).db()?;
    super::require_changed(
        tx.execute(
            "UPDATE merge_queue_batches SET state='applied',applied_at=?2,receipt_json=?3
         WHERE id=?1 AND state='applying'",
            params![batch.id, now, super::encode_json(receipt)?],
        )
        .db()?,
        "Applying batch",
    )?;
    tx.execute(
        "UPDATE merge_queue_entries SET integration_pos=integration_pos-?2,updated_at=?3
        WHERE queue_id=?1 AND integration_pos IS NOT NULL",
        params![batch.queue, n as u32, now],
    )
    .db()?;
    super::require_changed(
        tx.execute(
            "UPDATE merge_queues SET green_commit=?2,updated_at=?3 WHERE id=?1 AND green_commit=?4",
            params![batch.queue, batch.tip, now, batch.base],
        )
        .db()?,
        "Queue anchor",
    )?;
    load(tx, &batch.queue)?;
    fact(
        tx,
        &batch.anchor,
        Kind::MergeBatchApplied,
        &format!("merge.batch_applied:{}", batch.id),
        json!({"queueId":batch.queue,"batchId":batch.id}),
    )?;
    Ok(())
}

pub(crate) fn merge_batch(conn: &Connection, id: &str) -> Result<Option<String>, AppError> {
    conn.query_row(
        "SELECT queue_batch_id FROM sandbox_merges WHERE id=?1",
        [id],
        |r| r.get(0),
    )
    .db()
}

pub(crate) fn rollback_batch(
    tx: &Transaction<'_>,
    guard: &Guard,
    batch: &str,
    key: &str,
    drift: &[String],
) -> Result<(), AppError> {
    let (queue, base, anchor, receipt) = tx
        .query_row(
            "SELECT q.id,b.base_commit,e.run_id,b.receipt_json
         FROM merge_queue_batches b JOIN merge_queues q ON b.queue_id=q.id
         JOIN merge_queue_entries e ON e.batch_id=b.id AND e.seq=b.last_seq
         WHERE b.id=?1 AND b.state='applied' AND q.green_commit=b.integration_commit
           AND q.state<>'closed' AND NOT EXISTS(
             SELECT 1 FROM merge_queue_batches WHERE queue_id=q.id AND state='applying')",
            [batch],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    read_json::<MergeBatchReceipt>(r, 3)?,
                ))
            },
        )
        .optional()
        .db()?
        .ok_or_else(|| stale("batch_not_tip"))?;
    let now = now_utc_ms();
    let detail = json!({"batchId":batch,"mergeId":guard.action.target_id,"shadowRef":receipt.shadow_ref,
        "channel":guard.actor.channel(),"driftedPaths":drift});
    let seq = guard.append(tx, arr_kernel_api::AuditOutcome::Succeeded, detail.clone())?;
    super::approval_audit::append_log(
        tx,
        seq,
        super::audit_logs::AuditEntry {
            actor: encode_tag(guard.actor.kind())?,
            action: "merge.rollback".into(),
            subject_type: Some("sandbox_merge".into()),
            subject_id: Some(guard.action.target_id.clone()),
            payload: Some(detail),
        },
    )?;
    // 0007/0012 represent rollback by timestamp; the request key is unique
    // across the entire table, so only the selected member owns it.
    let count = tx
        .execute(
            "UPDATE sandbox_merges SET rolled_back_at=?2,updated_at=?2,rollback_audit_seq=?3,
          rollback_request_id=CASE WHEN id=?4 THEN ?5 END
         WHERE queue_batch_id=?1 AND state='applied' AND rolled_back_at IS NULL",
            params![batch, now, seq, guard.action.target_id, key],
        )
        .db()?;
    if count != receipt.applied.len() {
        return Err(stale("batch_members"));
    }
    tx.execute(
        "UPDATE merge_queue_batches SET state='rolled_back',rolled_back_at=?2 WHERE id=?1",
        params![batch, now],
    )
    .db()?;
    tx.execute(
        "UPDATE merge_queue_batches SET state='superseded' WHERE queue_id=?1 AND state='ready'",
        [&queue],
    )
    .db()?;
    // The suffix was integrated on top of this batch. Replaying the complete
    // chain as stale also handles a full window with no room to prepend members.
    let mut order = now - 2 * WINDOW_LIMIT as i64;
    for member in receipt.applied {
        super::require_changed(tx.execute(
            "UPDATE merge_queue_entries SET state='stale',batch_id=NULL,integration_commit=NULL,updated_at=?3
             WHERE id=?1 AND batch_id=?2 AND state='applied'",params![member.entry_id,batch,order],
        ).db()?,"Applied member")?;
        order += 1;
    }
    tx.execute("UPDATE merge_queue_entries SET state='stale',batch_id=NULL,updated_at=?2+integration_pos,
        integration_pos=NULL,integration_commit=NULL WHERE queue_id=?1 AND integration_pos IS NOT NULL",
        params![queue,order]).db()?;
    tx.execute(
        "UPDATE merge_queues SET green_commit=?2,head_commit=?2,verified_commit=?2,updated_at=?3
        WHERE id=?1",
        params![queue, base, now],
    )
    .db()?;
    fact(
        tx,
        &anchor,
        Kind::MergeBatchRolledBack,
        &format!("merge.batch_rolled_back:{batch}"),
        json!({"queueId":queue,"batchId":batch}),
    )?;
    Ok(())
}
