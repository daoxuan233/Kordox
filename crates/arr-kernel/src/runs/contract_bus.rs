//! Harvest facts are durable; the in-process bus only wakes observers after commit.
use std::{collections::HashSet, path::Path, sync::Arc, time::Duration};

use arr_kernel_api::{
    contracts::{
        ContractIndex, ContractIndexer, ContractInput, ContractLanguage, ContractNoticeSummary,
        FileStatus, CAP_CONTRACTS_INDEX,
    },
    exec::{ExecServices, SpawnSpec},
    AppError, Hook, HookCtx, HookOutcome, HookPoint, KernelEvent,
};
use rusqlite::{params, Transaction};
use serde_json::{json, Value};
use tokio::sync::Notify;

use super::{RunService, StepSpawn};
use crate::{
    aliases::model::AliasConfig,
    clock::now_utc_ms,
    ipc::dto::{RunTarget, TranscriptStream},
    kernel::{Kernel, MAX_HOOK_TIMEOUT},
    orchestrator::{
        events::KernelEventSink,
        merge_queue::{model::*, scheduler},
    },
    runner::contract::{EnvPlan, ProgramKind, RunProfile, RunnerSet},
    sandbox::{harvest_gate::changed_paths, violation, HarvestReport, SandboxSeed},
    storage::{
        repo::{
            contracts::{self, Harvest},
            merge_queue::{write, Sql},
        },
        Storage,
    },
};

#[derive(Clone, Default)]
pub(crate) struct Bindings {
    pub events: Option<KernelEventSink>,
    indexer: Option<Arc<dyn ContractIndexer>>,
    wake: Arc<Notify>,
    dispatch: Arc<tokio::sync::Mutex<()>>,
}

pub(crate) fn enqueue_gate(
    tx: &Transaction<'_>,
    run: &str,
    card: &str,
    attempt: u32,
) -> EnqueueGate {
    match contracts::gate_state(tx, run, card, attempt)
        .ok()
        .flatten()
        .as_deref()
    {
        Some("clean") => EnqueueGate::Open(GateBasis::Clean),
        Some("accepted_drift") => EnqueueGate::Open(GateBasis::AcceptedDrift),
        Some("bypassed") => EnqueueGate::Open(GateBasis::Bypassed),
        Some("drift") => EnqueueGate::Closed(GateReason::Drift),
        Some("superseded") => EnqueueGate::Closed(GateReason::Superseded),
        Some("stopped") => EnqueueGate::Closed(GateReason::Stopped),
        _ => EnqueueGate::Closed(GateReason::Missing),
    }
}

struct Notices(Storage);

pub(super) enum DispatchNotices {
    Empty,
    Rejected,
    Append(ContractNoticeSummary),
}

fn amendment(n: &ContractNoticeSummary) -> Value {
    json!({"contextAppend":{"kind":"contract_notice","noticeIds":n.notice_ids,"text":n.text}})
}

async fn pending(
    db: &Storage,
    run: &str,
    card: &str,
) -> Result<Option<ContractNoticeSummary>, AppError> {
    let (run, card) = (run.to_owned(), card.to_owned());
    db.read(move |c| contracts::summary(c, &run, &card)).await
}

#[async_trait::async_trait]
impl Hook for Notices {
    fn id(&self) -> &'static str {
        "kernel.contract-notices"
    }
    async fn call(&self, ctx: &mut HookCtx<'_>) -> Result<HookOutcome, AppError> {
        if let HookCtx::BeforeDispatch {
            run_id,
            task_card_id: Some(card),
            ..
        } = ctx
        {
            if let Some(summary) = pending(&self.0, run_id, card).await? {
                return Ok(HookOutcome::Amend(amendment(&summary)));
            }
        }
        Ok(HookOutcome::Continue)
    }
}

