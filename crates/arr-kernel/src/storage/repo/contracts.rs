use std::collections::HashSet;

use arr_kernel_api::{
    contracts::{ContractDelta, ContractIndex, Coverage, SymbolChange},
    AppError, KernelEvent,
};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde_json::json;

use super::{
    decisions::{self, DecisionWrite, NewDecision},
    encode_tag,
    merge_queue::{fact, Sql},
    read_json,
};
use crate::{
    clock::now_utc_ms,
    ids::new_id,
    ipc::dto::{DecisionChoiceKind, DecisionKind, DecisionOption},
    orchestrator::events::Kind,
};

#[derive(Debug, PartialEq, Eq)]
pub struct PendingNotice {
    pub id: String,
    pub delta_id: String,
    pub reason: String,
}

pub fn pending_for_card(conn: &Connection, card_id: &str) -> rusqlite::Result<Vec<PendingNotice>> {
    let mut stmt = conn.prepare(
        "SELECT id, delta_id, reason FROM contract_notices
         WHERE target_task_card_id = ?1 AND status = 'pending' ORDER BY created_at, id",
    )?;
    let rows = stmt.query_map([card_id], |row| {
        Ok(PendingNotice {
            id: row.get(0)?,
            delta_id: row.get(1)?,
            reason: row.get(2)?,
        })
    })?;
    rows.collect()
}

pub fn gate_state(
    conn: &Connection,
    run: &str,
    card: &str,
    attempt: u32,
) -> rusqlite::Result<Option<String>> {
    conn.query_row(
        "SELECT json_extract(payload_json,'$.state') FROM run_events
        WHERE run_id=?1 AND kind='contract.gate' AND json_extract(payload_json,'$.taskCardId')=?2
        AND json_extract(payload_json,'$.attempt')=?3 ORDER BY seq DESC LIMIT 1",
        params![run, card, attempt],
        |r| r.get(0),
    )
    .optional()
}

#[doc(hidden)]
pub fn enqueue_for_test(
    _: arr_kernel_api::TestOnly,
    tx: &Transaction<'_>,
    card: &str,
) -> Result<bool, AppError> {
    use crate::orchestrator::merge_queue::{model::EnqueueOutcome, scheduler};
    let request = super::merge_queue::candidates(tx)?
        .into_iter()
        .find(|q| q.task_card_id == card)
        .ok_or_else(|| crate::sandbox::violation("Missing test queue candidate"))?;
    Ok(matches!(
        scheduler::enqueue(tx, request)?,
        EnqueueOutcome::Inserted(_)
    ))
}

#[derive(Clone)]
pub(crate) struct Harvest {
    pub run: String,
    pub card: String,
    pub attempt: u32,
    pub project: String,
    pub root: String,
    pub base: String,
    pub head: String,
    key: String,
}

