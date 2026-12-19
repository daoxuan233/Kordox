use std::collections::BTreeMap;

use rusqlite::{params, Connection, Transaction, TransactionBehavior};
use serde_json::json;

use crate::{
    ids::new_id,
    orchestrator::events::{sqlite_error, Kind, Writer},
};

use super::repo::{board::ensure_rollup_index, sessions::recompute_status};

pub(super) fn recover(connection: &mut Connection, now: i64) -> rusqlite::Result<()> {
    let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    ensure_rollup_index(&tx)?;
    // Save the committed step/span association before either host projects
    // cancellation or replaces a proposal's span. A queued span is not proof.
    let mut running = BTreeMap::<String, BTreeMap<String, String>>::new();
    let mut spans = {
        let mut stmt = tx.prepare(
            "SELECT r.id, e.id, s.id FROM execution_spans e
             JOIN orchestration_runs r ON r.turn_id=e.turn_id
             LEFT JOIN orchestration_steps s ON s.run_id=r.id AND s.span_id=e.id
               AND s.state='running' AND e.state='running' AND e.runner='local'
               AND e.started_at IS NOT NULL AND e.dispatched_at IS NOT NULL
               AND e.cli_session_ref<>'' AND e.cli_session_binding_json IS NOT NULL
             WHERE r.event_authority IN ('shadow','primary') AND e.state IN ('queued','running','waiting_user')
             ORDER BY r.id,e.id",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        })?;
        let mut runs = BTreeMap::<String, Vec<String>>::new();
        for row in rows {
            let (run, span, step) = row?;
            if let Some(step) = step {
                running
                    .entry(run.clone())
                    .or_default()
                    .insert(step, span.clone());
            }
            runs.entry(run).or_default().push(span);
        }
        runs
    };
    // Capture the affected sessions before changing the indexed active states.
    let session_ids = {
        let mut stmt = tx.prepare(
            "SELECT DISTINCT session_id FROM execution_spans
             WHERE state IN ('queued', 'running', 'waiting_user')",
        )?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    if !session_ids.is_empty() {
        tx.execute(
            "UPDATE execution_spans
             SET state = 'interrupted', error_code = 'APP_RESTARTED', ended_at = ?1,
                 error_message = NULL, rev = rev + 1,
                 remote_state = CASE WHEN NULLIF(remote_job_id, '') IS NOT NULL
                       OR (runner <> 'local' AND EXISTS (
                           SELECT 1 FROM orchestration_runs r WHERE r.turn_id = execution_spans.turn_id
                       )) THEN 'unknown' ELSE remote_state END
             WHERE state IN ('queued', 'running', 'waiting_user')",
            params![now],
        )?;
        for session_id in session_ids {
            recompute_status(&tx, &session_id, now)?;
        }
    }
    recover_runs(&tx, now, &mut spans)?;
    for (run, spans) in spans {
        if let Some(writer) = Writer::new(&tx, &run, now).map_err(sqlite_error)? {
            let mut payload =
                json!({"state": writer.state().map_err(sqlite_error)?, "spans": spans});
            if let Some(proof) = running.remove(&run) {
                payload["running"] = json!(proof);
            }
            writer
                .append(Kind::RunInterrupted, payload, None)
                .map_err(sqlite_error)?;
            writer.checkpoint(false).map_err(sqlite_error)?;
        }
    }
    tx.commit()
}

fn recover_runs(
    conn: &Transaction<'_>,
    now: i64,
    spans: &mut BTreeMap<String, Vec<String>>,
) -> rusqlite::Result<()> {
    let mut stmt = conn.prepare(
        "SELECT r.id, r.session_id, r.turn_id FROM orchestration_runs r
         WHERE r.state NOT IN ('completed','failed','cancelled')
           AND NOT (
               r.state = 'awaiting_decision' AND COALESCE(json_type(r.pins_json, '$.workflow'), '') = 'object'
               AND EXISTS (SELECT 1 FROM decisions d WHERE d.run_id = r.id AND d.state = 'pending')
           )
           AND NOT (r.state = 'awaiting_decision' AND EXISTS (
               SELECT 1 FROM decisions d WHERE d.run_id = r.id
               AND d.state = 'pending' AND d.kind IN ('app_restarted','recovery_diverged')
           ))",
    )?;
    let runs = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (run_id, session_id, turn_id) in runs {
        let budget: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM decisions WHERE run_id=?1 AND kind='budget_exceeded'
             AND state='pending')",
            [&run_id],
            |r| r.get(0),
        )?;
        if budget && !conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM execution_spans WHERE session_id=?1 AND turn_id=?2
                 AND state='interrupted' AND error_code='APP_RESTARTED' AND ended_at=?3)
             AND NOT EXISTS(SELECT 1 FROM decisions WHERE run_id=?4 AND kind='app_restarted' AND queued=1)",
            params![session_id, turn_id, now, run_id], |r| r.get::<_,bool>(0))? {
            continue;
        }
        // Keep the previous resume state on an already-paused run; never stack recovery cards.
        conn.execute(
            "UPDATE orchestration_runs SET state = 'awaiting_decision',
                 resume_state = COALESCE(resume_state, state), updated_at = ?2, rev = rev + 1
             WHERE id = ?1",
            params![run_id, now],
        )?;
        let superseded = conn.execute(
            "UPDATE decisions SET state = 'superseded', rev = rev + 1
             WHERE run_id = ?1 AND state = 'pending' AND kind <> 'budget_exceeded'",
            [&run_id],
        )?;
        let decision = new_id();
        conn.execute(
            "WITH remote AS MATERIALIZED (
                 SELECT NULLIF(remote_job_id, '') AS task_id FROM execution_spans
                 WHERE session_id = ?4 AND turn_id = ?5 AND runner <> 'local'
                   AND state = 'interrupted' AND error_code = 'APP_RESTARTED' AND ended_at = ?3
             )
             INSERT INTO decisions (id, run_id, kind, queued, state, title, context_json, options_json, created_at)
             SELECT ?1, ?2, 'app_restarted', ?6, CASE WHEN ?6 THEN 'superseded' ELSE 'pending' END, 'Application restarted',
                 json_quote('Work was interrupted by an application restart.' ||
                    CASE WHEN EXISTS (SELECT 1 FROM remote WHERE task_id IS NOT NULL)
                         THEN ' Previous remote job IDs: ' || (SELECT group_concat(task_id, ', ') FROM remote)
                         ELSE '' END),
                 json_array(
                    json_object('choice', 'resume', 'label', 'Resume', 'recommended', json('false'),
                        'requiresConfirm', json(CASE WHEN EXISTS (SELECT 1 FROM remote) THEN 'true' ELSE 'false' END),
                        'disabledReason', NULL),
                    json_object('choice', 'stop', 'label', 'Stop', 'recommended', json('false'),
                        'requiresConfirm', json('false'), 'disabledReason', NULL)),
                 ?3",
            params![decision, run_id, now, session_id, turn_id, budget],
        )?;
        if let Some(writer) = Writer::new(conn, &run_id, now).map_err(sqlite_error)? {
            spans.entry(run_id.clone()).or_default();
            if superseded != 0 {
                writer
                    .append(Kind::DecisionSuperseded, json!({"count":superseded}), None)
                    .map_err(sqlite_error)?;
            }
            super::repo::decisions::record_opened(conn, &writer, &decision)
                .map_err(sqlite_error)?;
        }
        conn.execute(
            "UPDATE sessions SET updated_at = ?2 WHERE id = ?1",
            params![session_id, now],
        )?;
    }
    Ok(())
}
