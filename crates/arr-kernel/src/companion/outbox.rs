use arr_ccp::wire::{InboxEvent, RpcVersion, ServerNotification};
use arr_kernel_api::{EventBus, KernelEvent, TopicPattern};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};

use super::{invalid, Clock};
use crate::{
    error::AppError,
    ipc::dto::{DecisionChoiceKind as Choice, DecisionKind, DecisionOption},
    orchestrator::budget::{self, Dimension},
    pricing::NANOS_PER_MICRO,
    storage::{
        repo::{approval_audit::db_error, companion_devices, companion_outbox as rows},
        Storage,
    },
};

pub struct OutboxRow {
    kind: String,
    lookup: &'static str,
    id: String,
    summary: Value,
}

pub fn project_event(event: &KernelEvent) -> Option<OutboxRow> {
    use KernelEvent::*;

    let mut summary = json!({});
    let run = "SELECT id FROM orchestration_runs WHERE id=?1";
    let (kind, lookup, id) = match event {
        RunStarted { run_id } => ("run.state", run, run_id.as_str()),
        StepDispatched { step_id, .. } | StepFinished { step_id, .. } => (
            "run.state",
            "SELECT run_id FROM orchestration_steps WHERE id=?1",
            step_id.as_str(),
        ),
        DecisionOpened { decision_id } | DecisionResolved { decision_id } => {
            summary["decisionId"] = json!(decision_id);
            let kind = if matches!(event, DecisionOpened { .. }) {
                "decision.pending"
            } else {
                "decision.resolved"
            };
            (
                kind,
                "SELECT run_id FROM decisions WHERE id=?1",
                decision_id.as_str(),
            )
        }
        SandboxMerged { merge_id } => {
            summary["mergeId"] = json!(merge_id);
            (
                "merge.applied",
                "SELECT run_id FROM sandbox_merges WHERE id=?1",
                merge_id.as_str(),
            )
        }
        // Only the producer's transaction may project these facts (INV-M4-11).
        MergeEntryQueued { .. }
        | MergeEntryVerified { .. }
        | MergeConflictLocated { .. }
        | MergeBatchReady { .. }
        | EvidenceSealed { .. }
        | ContractDeltaRecorded { .. }
        | RaceScored { .. }
        | RaceReportReady { .. }
        | MemoryCandidatesProposed { .. } => return None,
        Extension { kind, payload, .. } => {
            if !matches!(
                kind.as_str(),
                "run.state"
                    | "decision.pending"
                    | "decision.resolved"
                    | "merge.ready"
                    | "merge.applied"
                    | "merge.rolled_back"
                    | "verify.result"
                    | "budget.warn"
                    | "budget.exceeded"
                    | "device.updated"
            ) {
                return None;
            }
            if kind != "merge.ready" {
                for field in ["title", "summary", "state"] {
                    if let Some(text) = payload[field].as_str() {
                        summary[field] = json!(text);
                    }
                }
            }
            (kind.as_str(), run, payload["runId"].as_str()?)
        }
        AuditAppended { .. } => return None,
    };
    Some(OutboxRow {
        kind: kind.into(),
        lookup,
        id: id.into(),
        summary,
    })
}