impl RunService {
    #[doc(hidden)]
    pub async fn dispatch_amend_for_test(
        &self,
        _: arr_kernel_api::TestOnly,
        db: &Storage,
        run: &str,
        step: &str,
        card: &str,
    ) -> Result<Option<ContractNoticeSummary>, AppError> {
        Ok(match self.before_dispatch(db, run, step, card).await? {
            DispatchNotices::Append(summary) => Some(summary),
            _ => None,
        })
    }

    #[doc(hidden)]
    pub async fn queue_contract_step_for_test(
        &self,
        _: arr_kernel_api::TestOnly,
        db: &Storage,
        config: Arc<AliasConfig>,
        runners: &RunnerSet,
        step: StepSpawn,
        id: String,
    ) -> Result<super::StepStarted, AppError> {
        let config = crate::policy::PolicyEngine::seat_config(db, &config).await?;
        let queued = self
            .queue_step(db, config, runners, step, Default::default(), None)
            .await?;
        let span = queued.started.span_id.clone();
        write(db,move|tx|{
            tx.execute("UPDATE orchestration_steps SET state='running',span_id=?1 WHERE id=?2 AND state='pending'",params![span,id]).db()?;
            Ok(())
        }).await?;
        Ok(queued.launch())
    }

    pub fn with_contracts(mut self, kernel: &Kernel, db: &Storage) -> Self {
        let hooks = Arc::make_mut(&mut self.hooks);
        hooks.contracts.indexer = kernel
            .capabilities()
            .get(CAP_CONTRACTS_INDEX)
            .and_then(|cap| cap.downcast_ref::<Arc<dyn ContractIndexer>>().cloned());
        hooks.register(
            HookPoint::BeforeDispatch,
            0,
            MAX_HOOK_TIMEOUT,
            Arc::new(Notices(db.clone())),
        );
        self
    }

    pub(crate) fn wake_contract_reconciler(&self) {
        self.hooks.contracts.wake.notify_one();
    }

    pub(super) async fn before_dispatch(
        &self,
        db: &Storage,
        run: &str,
        step: &str,
        card: &str,
    ) -> Result<DispatchNotices, AppError> {
        let result = self
            .hooks
            .run(
                HookCtx::BeforeDispatch {
                    run_id: run,
                    step_id: step,
                    task_card_id: Some(card),
                },
                HookOutcome::Continue,
            )
            .await;
        // Match the kernel-rendered text as well as ownership. Valid IDs alone
        // must never let a module smuggle arbitrary instructions into a prompt.
        let current = pending(db, run, card).await?;
        let expected = current.as_ref().map(amendment);
        let mut accepted = false;
        for proposal in result.amendments {
            if Some(&proposal) == expected.as_ref() {
                accepted = true;
            } else {
                tracing::warn!("Ignoring unverified contract notice amendment");
            }
        }
        Ok(match current {
            Some(summary) if accepted => DispatchNotices::Append(summary),
            Some(_) => DispatchNotices::Rejected,
            None => DispatchNotices::Empty,
        })
    }

    async fn publish_contract_event(&self, event: KernelEvent) {
        if let Some(sink) = &self.hooks.contracts.events {
            if let Err(error) = sink.publish(event).await {
                tracing::warn!(?error.code,"Contract Bus notification failed after commit");
            }
        } else {
            tracing::debug!("No kernel event sink for Contract Bus");
        }
    }
}