pub(crate) fn unjudged(
    conn: &Connection,
    only: Option<(String, String, u32)>,
) -> Result<Vec<Harvest>, AppError> {
    let mut stmt=conn.prepare("SELECT r.id,c.id,w.attempt,r.project_id,p.root_path,w.base_sha,w.harvest_sha,c.card_key
        FROM card_worktrees w JOIN task_cards c ON c.id=w.task_card_id AND c.run_id=w.run_id
        JOIN orchestration_runs r ON r.id=w.run_id JOIN projects p ON p.id=r.project_id
        WHERE r.write_isolation='git_worktree' AND r.event_authority<>'none'
          AND w.harvest_sha IS NOT NULL AND w.state IN ('harvested','merged_to_run')
          AND COALESCE(json_extract(w.integrity_json,'$.mode'),'worktree')='worktree'
          AND (?1 IS NULL OR (r.id=?1 AND c.id=?2 AND w.attempt=?3))
          AND NOT EXISTS(SELECT 1 FROM run_events e WHERE e.run_id=r.id AND e.kind='contract.gate'
            AND json_extract(e.payload_json,'$.taskCardId')=c.id AND json_extract(e.payload_json,'$.attempt')=w.attempt)
          ORDER BY w.updated_at,w.rowid").db()?;
    let rows = stmt
        .query_map(
            params![
                only.as_ref().map(|v| &v.0),
                only.as_ref().map(|v| &v.1),
                only.as_ref().map(|v| v.2)
            ],
            |r| {
                Ok(Harvest {
                    run: r.get(0)?,
                    card: r.get(1)?,
                    attempt: r.get(2)?,
                    project: r.get(3)?,
                    root: r.get(4)?,
                    base: r.get(5)?,
                    head: r.get(6)?,
                    key: r.get(7)?,
                })
            },
        )
        .db()?;
    rows.collect::<rusqlite::Result<_>>().db()
}

pub(crate) fn gate(
    tx: &Transaction<'_>,
    run: &str,
    card: &str,
    attempt: u32,
    state: &str,
    reason: Option<&str>,
    decision: Option<&str>,
) -> Result<(), AppError> {
    let mut payload = json!({"taskCardId":card,"attempt":attempt,"state":state});
    if let Some(id) = decision {
        payload["decisionId"] = json!(id);
    }
    if let Some(reason) = reason {
        payload["reason"] = json!(reason);
    }
    fact(
        tx,
        run,
        Kind::ContractGate,
        &format!("contract.gate:{card}:{attempt}:{state}"),
        payload,
    )?;
    Ok(())
}

pub(crate) fn summary(
    conn: &Connection,
    run: &str,
    card: &str,
) -> Result<Option<arr_kernel_api::contracts::ContractNoticeSummary>, AppError> {
    let mut stmt = conn
        .prepare(
            "SELECT n.id,d.change,d.symbol,d.signature_after FROM contract_notices n
        JOIN contract_deltas d ON n.delta_id=d.id
        WHERE n.target_run_id=?1 AND n.target_task_card_id=?2 AND n.status='pending'
        ORDER BY n.decision_id IS NULL,n.created_at,n.id",
        )
        .db()?;
    let rows = stmt
        .query_map(params![run, card], |r| {
            let change: String = r.get(1)?;
            let symbol: String = r.get(2)?;
            let signature: Option<String> = r.get(3)?;
            Ok((
                r.get::<_, String>(0)?,
                format!("{change} {symbol} {}\n", signature.unwrap_or_default())
                    .replace('<', "&lt;")
                    .replace('>', "&gt;"),
            ))
        })
        .db()?;
    let mut notice_ids = Vec::new();
    let mut text = String::new();
    let mut omitted = 0;
    for row in rows {
        let (id, line) = row.db()?;
        if text.len() + line.len() > 4096 - 48 {
            omitted += 1;
        } else {
            text.push_str(&line);
            notice_ids.push(id);
        }
    }
    if omitted > 0 {
        text.push_str(&format!("({omitted} notices omitted)"));
    }
    Ok((!notice_ids.is_empty())
        .then_some(arr_kernel_api::contracts::ContractNoticeSummary { notice_ids, text }))
}

pub(crate) fn deliver(
    tx: &Transaction<'_>,
    run: &str,
    span: &str,
    now: i64,
) -> Result<(), AppError> {
    // Line zero is produced by Job, before any provider output. Only a committed
    // StepDispatched may consume that exact prompt's notice set.
    let binding:Option<(String,Option<String>)>=tx.query_row(
        "SELECT s.task_card_id, CASE WHEN json_valid(t.line) THEN json_extract(t.line,'$.contractNoticeIds') END
         FROM orchestration_steps s JOIN agent_transcripts t ON t.span_id=s.span_id AND t.seq=0 AND t.stream='meta'
         WHERE s.span_id=?1 AND s.run_id=?2 AND s.kind='execution' AND s.task_card_id IS NOT NULL",
         params![span,run],|r| Ok((r.get(0)?,r.get(1)?))).optional().db()?;
    let Some((card, Some(ids))) = binding else {
        return Ok(());
    };
    let count = tx
        .execute(
            "UPDATE contract_notices SET status='delivered',delivered_span_id=?1,updated_at=?2
            WHERE target_run_id=?3 AND target_task_card_id=?4 AND status='pending'
            AND id IN (SELECT value FROM json_each(?5))",
            params![span, now, run, card, ids],
        )
        .db()?;
    let expected: i64 = tx
        .query_row("SELECT json_array_length(?1)", [ids], |r| r.get(0))
        .db()?;
    if count as i64 != expected {
        return Err(crate::sandbox::violation(
            "Contract notices changed before admission",
        ));
    }
    // A producer may have committed after prompt preparation but before admission.
    tx.execute(
        "UPDATE contract_notices SET status='stale',updated_at=?3
        WHERE target_run_id=?1 AND target_task_card_id=?2 AND status='pending'",
        params![run, card, now],
    )
    .db()?;
    Ok(())
}

pub(crate) fn tokens(text: &str) -> impl Iterator<Item = &str> {
    text.split(|c: char| !c.is_alphanumeric() && !matches!(c, '_' | '$'))
        .filter(|s| !s.is_empty())
}

fn name(symbol: &str) -> &str {
    symbol.rsplit(['#', ':', '.']).next().unwrap_or_default()
}

fn directory(path: &str) -> Option<String> {
    let path = path.replace('\\', "/");
    if path.starts_with('/') || path.contains(':') {
        return None;
    }
    let mut parts = Vec::new();
    for part in path.split('/') {
        match part {
            "." | "" => continue,
            ".." => {
                parts.pop()?;
            }
            v => parts.push(v),
        }
    }
    if !path.ends_with('/') {
        parts.pop()?;
    }
    let dir = parts.join("/");
    Some(if cfg!(any(windows, target_os = "macos")) {
        dir.to_lowercase()
    } else {
        dir
    })
}

struct Consumer {
    run: String,
    card: String,
    depends: bool,
    dispatched: bool,
    dirs: HashSet<String>,
    mentions: HashSet<String>,
}

fn consumers(tx: &Transaction<'_>, h: &Harvest) -> Result<Vec<Consumer>, AppError> {
    let mut stmt=tx.prepare("SELECT c.run_id,c.id,c.depends_on_json,c.write_scope_json,c.goal,c.acceptance_json,
        EXISTS(SELECT 1 FROM orchestration_steps s JOIN execution_spans e ON e.id=s.span_id
            WHERE s.task_card_id=c.id AND s.kind='execution' AND e.dispatched_at IS NOT NULL)
        FROM task_cards c JOIN orchestration_runs r ON c.run_id=r.id
        WHERE r.project_id=?1 AND c.id<>?2
        AND NOT EXISTS(SELECT 1 FROM card_worktrees w WHERE w.task_card_id=c.id AND w.harvest_sha IS NOT NULL)
        AND NOT EXISTS(SELECT 1 FROM run_events e WHERE e.run_id=c.run_id AND e.kind='harvest.recorded'
            AND json_extract(e.payload_json,'$.taskCardId')=c.id)").db()?;
    let rows = stmt
        .query_map(params![h.project, h.card], |r| {
            let run: String = r.get(0)?;
            let deps: Vec<String> = read_json(r, 2)?;
            let scopes: Vec<String> = read_json(r, 3)?;
            let mut prose: Vec<String> = read_json(r, 5)?;
            prose.push(r.get(4)?);
            Ok(Consumer {
                depends: deps.contains(&h.card) || (run == h.run && deps.contains(&h.key)),
                run,
                card: r.get(1)?,
                dispatched: r.get(6)?,
                dirs: scopes.iter().filter_map(|p| directory(p)).collect(),
                mentions: prose
                    .iter()
                    .flat_map(|s| tokens(s).map(str::to_owned))
                    .collect(),
            })
        })
        .db()?;
    rows.collect::<rusqlite::Result<_>>().db()
}

fn change_fields(change: &SymbolChange) -> (&'static str, Option<&str>, Option<&str>) {
    match change {
        SymbolChange::Added { after_sha256 } => ("added", None, Some(after_sha256)),
        SymbolChange::Removed { before_sha256 } => ("removed", Some(before_sha256), None),
        SymbolChange::Changed {
            before_sha256,
            after_sha256,
        } => ("changed", Some(before_sha256), Some(after_sha256)),
    }
}

fn valid_deltas<'a>(h: &Harvest, deltas: &'a [ContractDelta]) -> Vec<&'a ContractDelta> {
    let mut symbols = HashSet::new();
    let valid_sha = |s: &str| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit());
    deltas
        .iter()
        .filter(|d| {
            let (_, before, after) = change_fields(&d.change);
            let reason = if !(1..=512).contains(&d.path.len())
                || d.path.starts_with('/')
                || d.path.contains("..")
            {
                "invalid path"
            } else if !(1..=512).contains(&d.symbol.len()) {
                "invalid symbol length"
            } else if !before.is_none_or(valid_sha) {
                "invalid before_sha256"
            } else if !after.is_none_or(valid_sha) {
                "invalid after_sha256"
            } else if !symbols.insert(d.symbol.as_str()) {
                "duplicate symbol"
            } else {
                return true;
            };
            tracing::warn!(card = %h.card, attempt = h.attempt, reason, "Skipping contract delta");
            false
        })
        .collect()
}