// Only project typed choices. Labels, context, notes and disabled reasons can
// contain arbitrary project text and must never cross this boundary.
pub(crate) fn decision_fields(
    conn: &Connection,
    run: &str,
    id: &str,
    summary: &mut Value,
) -> Result<(), AppError> {
    let row = conn
        .query_row(
            "SELECT d.kind, d.rev, d.options_json, d.state FROM decisions d
         JOIN orchestration_runs r ON r.id=d.run_id
         WHERE d.id=?1 AND d.run_id=?2 AND d.state IN ('pending','resolved')
           AND NOT r.external_approval_only AND NOT EXISTS (
             SELECT 1 FROM decisions q JOIN execution_spans e ON e.id=q.anchor_span_id
             WHERE q.run_id=r.id AND (q.id=d.id OR q.state='pending' OR q.queued=1)
               AND e.external_approval_only)",
            [id, run],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            },
        )
        .optional()
        .map_err(db_error)?;
    let Some((kind, rev, options, state)) = row else {
        return Ok(());
    };
    let kind: DecisionKind = serde_json::from_value(json!(kind)).map_err(|_| invalid())?;
    let options: Vec<DecisionOption> = serde_json::from_str(&options).map_err(|_| invalid())?;
    summary["decisionId"] = json!(id);
    summary["kind"] = json!(kind);
    summary["state"] = json!(state);
    summary["rev"] = json!(rev);
    summary["options"] = Value::Array(
        options
            .into_iter()
            .filter(|o| {
                o.disabled_reason.is_none()
                    && !matches!(
                        o.choice,
                        Choice::TrustAndRun | Choice::ConfirmSeat | Choice::AcceptFindings
                    )
            })
            .take(8)
            .map(|o| json!({"id":o.choice,"title":o.choice,"recommended":o.recommended}))
            .collect(),
    );
    if kind == DecisionKind::BudgetExceeded {
        summary["opens"] = json!("budget");
        summary["tier"] = json!("t2");
        summary["maxTokens"] = json!(conn.query_row(
            "SELECT json_extract(budget_json,'$.maxTokens') FROM orchestration_runs WHERE id=?1",
            [run], |r|r.get::<_,Option<i64>>(0)).map_err(db_error)?);
        summary["consumedTokens"] = json!(crate::orchestrator::budget::consumed(conn, run)?);
    }
    Ok(())
}

fn budget_dims(value: &Value) -> Option<Vec<Dimension>> {
    let items = value.as_array()?;
    Some(
        [("tokens", Dimension::Tokens), ("cost", Dimension::Cost)]
            .into_iter()
            .filter_map(|(name, dim)| items.iter().any(|item| item == name).then_some(dim))
            .collect(),
    )
}

pub(crate) fn budget_summary(
    conn: &Connection,
    run: &str,
    kind: &str,
    payload: &Value,
) -> Result<String, AppError> {
    let state = budget::load(conn, run)?;
    let mut summary = json!({"opens":"budget"});
    let mut blocked = budget_dims(&payload["exceededDims"]);
    if kind == "budget.exceeded" {
        let pending = conn
            .query_row(
                "SELECT id, context_json FROM decisions
             WHERE run_id=?1 AND kind='budget_exceeded' AND state='pending'",
                [run],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(db_error)?;
        if let Some((id, context)) = pending {
            decision_fields(conn, run, &id, &mut summary)?;
            if blocked.is_none() && summary.get("decisionId").is_some() {
                let context: Value = serde_json::from_str(&context).map_err(|_| invalid())?;
                blocked = budget_dims(&context["exceededDims"]);
            }
        }
        if blocked.is_none() {
            blocked = state.as_ref().map(|state| state.exceeded_dims());
        }
        summary["exceededDims"] = json!(blocked.as_deref().unwrap_or_default());
    }

    let dims = budget_dims(&payload["dims"])
        .or_else(|| blocked.filter(|dims| !dims.is_empty()))
        .unwrap_or_else(|| vec![Dimension::Tokens]); // Legacy events were token-only.
    let consumed = payload["consumedTokens"]
        .as_u64()
        .or_else(|| payload["consumed"].as_u64())
        .or_else(|| payload["used"]["tokens"].as_u64())
        .or_else(|| state.as_ref().map(|state| state.used.tokens))
        .ok_or_else(invalid)?;
    let max_tokens = match &state {
        Some(state) => (!state.unlimited(Dimension::Tokens)).then_some(state.limits.max_tokens),
        None => payload["maxTokens"]
            .as_u64()
            .or_else(|| payload["limits"]["maxTokens"].as_u64()),
    };
    let cost_unknown = state.as_ref().is_some_and(|state| state.used.cost_unknown)
        || payload["used"]["costUnknown"] == true
        || payload["reason"] == "cost_unknown";
    let cost_nanos = payload["used"]["costNanos"]
        .as_u64()
        .or_else(|| state.as_ref().map(|state| state.used.cost_nanos))
        .unwrap_or_default();
    let max_cost = state
        .as_ref()
        .map(|state| state.limits.max_cost_micros)
        .or_else(|| payload["limits"]["maxCostMicros"].as_u64())
        .unwrap_or_default();

    summary["dims"] = json!(dims);
    summary["consumed"] = json!(consumed);
    summary["consumedTokens"] = json!(consumed);
    summary["maxTokens"] = json!(max_tokens);
    summary["costUnknown"] = json!(cost_unknown);
    if cost_nanos != 0 || max_cost != 0 || cost_unknown || dims.contains(&Dimension::Cost) {
        summary["consumedCostMicroUsd"] = json!(cost_nanos / NANOS_PER_MICRO);
        summary["maxCostMicroUsd"] = json!(max_cost);
    }
    bounded(summary, kind, run)
}

fn merge_ready_fields(conn: &Connection, run: &str, summary: &mut Value) -> Result<(), AppError> {
    // The run worktree can be discarded, but it is not necessarily the merge destination.
    let target = conn
        .query_row(
            "SELECT o.task_card_id, o.attempt, w.run_id
             FROM sandbox_outputs o JOIN orchestration_runs r ON r.id=o.run_id
             LEFT JOIN project_worktrees w ON w.run_id=o.run_id AND w.discarded_at IS NULL
             WHERE o.run_id=?1 AND NOT r.external_approval_only
               AND NOT EXISTS (SELECT 1 FROM sandbox_merges m
                 WHERE m.task_card_id=o.task_card_id AND m.attempt=o.attempt AND m.state='applied')
             ORDER BY o.created_at DESC, o.id DESC LIMIT 1",
            [run],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, u32>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            },
        )
        .optional()
        .map_err(db_error)?;
    if let Some((card, attempt, worktree)) = target {
        summary["taskCardId"] = json!(card);
        summary["attempt"] = json!(attempt);
        if let Some(id) = worktree {
            summary["worktreeId"] = json!(id);
        }
    }
    Ok(())
}