// Read immutable objects via the host process capability. No checkout, worktree
// files, textconv, external diff or replacement objects enter the index.
async fn git(exec: &ExecServices, root: &str, args: &[&str]) -> Result<Vec<u8>, AppError> {
    let failed = || violation("Contract Git read failed");
    let process = exec.process()?;
    let (program, kind) = process.resolve_program(Path::new("git"))?;
    if matches!(kind, ProgramKind::Bat | ProgramKind::Cmd) {
        return Err(failed());
    }
    let mut env = EnvPlan {
        inherit: true,
        remove: std::env::vars_os()
            .filter_map(|(k, _)| k.into_string().ok())
            .filter(|k| k.to_ascii_uppercase().starts_with("GIT_"))
            .collect(),
        set: Default::default(),
    };
    env.set.insert("GIT_NO_REPLACE_OBJECTS".into(), "1".into());
    env.set.insert("GIT_OPTIONAL_LOCKS".into(), "0".into());
    env.set.insert("GIT_NO_LAZY_FETCH".into(), "1".into());
    let mut spec = SpawnSpec::new(program, root.into(), env);
    spec.args = args.iter().copied().map(Into::into).collect();
    spec.timeout = Duration::from_secs(30);
    let mut child = process.spawn(spec).await?;
    let result = async {
        let mut lines = child.lines().ok_or_else(failed)?;
        let mut data = Vec::new();
        while let Some(line) = lines.recv().await {
            let line = line?;
            if line.stream == TranscriptStream::Stdout {
                if data.len() + line.bytes.len() > 16 * 1024 * 1024 {
                    return Err(failed());
                }
                data.extend(line.bytes);
            }
        }
        if child.wait().await?.code != Some(0) {
            return Err(failed());
        }
        Ok(data)
    }
    .await;
    if result.is_err() {
        child
            .kill_tree()
            .await
            .map_err(arr_kernel_api::exec::unconfirmed_tree)?;
    }
    result
}

async fn index(
    exec: &ExecServices,
    h: &Harvest,
    indexer: Arc<dyn ContractIndexer>,
) -> Result<(ContractIndex, HashSet<String>), AppError> {
    for sha in [&h.base, &h.head] {
        if !matches!(sha.len(), 40 | 64) || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(violation("Invalid harvested commit"));
        }
    }
    let raw = git(
        exec,
        &h.root,
        &[
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--name-status",
            "-z",
            &h.base,
            &h.head,
            "--",
        ],
    )
    .await?;
    let mut inputs = Vec::new();
    let mut total = 0;
    for (status, path) in changed_paths(&raw)? {
        let lang = match path.rsplit_once('.').map(|(_, ext)| ext) {
            Some("rs") => ContractLanguage::Rust,
            Some("ts" | "tsx" | "mts" | "cts") => ContractLanguage::TypeScript,
            Some("js" | "jsx" | "mjs" | "cjs") => ContractLanguage::JavaScript,
            Some("py" | "pyi") => ContractLanguage::Python,
            _ => continue,
        };
        let status = match status {
            b"A" => FileStatus::Added,
            b"D" => FileStatus::Deleted,
            b"M" => FileStatus::Modified,
            _ => FileStatus::TypeChanged,
        };
        let before = if status == FileStatus::Added {
            None
        } else {
            Some(
                git(
                    exec,
                    &h.root,
                    &["cat-file", "blob", &format!("{}:{path}", h.base)],
                )
                .await?,
            )
        };
        let after = if status == FileStatus::Deleted {
            None
        } else {
            Some(
                git(
                    exec,
                    &h.root,
                    &["cat-file", "blob", &format!("{}:{path}", h.head)],
                )
                .await?,
            )
        };
        total += before.iter().chain(&after).map(Vec::len).sum::<usize>();
        if total > 64 * 1024 * 1024 {
            return Err(violation("Contract input limit exceeded"));
        }
        inputs.push(ContractInput {
            lang,
            path: path.to_owned(),
            status,
            before,
            after,
        });
        if inputs.len() > 256 {
            break;
        }
    }
    let diff = git(
        exec,
        &h.root,
        &[
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--unified=0",
            &h.base,
            &h.head,
            "--",
        ],
    )
    .await?;
    tokio::task::spawn_blocking(move || {
        let mut added = HashSet::new();
        let mut in_hunk = false;
        for line in String::from_utf8_lossy(&diff).lines() {
            if line.starts_with("diff --git ") {
                in_hunk = false;
            }
            if line.starts_with("@@ ") {
                in_hunk = true;
            }
            if in_hunk {
                if let Some(code) = line.strip_prefix('+') {
                    added.extend(contracts::tokens(code).map(str::to_owned));
                }
            }
        }
        (indexer.index(&inputs), added)
    })
    .await
    .map_err(|_| violation("Contract indexer failed"))
}

