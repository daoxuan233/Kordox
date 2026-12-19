//! Read-only DAG checks. Reconcile the event-side step identity even when W8
//! has already converted all process states to interrupted.
use super::{digest, event_payload, fold, fold::GraphProgress, Kind, SCHEMA_VERSION};
use crate::{
    error::{AppError, ErrorCode},
    ipc::dto::{DecisionKind, DecisionState, OrchestrationRunView, StepState},
    storage::{
        repo::{approval_audit::db_error, run_events},
        Storage,
    },
};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

fn key(run: &str, turn: &str, session: &str) -> Value {
    json!(digest(&json!(["dag-recovery/v1", run, turn, session])))
}

pub(super) fn stamp(conn: &Connection, run: &str, payload: &mut Value) -> Result<(), AppError> {
    let (turn, session): (String, String) = conn
        .query_row(
            "SELECT turn_id,session_id FROM orchestration_runs WHERE id=?1",
            [run],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(db_error)?;
    payload["recovery_key"] = key(run, &turn, &session);
    Ok(())
}

/// Only a replay mismatch warrants a Stop-only decision. Read errors must remain retryable.
pub(in crate::orchestrator) async fn standard(
    db: &Storage,
    view: &OrchestrationRunView,
) -> Result<Option<super::StandardState>, AppError> {
    let view = view.clone();
    db.read(move |conn| {
        let tx = conn.unchecked_transaction().map_err(db_error)?;
        let run = &view.id;
        let mut after = run_events::latest_snapshot(&tx, run)?.map_or(0, |row| row.seq - 1);
        let mut state = None;
        let mut tail = Vec::new();
        loop {
            let mut events = run_events::list_after(&tx, run, after, 64)?;
            if events.is_empty() {
                break;
            }
            for row in &mut events {
                if row.schema_version != SCHEMA_VERSION {
                    return Ok(None);
                }
                row.payload = event_payload(&tx, row)?;
                if row.kind == Kind::PlanEvent.as_str() {
                    let Ok(entry) = serde_json::from_value(row.payload.clone()) else {
                        return Ok(None);
                    };
                    tail.push(entry);
                }
                after = row.seq;
            }
            let Ok(next) = fold(state, &events) else {
                return Ok(None);
            };
            state = Some(next);
        }
        let Some(folded) = state else {
            return Ok(None);
        };
        let Some(plan) = folded.standard else {
            return Ok(None);
        };
        let snapshot = plan.snapshot();
        if folded.engine != "standard"
            || folded.state != view.state
            || plan.review() != &view.review
            || snapshot.steps.len() < view.steps.len()
            || snapshot.steps[view.steps.len()..]
                .iter()
                .any(|step| step.state != StepState::Pending)
            || snapshot.steps.iter().zip(&view.steps).any(|(step, row)| {
                step.spawn.spec.kind != row.kind
                    || step.spawn.token.id.0 != row.seq as usize
                    || step.current_span().map(|b| &b.span_id) != row.span_id.as_ref()
            })
        {
            return Ok(None);
        }
        Ok(plan.restore_tail(tail))
    })
    .await
}

pub(crate) async fn consistent(
    db: &Storage,
    view: &OrchestrationRunView,
    progress: Value,
) -> Result<bool, AppError> {
    let view = view.clone();
    db.read(move |conn| {
        let tx = conn.unchecked_transaction().map_err(db_error)?;
        consistent_at(&tx, &view, progress)
    })
    .await
}

fn consistent_at(
    conn: &Connection,
    view: &OrchestrationRunView,
    progress: Value,
) -> Result<bool, AppError> {
    let run = &view.id;
    let expected = key(run, &view.turn_id, &view.session_id);
    let (authority, schema, saved): (String, i64, Option<String>) = conn
        .query_row(
            "SELECT event_authority, events_schema, CAST(json_extract(pins_json,'$.recovery_key') AS TEXT)
             FROM orchestration_runs WHERE id=?1 AND turn_id=?2 AND session_id=?3 AND rev=?4",
            params![run, view.turn_id, view.session_id, i64::try_from(view.rev).ok()],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .map_err(db_error)?;
    if authority == "none" {
        return Ok(true);
    }
    if !matches!(authority.as_str(), "shadow" | "primary")
        || schema != SCHEMA_VERSION
        || saved.is_some_and(|k| expected != k)
    {
        return Ok(false);
    }

    let mut after = conn
        .query_row(
            "SELECT COALESCE(MAX(seq)-1,0) FROM run_events WHERE run_id=?1 AND kind='run.imported'",
            [run],
            |r| r.get::<_, i64>(0),
        )
        .map_err(db_error)?;
    let mut folded = None;
    let mut identities = Identities::default();
    // Replay a fixed read snapshot. Validate even pre-snapshot identities:
    // GraphProgress alone does not retain the step-to-span mapping.
    loop {
        let mut events = run_events::list_after(conn, run, after, 64)?;
        if events.is_empty() {
            break;
        }
        for event in &mut events {
            after = event.seq;
            let Ok(payload) = event_payload(conn, event) else {
                return Ok(false);
            };
            if event.kind == Kind::RunImported.as_str() {
                let Ok(steps) = serde_json::from_value(payload["steps"].clone()) else {
                    return Ok(false);
                };
                let Ok(spans) = serde_json::from_value(payload["spans"].clone()) else {
                    return Ok(false);
                };
                identities.steps = steps;
                identities.interrupted = spans;
                identities.keyed = true;
            } else if event.seq == 1 {
                if event.kind != Kind::RunStarted.as_str()
                    || payload["receipt"]["runId"] != *run
                    || payload["receipt"]["turnId"] != view.turn_id
                    || payload["engine"] != "graph"
                {
                    return Ok(false);
                }
                identities.keyed = payload.get("recovery_key").is_some();
            }
            if !identities.observe(&event.kind, &payload, &expected) {
                return Ok(false);
            }
            event.payload = payload;
        }
        let Ok(state) = fold(folded, &events) else {
            return Ok(false);
        };
        folded = Some(state);
    }
    let Some(state) = folded else {
        return Ok(false);
    };
    let Some(graph) = state.graph else {
        return Ok(false);
    };
    let Ok(mut progress) = serde_json::from_value::<GraphProgress>(progress) else {
        return Ok(false);
    };
    normalize_legacy_diagnostic(view, &mut progress);
    if state.run_id != *run
        || state.state != view.state
        || state.engine != "graph"
        || json!(graph.progress) != json!(progress)
    {
        return Ok(false);
    }
    identities.matches(conn, view)
}

// Retired codes decode to Legacy. For an already-open failure card, reconstruct
// its diagnostic from the run projection, never from the replay being checked.
fn normalize_legacy_diagnostic(view: &OrchestrationRunView, saved: &mut GraphProgress) {
    let Some(code) = view.error_code.as_deref() else {
        return;
    };
    let Some(card) = view.decisions.iter().find(|d| {
        d.state == DecisionState::Pending
            && d.kind == DecisionKind::StepFailure
            && view.error_message.as_ref() == Some(&d.context)
    }) else {
        return;
    };
    let Some(step) = view
        .steps
        .iter()
        .find(|s| s.state == StepState::Failed && Some(&s.id) == card.step_id.as_ref())
    else {
        return;
    };
    for (node, error) in &mut saved.failures {
        if error.code == ErrorCode::Legacy && saved.latest.get(*node) == Some(&Some(step.seq)) {
            error.code = ErrorCode::from_wire(code);
            error.message.clone_from(&card.context);
        }
    }
}

#[derive(Default)]
struct Identities {
    keyed: bool,
    steps: BTreeMap<String, Option<String>>,
    dispatched: BTreeSet<String>,
    terminal: BTreeSet<(String, &'static str)>,
    interrupted: BTreeSet<String>,
    recoverable: BTreeMap<String, String>,
    bindings: BTreeMap<String, (String, Value)>,
}

impl Identities {
    fn observe(&mut self, kind: &str, payload: &Value, expected: &Value) -> bool {
        if payload.get("recovery_key").is_some_and(|k| k != expected)
            || (self.keyed
                && (kind == Kind::StepDispatched.as_str() || kind == Kind::RunInterrupted.as_str())
                && payload.get("recovery_key").is_none())
        {
            return false;
        }
        if let Some(step) = payload["step"]
            .as_str()
            .filter(|_| payload["seq"].is_number() || kind == Kind::StepWithheld.as_str())
        {
            self.steps
                .insert(step.to_owned(), payload["span"].as_str().map(str::to_owned));
        }
        if kind == Kind::StepDispatched.as_str() {
            let Some(id) = payload["span"].as_str() else {
                return false;
            };
            self.dispatched.insert(id.to_owned());
        }
        // W2 step progress carries a sequence number; only W6 attests span state.
        let terminal = match (Kind::parse(kind), payload["state"].as_str()) {
            (Some(Kind::QuotaCooled), _) => Some("failed"),
            (Some(Kind::StepFailed | Kind::StepCompleted), _) if payload["seq"].is_number() => None,
            (Some(Kind::StepFailed), Some("failed")) => Some("failed"),
            (Some(Kind::StepFailed), Some("interrupted")) => Some("interrupted"),
            (Some(Kind::StepFailed), Some("cancelled")) => Some("cancelled"),
            (Some(Kind::StepCompleted), Some("done")) => Some("done"),
            (Some(Kind::StepFailed | Kind::StepCompleted), _) => return false,
            _ => None,
        };
        if let Some(state) = terminal {
            let Some(id) = payload["span"].as_str() else {
                return false;
            };
            self.terminal.insert((id.to_owned(), state));
        }
        if kind == Kind::StepSessionBound.as_str() {
            let (Some(id), Some(session)) =
                (payload["span_id"].as_str(), payload["session_ref"].as_str())
            else {
                return false;
            };
            self.bindings.insert(
                id.to_owned(),
                (session.to_owned(), payload["binding"].clone()),
            );
        }
        if kind != Kind::RunInterrupted.as_str() {
            return true;
        }
        let Some(spans) = payload["spans"].as_array() else {
            return false;
        };
        for span in spans {
            let Some(id) = span.as_str() else {
                return false;
            };
            if !self.interrupted.insert(id.to_owned()) {
                return false;
            }
        }
        if let Some(running) = payload.get("running") {
            let Some(running) = running.as_object() else {
                return false;
            };
            for (step, span) in running {
                let Some(id) = span.as_str() else {
                    return false;
                };
                if !spans.contains(span)
                    || self.steps.get(step).and_then(|v| v.as_deref()) != Some(id)
                    || !self.dispatched.contains(id)
                    || !self.bindings.contains_key(id)
                {
                    return false;
                }
                self.recoverable.insert(id.to_owned(), step.clone());
            }
        }
        true
    }

    fn matches(mut self, conn: &Connection, view: &OrchestrationRunView) -> Result<bool, AppError> {
        if self.steps.len() != view.steps.len() {
            return Ok(false);
        }
        for step in &view.steps {
            if self.steps.get(&step.id) != Some(&step.span_id) {
                return Ok(false);
            }
            if let Some(span) = &step.span_id {
                let valid: bool = conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM execution_spans WHERE id=?1 AND turn_id=?2 AND session_id=?3)",
                    params![span, view.turn_id, view.session_id], |r| r.get(0),
                ).map_err(db_error)?;
                if !valid {
                    return Ok(false);
                }
            }
        }
        let mut terminal = conn
            .prepare(
                "SELECT EXISTS(SELECT 1 FROM execution_spans
                 WHERE id=?1 AND turn_id=?2 AND state=?3)",
            )
            .map_err(db_error)?;
        for (span, state) in self.terminal {
            let valid: bool = terminal
                .query_row(params![span, view.turn_id, state], |r| r.get(0))
                .map_err(db_error)?;
            if !valid {
                return Ok(false);
            }
        }
        let mut stmt = conn.prepare(
            "SELECT e.id,s.id,e.session_id,e.state,e.runner='local' AND e.cli_session_ref<>''
                AND e.cli_session_binding_json IS NOT NULL AND e.started_at IS NOT NULL AND e.dispatched_at IS NOT NULL,
                e.cli_session_ref,e.cli_session_binding_json
             FROM execution_spans e LEFT JOIN orchestration_steps s ON s.run_id=?1 AND s.span_id=e.id
             WHERE e.turn_id=?2 AND (e.state IN ('running','queued','waiting_user')
                OR (e.state='interrupted' AND e.error_code='APP_RESTARTED'))"
        ).map_err(db_error)?;
        let mut rows = stmt
            .query(params![view.id, view.turn_id])
            .map_err(db_error)?;
        while let Some(row) = rows.next().map_err(db_error)? {
            let span: String = row.get(0).map_err(db_error)?;
            let step: Option<String> = row.get(1).map_err(db_error)?;
            let session: String = row.get(2).map_err(db_error)?;
            let state: String = row.get(3).map_err(db_error)?;
            if session != view.session_id
                || state != "interrupted"
                || !self.interrupted.remove(&span)
            {
                return Ok(false);
            }
            let bound = row.get::<_, Option<bool>>(4).map_err(db_error)? == Some(true);
            if let Some(source) = self.recoverable.remove(&span) {
                if !bound || step.as_ref().is_some_and(|id| *id != source) {
                    return Ok(false);
                }
                let session_ref: String = row.get(5).map_err(db_error)?;
                let raw: String = row.get(6).map_err(db_error)?;
                let Ok(binding) = serde_json::from_str(&raw) else {
                    return Ok(false);
                };
                if self.bindings.remove(&span) != Some((session_ref, binding)) {
                    return Ok(false);
                }
            } else if bound && step.is_none() {
                return Ok(false);
            }
        }
        Ok(self.interrupted.is_empty() && self.recoverable.is_empty())
    }
}