fn bounded_signature(signature: &str) -> &str {
    &signature[..signature.floor_char_boundary(1024)]
}

fn insert_delta(
    tx: &Transaction<'_>,
    h: &Harvest,
    d: &ContractDelta,
    coverage: Coverage,
    targets: &[Consumer],
    now: i64,
) -> Result<u32, AppError> {
    let (change, before, after) = change_fields(&d.change);
    let signature = d.signature_after.as_deref().map(bounded_signature);
    let id = new_id();
    tx.execute("INSERT INTO contract_deltas(id,project_id,run_id,task_card_id,attempt,base_sha,harvest_sha,
        lang,path,symbol,kind,change,before_sha256,after_sha256,signature_after,coverage,created_at)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17)",
        params![id,h.project,h.run,h.card,h.attempt,h.base,h.head,encode_tag(d.lang)?,d.path,d.symbol,
        encode_tag(d.kind)?,change,before,after,signature,encode_tag(coverage)?,now]).db()?;
    let dir = directory(&d.path);
    let mut count = 0;
    for c in targets {
        let reason = if c.depends {
            "depends_on"
        } else if dir.as_ref().is_some_and(|dir| c.dirs.contains(dir)) {
            "write_scope"
        } else if c.mentions.contains(name(&d.symbol)) {
            "mention"
        } else {
            continue;
        };
        tx.execute("INSERT INTO contract_notices(id,delta_id,target_run_id,target_task_card_id,reason,status,created_at,updated_at)
            VALUES(?1,?2,?3,?4,?5,?6,?7,?7)",params![new_id(),id,c.run,c.card,reason,
            if c.dispatched {"stale"} else {"pending"},now]).db()?;
        count += 1;
    }
    Ok(count)
}