async fn judge(runs: &RunService, db: &Storage, h: Harvest) -> Result<(), AppError> {
    let reason = if let Some(indexer) = runs.hooks.contracts.indexer.clone() {
        match index(&runs.sandbox.exec, &h, indexer).await {
            Ok((index, added)) => {
                // A storage failure is not an indexer failure. Leave the gate
                // unjudged so recovery retries the entire write transaction.
                let event = write(db, move |tx| contracts::record(tx, &h, index, added)).await?;
                if let Some(event) = event {
                    runs.publish_contract_event(event).await;
                }
                return Ok(());
            }
            Err(error) => {
                tracing::warn!(?error.code,card=%h.card,"Contract indexing failed");
                "index_failed"
            }
        }
    } else {
        tracing::debug!("contracts.index unavailable");
        "indexer_unavailable"
    };
    write(db, move |tx| {
        if contracts::gate_state(tx, &h.run, &h.card, h.attempt)
            .db()?
            .is_none()
        {
            contracts::gate(
                tx,
                &h.run,
                &h.card,
                h.attempt,
                "bypassed",
                Some(reason),
                None,
            )?;
        }
        Ok(())
    })
    .await
}

pub(super) async fn index_attempt(runs: &RunService, db: &Storage, report: &HarvestReport) {
    let key = (
        report.run_id.clone(),
        report.task_card_id.clone(),
        report.attempt,
    );
    if let Err(error) = runs.index_harvests(db, Some(key)).await {
        tracing::warn!(?error.code,"Committed harvest awaits Contract Bus recovery");
    }
}

fn reconcile_resolved(tx: &Transaction<'_>) -> Result<bool, AppError> {
    let mut stmt=tx.prepare("SELECT d.run_id,d.task_card_id,d.id,d.choice,json_extract(e.payload_json,'$.attempt')
        FROM decisions d JOIN run_events e ON e.run_id=d.run_id AND e.kind='contract.gate'
          AND json_extract(e.payload_json,'$.decisionId')=d.id AND json_extract(e.payload_json,'$.state')='drift'
        WHERE d.state='resolved' AND d.kind='contract_drift'
          AND EXISTS (SELECT 1 FROM contract_notices n WHERE n.decision_id=d.id AND n.status='drift')").db()?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, u32>(4)?,
            ))
        })
        .db()?
        .collect::<rusqlite::Result<Vec<_>>>()
        .db()?;
    let now = now_utc_ms();
    let mut requeued = false;
    for (run, card, id, choice, attempt) in rows {
        if contracts::gate_state(tx, &run, &card, attempt)
            .db()?
            .as_deref()
            != Some("drift")
        {
            continue;
        }
        let (state, status) = match choice.as_str() {
            "accept_drift" => ("accepted_drift", "dismissed"),
            "stop" => ("stopped", "dismissed"),
            "requeue_with_notice" => ("superseded", "pending"),
            _ => return Err(violation("Unexpected drift choice")),
        };
        contracts::gate(tx, &run, &card, attempt, state, None, Some(&id))?;
        tx.execute("UPDATE contract_notices SET status=?1,updated_at=?2 WHERE decision_id=?3 AND status='drift'",
            params![status,now,id]).db()?;
        if state == "superseded" {
            // record_outputs requires a real execution step for the new attempt.
            // Never reopen a completed step or reuse a previous attempt's span.
            let inserted=tx.execute("INSERT INTO orchestration_steps(id,run_id,seq,phase,kind,role,slot,round,
                    attempt,task_card_id,subject_step_id,state,output_json,created_at)
                SELECT ?1,s.run_id,(SELECT MAX(seq)+1 FROM orchestration_steps WHERE run_id=s.run_id),
                    s.phase,s.kind,s.role,s.slot,s.round,
                    1+MAX(s.attempt,COALESCE((SELECT MAX(attempt) FROM orchestration_steps
                        WHERE task_card_id=s.task_card_id AND kind='execution'),0),
                        COALESCE((SELECT MAX(attempt) FROM card_worktrees WHERE task_card_id=s.task_card_id),0)),
                    s.task_card_id,s.id,'pending',json_object('contractRequeue',?2),?3
                FROM orchestration_steps s WHERE s.run_id=?4 AND s.task_card_id=?5 AND s.kind='execution'
                    AND s.attempt=?6 ORDER BY seq DESC LIMIT 1",
                params![crate::ids::new_id(),id,now,run,card,attempt]).db()?;
            if inserted != 1 {
                return Err(violation("Missing drift execution step"));
            }
            requeued = true;
        }
    }
    Ok(requeued)
}