pub(crate) fn bounded(mut summary: Value, kind: &str, run: &str) -> Result<String, AppError> {
    summary["type"] = json!(kind);
    summary["runId"] = json!(run);
    for budget in [2048, 1024, 512, 256, 128, 64] {
        for field in ["title", "summary", "state"] {
            if let Some(Value::String(text)) = summary.get_mut(field) {
                text.truncate(text.floor_char_boundary(budget));
            }
        }
        let encoded = summary.to_string();
        if encoded.len() <= 2048 {
            return Ok(encoded);
        }
    }
    let minimal = json!({"type":kind,"runId":run}).to_string();
    if minimal.len() > 2048 {
        return Err(invalid());
    }
    Ok(minimal)
}

pub async fn append(db: &Storage, row: OutboxRow, now: i64) -> Result<Option<i64>, AppError> {
    db.write(move |conn| {
        let tx = conn.transaction().map_err(db_error)?;
        // Scope is a database fact, never taken from an extension's projectId.
        let owner: Option<(String, String)> = tx
            .query_row(
                &format!(
                    "SELECT id,project_id FROM orchestration_runs WHERE id=({})",
                    row.lookup
                ),
                [&row.id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(db_error)?;
        let Some((run, project)) = owner else {
            return Ok(None);
        };
        let mut summary = row.summary;
        // M3 retains only the latest event per run. Keep the typed fields on
        // resolution too, so an already open card can obtain its stale receipt.
        if summary.get("decisionId").is_some() {
            decision_fields(&tx, &run, &row.id, &mut summary)?;
        }
        if row.kind == "merge.ready" {
            merge_ready_fields(&tx, &run, &mut summary)?;
        }
        let summary = bounded(summary, &row.kind, &run)?;
        let seq = rows::append(&tx, &project, Some(&run), &row.kind, &summary, now)?;
        rows::prune(&tx, now)?;
        tx.commit().map_err(db_error)?;
        Ok(Some(seq))
    })
    .await
}

pub fn spawn_outbox_projector(
    bus: &dyn EventBus,
    db: Storage,
    clock: Clock,
) -> tokio::task::JoinHandle<()> {
    let mut events = bus.subscribe(TopicPattern::new("*"));
    tokio::spawn(async move {
        while let Some(envelope) = events.recv().await {
            if let Some(row) = project_event(&envelope.payload) {
                if append(&db, row, clock()).await.is_err() {
                    tracing::warn!("Companion event projection failed");
                }
            }
        }
    })
}

pub(super) fn bounds(conn: &Connection, after: u64) -> Result<(u64, bool), AppError> {
    let seq = rows::seq_bounds(conn)?;
    let last = seq.last_assigned as u64;
    let first = seq.first_retained.map_or(last, |n| n as u64);
    Ok((last, after < first))
}

pub struct Page {
    pub gap: bool,
    pub events: Vec<ServerNotification>,
    pub after_seq: u64,
}

pub fn stream(conn: &Connection, scope: &[String], after: u64) -> Result<Page, AppError> {
    let (_, gap) = bounds(conn, after)?;
    let projects: Vec<_> = scope.iter().map(String::as_str).collect();
    let cursor = i64::try_from(after).map_err(|_| invalid())?;
    let rows = rows::page_after(conn, cursor, Some(&projects), 100)?;
    let mut events = Vec::with_capacity(rows.len());
    let mut after_seq = after;
    for row in rows {
        after_seq = row.seq as u64;
        events.push(ServerNotification::InboxEvent {
            jsonrpc: RpcVersion::V2,
            params: InboxEvent {
                seq: after_seq,
                kind: row.kind,
                project_id: row.project_id,
                run_id: row.run_id,
                summary: serde_json::from_str(&row.summary_json).map_err(|_| invalid())?,
            },
        });
    }
    Ok(Page {
        gap,
        events,
        after_seq,
    })
}

pub async fn ack(db: &Storage, device: &str, seq: u64) -> Result<(), AppError> {
    let device = device.to_owned();
    db.write(move |conn| {
        if seq > rows::seq_bounds(conn)?.last_assigned as u64 {
            return Err(invalid());
        }
        companion_devices::ack_seq(conn, &device, seq as i64)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge_ready_uses_the_latest_unapplied_output_and_omits_desktop_only_targets(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch(
            "CREATE TABLE orchestration_runs AS
               SELECT 'run' AS id, 0 AS external_approval_only
               UNION ALL SELECT 'desktop', 1 UNION ALL SELECT 'other', 0;
             CREATE TABLE sandbox_outputs(id, run_id, task_card_id, attempt, created_at, rel_path);
             CREATE TABLE sandbox_merges(task_card_id, attempt, state);
             CREATE TABLE project_worktrees(run_id, discarded_at, branch);
             INSERT INTO project_worktrees VALUES ('run',NULL,'private-branch');
             INSERT INTO sandbox_outputs VALUES
               ('a','run','older',1,10,'private/older'),
               ('b','run','tied',2,10,'private/tied'),
               ('c','run','ready',3,10,'private/ready'),
               ('d','run','ready',4,11,'private/applied'),
               ('e','desktop','desktop-card',1,12,'private/desktop'),
               ('f','other','other-card',1,13,'private/other');
             INSERT INTO sandbox_merges VALUES ('ready',4,'applied'), ('ready',3,'failed');",
        )?;

        for (run, expected) in [
            (
                "run",
                json!({"type":"merge.ready","runId":"run","taskCardId":"ready","attempt":3,"worktreeId":"run"}),
            ),
            ("desktop", json!({"type":"merge.ready","runId":"desktop"})),
            ("empty", json!({"type":"merge.ready","runId":"empty"})),
        ] {
            let event = KernelEvent::Extension {
                module_id: "test".into(),
                kind: "merge.ready".into(),
                payload: json!({
                    "runId":run, "taskCardId":"forged", "attempt":99, "worktreeId":"other",
                    "targetWorktreeId":"other", "title":"private/title",
                    "summary":"/private/secret".repeat(400), "state":"private-state"
                }),
            };
            let mut row = project_event(&event).ok_or("missing projection")?;
            merge_ready_fields(&conn, &row.id, &mut row.summary)?;
            let raw = bounded(row.summary, &row.kind, &row.id)?;
            assert!(raw.len() <= 2048);
            assert_eq!(serde_json::from_str::<Value>(&raw)?, expected);
        }
        Ok(())
    }
}