fn drift(
    tx: &Transaction<'_>,
    h: &Harvest,
    added: &HashSet<String>,
    now: i64,
) -> Result<Option<String>, AppError> {
    let mut stmt=tx.prepare("SELECT n.id,d.symbol FROM contract_notices n JOIN contract_deltas d ON d.id=n.delta_id
        WHERE n.target_run_id=?1 AND n.target_task_card_id=?2 AND n.status='stale' AND d.change IN ('removed','changed')").db()?;
    let rows = stmt
        .query_map(params![h.run, h.card], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .db()?;
    let mut notices = Vec::new();
    for row in rows {
        let (id, symbol) = row.db()?;
        if added.contains(name(&symbol)) {
            notices.push(id);
        }
    }
    if notices.is_empty() {
        return Ok(None);
    }
    let id = new_id();
    use DecisionChoiceKind::*;
    let options = [
        (RequeueWithNotice, "Requeue with notice"),
        (AcceptDrift, "Accept drift"),
        (Stop, "Stop"),
    ]
    .into_iter()
    .map(|(choice, label)| DecisionOption {
        choice,
        label: label.into(),
        recommended: choice == RequeueWithNotice,
        requires_confirm: false,
        disabled_reason: None,
    })
    .collect();
    decisions::write(
        tx,
        &h.run,
        vec![DecisionWrite::Insert(NewDecision {
            id: id.clone(),
            kind: DecisionKind::ContractDrift,
            task_card_id: Some(h.card.clone()),
            step_id: None,
            anchor_span_id: None,
            title: "Contract drift".into(),
            context: json!({"attempt":h.attempt,"noticeIds":notices}).to_string(),
            options,
        })],
        now,
    )?;
    tx.execute(
        "UPDATE contract_notices SET status='drift',decision_id=?1,updated_at=?2
        WHERE id IN (SELECT value FROM json_each(?3))",
        params![id, now, json!(notices).to_string()],
    )
    .db()?;
    Ok(Some(id))
}

pub(crate) fn record(
    tx: &Transaction<'_>,
    h: &Harvest,
    index: ContractIndex,
    added: HashSet<String>,
) -> Result<Option<KernelEvent>, AppError> {
    if gate_state(tx, &h.run, &h.card, h.attempt).db()?.is_some() {
        return Ok(None);
    }
    let now = now_utc_ms();
    // Decide coverage before the first insert so every row agrees with the event.
    let valid = valid_deltas(h, &index.deltas);
    let coverage = if valid.len() == index.deltas.len() {
        index.coverage
    } else {
        Coverage::Partial
    };
    let deltas = valid.len() as u32;
    let mut notices = 0;
    if deltas > 0 {
        let targets = consumers(tx, h)?;
        for delta in valid {
            notices += insert_delta(tx, h, delta, coverage, &targets, now)?;
        }
        tx.execute("UPDATE merge_queues SET contract_epoch=contract_epoch+1 WHERE project_id=?1 AND state<>'closed'",[&h.project]).db()?;
    }
    let epoch:i64=tx.query_row("SELECT COALESCE(MAX(contract_epoch),0) FROM merge_queues WHERE project_id=?1 AND state<>'closed'",[&h.project],|r| r.get(0)).db()?;
    fact(
        tx,
        &h.run,
        Kind::ContractDelta,
        &format!("contract.delta:{}:{}", h.card, h.attempt),
        json!({"taskCardId":h.card,"attempt":h.attempt,"deltas":deltas,"notices":notices,"coverage":coverage,"contractEpoch":epoch}),
    )?;
    let decision = drift(tx, h, &added, now)?;
    gate(
        tx,
        &h.run,
        &h.card,
        h.attempt,
        if decision.is_some() { "drift" } else { "clean" },
        None,
        decision.as_deref(),
    )?;
    Ok(Some(KernelEvent::ContractDeltaRecorded {
        run_id: h.run.clone(),
        task_card_id: h.card.clone(),
        attempt: h.attempt,
        deltas,
        notices,
    }))
}