struct Requeue {
    run: String,
    card: String,
    step: String,
    attempt: u32,
    head: Option<String>,
    source: Option<String>,
}

pub(super) async fn bind_requeue(db: &Storage, step: &str, span: &str) -> Result<(), AppError> {
    let (step, span) = (step.to_owned(), span.to_owned());
    write(db,move |tx|{
        let changed=tx.execute("UPDATE orchestration_steps AS s SET state='running',span_id=?2,started_at=?3
            WHERE id=?1 AND state='pending' AND span_id IS NULL AND kind='execution'
              AND EXISTS(SELECT 1 FROM decisions d WHERE d.id=json_extract(s.output_json,'$.contractRequeue')
                AND d.run_id=s.run_id AND d.task_card_id=s.task_card_id AND d.state='resolved' AND d.choice='requeue_with_notice')",
            params![step,span,now_utc_ms()]).db()?;
        if changed!=1{return Err(violation("Requeue is not pending"));}
        Ok(())
    }).await
}

// Normal admission requires a live DAG owner. Only a new, decision-bound
// attempt can be admitted without one. A withheld requeue rolls back instead
// of parking the old DAG, consuming a weak grant or changing its pins.
pub(super) async fn admit_requeue(
    db: &Storage,
    span: crate::ipc::dto::SpanView,
    scope: String,
    gate: crate::storage::repo::spans::SandboxGate,
) -> Result<crate::storage::repo::spans::Admission, AppError> {
    use crate::{
        orchestrator::{
            budget,
            events::{capacity, Kind, Writer},
        },
        storage::repo::{
            quota_cooldowns,
            spans::{Admission, SandboxGate},
        },
    };
    use arr_kernel_api::sandbox::FsStrength;
    use sha2::{Digest, Sha256};
    let denied = crate::runner::denied;
    let registration = match gate {
        SandboxGate::Native => None,
        SandboxGate::Ticket(ticket)
            if ticket.attempt == span.id && ticket.fs >= FsStrength::Standard =>
        {
            Some(serde_json::to_string(&ticket).map_err(|_| denied())?)
        }
        SandboxGate::Remote(ticket)
            if !ticket.verifier
                && ticket.job_id == span.id
                && ticket.node_id == span.exec_node
                && ticket.fs >= FsStrength::Standard =>
        {
            Some(json!({"fs":ticket.fs,"remote":ticket,"phase":"registered"}).to_string())
        }
        _ => return Err(denied()),
    };
    let mut payload = json!({"span":span.id,"quota_scope":scope});
    if let Some(raw) = &registration {
        let mut value: Value = serde_json::from_str(raw).map_err(|_| denied())?;
        let mut summary = json!({
            "strength": if value["fs"]=="strong" {"Strong"} else {"Standard"}
        });
        let hash = if value["remote"].is_object() {
            summary["nodeId"] = json!(span.exec_node);
            summary["jobId"] = json!(span.id);
            value.as_object_mut().ok_or_else(denied)?.remove("phase");
            Sha256::digest(value.to_string())
        } else {
            Sha256::digest(raw)
        };
        summary["ticketSha256"] = json!(hex::encode(hash));
        payload["sandbox"] = summary;
    }
    let cleared = write(db, move |tx| {
        let step = span.step.as_ref().ok_or_else(denied)?;
        let run = &step.run_id;
        let eligible: bool = tx.query_row(
            "SELECT EXISTS(
            SELECT 1 FROM orchestration_steps s JOIN execution_spans e ON e.id=s.span_id
            JOIN orchestration_runs r ON r.id=s.run_id AND r.session_id=e.session_id AND r.turn_id=e.turn_id
            JOIN decisions d ON d.id=json_extract(s.output_json,'$.contractRequeue') AND d.run_id=r.id AND d.task_card_id=s.task_card_id
            JOIN card_worktrees w ON w.run_id=r.id AND w.task_card_id=s.task_card_id AND w.attempt=s.attempt
            WHERE r.id=?1 AND s.id=?2 AND e.id=?3 AND e.exec_node=?4 AND e.cli_model=?5
              AND s.state='running' AND e.state='queued' AND e.dispatched_at IS NULL
              AND NOT r.external_approval_only AND d.state='resolved' AND d.kind='contract_drift' AND d.choice='requeue_with_notice'
              AND r.write_isolation='git_worktree' AND w.state='executing' AND json_extract(w.integrity_json,'$.mode')='worktree'
              AND EXISTS(SELECT 1 FROM contract_notices n WHERE n.decision_id=d.id AND n.status='pending')
              AND EXISTS(SELECT 1 FROM run_events g WHERE g.run_id=r.id AND g.kind='contract.gate'
                AND json_extract(g.payload_json,'$.decisionId')=d.id AND json_extract(g.payload_json,'$.state')='superseded'))",
            params![run, step.step_id, span.id, span.exec_node, span.cli_model],
            |r| r.get(0),
        ).db()?;
        if !eligible || budget::gate(tx, run, &span.id, &span.cli_model)?.is_some() {
            return Err(denied());
        }
        let now = now_utc_ms();
        let cleared = quota_cooldowns::clear_probed(tx, &scope, now)?;
        if capacity::withheld(tx, run, &step.step_id, &span, &scope, now)? {
            return Err(denied());
        }
        tx.execute(
            "UPDATE execution_spans SET dispatched_at=?2,sandbox_json=?3,quota_scope=?4,rev=rev+1 WHERE id=?1",
            params![span.id, now, registration, scope],
        ).db()?;
        let writer = Writer::new(tx, run, now)?.ok_or_else(denied)?;
        writer.append(Kind::StepDispatched, payload, None)?;
        writer.checkpoint(false)?;
        Ok(cleared)
    }).await?;
    if cleared {
        capacity::notify();
    }
    Ok(Admission::Admitted)
}

fn pending_requeues(conn: &rusqlite::Connection) -> Result<Vec<Requeue>, AppError> {
    let mut stmt=conn.prepare("SELECT s.run_id,s.task_card_id,s.id,s.attempt,q.head_commit,old.span_id
        FROM orchestration_steps s JOIN orchestration_steps old ON s.subject_step_id=old.id
        JOIN orchestration_runs r ON r.id=s.run_id
        JOIN decisions d ON d.id=json_extract(s.output_json,'$.contractRequeue') AND d.run_id=r.id
            AND d.state='resolved' AND d.choice='requeue_with_notice' AND d.task_card_id=s.task_card_id
        LEFT JOIN merge_queues q ON q.project_id=r.project_id AND q.target_key='root' AND q.state<>'closed'
        WHERE s.kind='execution' AND s.state='pending' AND s.span_id IS NULL
          AND NOT r.external_approval_only AND r.write_isolation='git_worktree'").db()?;
    let rows = stmt
        .query_map([], |r| {
            Ok(Requeue {
                run: r.get(0)?,
                card: r.get(1)?,
                step: r.get(2)?,
                attempt: r.get(3)?,
                head: r.get(4)?,
                source: r.get(5)?,
            })
        })
        .db()?;
    rows.collect::<rusqlite::Result<_>>().db()
}

fn finish_requeues(tx: &Transaction<'_>) -> Result<Vec<KernelEvent>, AppError> {
    tx.execute("UPDATE orchestration_steps AS s SET state=CASE WHEN e.state='done' THEN 'done' ELSE 'failed' END,ended_at=e.ended_at
        FROM execution_spans e WHERE e.id=s.span_id AND s.state='running' AND e.state IN ('done','failed','interrupted')
          AND json_type(s.output_json,'$.contractRequeue')='text'",[]).db()?;
    // B12 scans actor-approved c.attempts. Standalone requeues have their own
    // receipts and must use the same transactional enqueue gate, not mutate c.
    let mut stmt=tx.prepare("SELECT s.run_id,s.task_card_id,s.attempt,w.id,w.base_sha,w.harvest_sha,p.id,p.root_path
        FROM orchestration_steps s JOIN card_worktrees w ON w.run_id=s.run_id AND w.task_card_id=s.task_card_id AND w.attempt=s.attempt
        JOIN orchestration_runs r ON r.id=s.run_id JOIN projects p ON p.id=r.project_id
        JOIN decisions d ON d.id=json_extract(s.output_json,'$.contractRequeue') AND d.run_id=r.id AND d.choice='requeue_with_notice'
        WHERE s.state='done' AND w.state='harvested' AND w.harvest_sha IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM merge_queue_entries e WHERE e.task_card_id=s.task_card_id AND e.attempt=s.attempt)").db()?;
    let requests = stmt
        .query_map([], |r| {
            Ok(EnqueueRequest {
                run_id: r.get(0)?,
                task_card_id: r.get(1)?,
                attempt: r.get(2)?,
                card_worktree_id: r.get(3)?,
                base_sha: r.get(4)?,
                harvest_sha: r.get(5)?,
                queue_target: QueueTarget {
                    project_id: r.get(6)?,
                    path: r.get(7)?,
                    worktree_id: None,
                },
                source: EntrySource::Requeue,
                supersedes_entry_id: None,
            })
        })
        .db()?
        .collect::<rusqlite::Result<Vec<_>>>()
        .db()?;
    let mut events = Vec::new();
    for req in requests {
        if let EnqueueOutcome::Inserted(event) = scheduler::enqueue(tx, req)? {
            events.push(event);
        }
    }
    Ok(events)
}

impl RunService {
    pub(super) async fn reconcile_drift(&self, db: &Storage) -> Result<(), AppError> {
        if write(db, reconcile_resolved).await? {
            self.wake_contract_reconciler();
        }
        Ok(())
    }

    async fn index_harvests(
        &self,
        db: &Storage,
        key: Option<(String, String, u32)>,
    ) -> Result<(), AppError> {
        self.reconcile_drift(db).await?;
        let single = key.is_some();
        let harvests = db.read(move |conn| contracts::unjudged(conn, key)).await?;
        let mut first_error = None;
        for h in harvests {
            if single {
                return judge(self, db, h).await;
            }
            let (card, attempt) = (h.card.clone(), h.attempt);
            if let Err(error) = judge(self, db, h).await {
                tracing::warn!(?error.code, %card, attempt, "Contract harvest deferred for retry");
                first_error.get_or_insert(error);
            }
        }
        first_error.map_or(Ok(()), Err)
    }

    pub async fn recover_contracts(&self, db: &Storage) -> Result<(), AppError> {
        // A failed harvest stays gated, but independent requeues can still finish.
        let indexed = self.index_harvests(db, None).await;
        for event in write(db, finish_requeues).await? {
            self.publish_contract_event(event).await;
        }
        indexed
    }

    async fn redispatch(
        &self,
        db: &Storage,
        config: Arc<AliasConfig>,
        runners: &RunnerSet,
        item: Requeue,
    ) -> Result<(), AppError> {
        let run = db.get_run_view(&item.run).await?;
        let step = run
            .steps
            .iter()
            .find(|s| s.id == item.step)
            .ok_or_else(|| violation("Missing retry step"))?;
        let card = run
            .task_cards
            .iter()
            .find(|c| c.id == item.card)
            .ok_or_else(|| violation("Missing retry card"))?;
        let source = match item.source {
            Some(id) => Some(
                db.get_span(&id)
                    .await?
                    .ok_or_else(|| violation("Missing original span"))?
                    .view,
            ),
            None => None,
        };
        let project_root = super::project_root(db, &run).await?;
        let queue_head = match item.head.filter(|v| !v.is_empty()) {
            Some(head) => head,
            None => {
                let head = git(
                    &self.sandbox.exec,
                    super::service::path_text(&project_root)?,
                    &["rev-parse", "--verify", "HEAD^{commit}"],
                )
                .await?;
                String::from_utf8(head)
                    .map_err(|_| violation("Invalid project HEAD"))?
                    .trim()
                    .to_owned()
            }
        };
        let spawn = StepSpawn {
            output_schema: None,
            turn_id: run.turn_id,
            parent_span_id: source.as_ref().map(|s| s.id.clone()),
            target: RunTarget {
                role: step.role,
                alias: source.as_ref().map(|s| s.model_alias.clone()),
                effort: source.as_ref().map(|s| s.effort).or(card.effort_hint),
                node: source.as_ref().map(|s| s.exec_node.clone()),
            },
            prompt: format!(
                "{}: {}\n{}\nAcceptance:\n{}",
                card.card_key,
                card.title,
                card.goal,
                card.acceptance.join("\n")
            ),
            refs: card.write_scope.clone(),
            profile: RunProfile::SandboxWrite,
            seed: Some(SandboxSeed {
                project_root,
                run_id: run.id,
                card_key: card.card_key.clone(),
                write_scope: card.write_scope.clone(),
                base_head: Some(queue_head),
                attempt: item.attempt,
            }),
        };
        let started = self.start_step(db, config, runners, spawn).await?;
        let wake = self.hooks.contracts.wake.clone();
        tokio::spawn(async move {
            let _ = started.done.await;
            wake.notify_one();
        });
        Ok(())
    }

    pub async fn reconcile_contracts(
        &self,
        db: &Storage,
        config: Arc<AliasConfig>,
        runners: &RunnerSet,
    ) -> Result<(), AppError> {
        let _serial = self.hooks.contracts.dispatch.lock().await;
        let recovered = self.recover_contracts(db).await;
        for item in db.read(pending_requeues).await? {
            self.redispatch(db, config.clone(), runners, item).await?;
        }
        recovered
    }

    pub fn with_contract_recovery(
        self,
        db: Storage,
        aliases: Arc<crate::aliases::ModelAliasRegistry>,
        runners: RunnerSet,
    ) -> Self {
        if let Some(sink) = self.hooks.contracts.events.clone() {
            let runs = self.clone();
            sink.runtime.clone().spawn(async move {
                // Tauri installs the kernel after constructing the service.
                while sink
                    .subscribe(arr_kernel_api::TopicPattern::new("*"))
                    .await
                    .is_err()
                {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                loop {
                    let result = match aliases.config() {
                        Ok(config) => runs.reconcile_contracts(&db, config, &runners).await,
                        Err(_) => runs.recover_contracts(&db).await,
                    };
                    if let Err(error) = result {
                        tracing::warn!(?error.code,"Contract reconciliation deferred");
                    }
                    tokio::select! {
                        _=runs.hooks.contracts.wake.notified()=>{},
                        _=tokio::time::sleep(Duration::from_secs(60))=>{},
                    }
                }
            });
        }
        self
    }
}
