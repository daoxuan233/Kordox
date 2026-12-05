use rusqlite::{params, Connection, TransactionBehavior};

use crate::ids::new_id;

use super::repo::{board::ensure_rollup_index, sessions::recompute_status};

pub(super) fn recover(connection: &mut Connection, now: i64) -> rusqlite::Result<()> {
    let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    ensure_rollup_index(&tx)?;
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
                 remote_state = CASE WHEN NULLIF(remote_task_id, '') IS NOT NULL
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
    recover_runs(&tx, now)?;
    tx.commit()
}

fn recover_runs(conn: &Connection, now: i64) -> rusqlite::Result<()> {
    let mut stmt = conn.prepare(
        "SELECT r.id, r.session_id, r.turn_id FROM orchestration_runs r
         WHERE r.state NOT IN ('completed','failed','cancelled')
           AND NOT (
               r.state = 'awaiting_decision' AND COALESCE(json_type(r.pins_json, '$.workflow'), '') = 'object'
               AND EXISTS (SELECT 1 FROM decisions d WHERE d.run_id = r.id AND d.state = 'pending')
           )
           AND NOT (r.state = 'awaiting_decision' AND EXISTS (
               SELECT 1 FROM decisions d WHERE d.run_id = r.id
               AND d.state = 'pending' AND d.kind = 'app_restarted'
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
        // Keep the previous resume state on an already-paused run; never stack recovery cards.
        conn.execute(
            "UPDATE orchestration_runs SET state = 'awaiting_decision',
                 resume_state = COALESCE(resume_state, state), updated_at = ?2, rev = rev + 1
             WHERE id = ?1",
            params![run_id, now],
        )?;
        conn.execute(
            "UPDATE decisions SET state = 'superseded', rev = rev + 1
             WHERE run_id = ?1 AND state = 'pending'",
            [&run_id],
        )?;
        conn.execute(
            "WITH remote AS MATERIALIZED (
                 SELECT NULLIF(remote_task_id, '') AS task_id FROM execution_spans
                 WHERE session_id = ?4 AND turn_id = ?5 AND runner <> 'local'
                   AND state = 'interrupted' AND error_code = 'APP_RESTARTED' AND ended_at = ?3
             )
             INSERT INTO decisions (id, run_id, kind, state, title, context_json, options_json, created_at)
             SELECT ?1, ?2, 'app_restarted', 'pending', 'Application restarted',
                 json_quote('Work was interrupted by an application restart.' ||
                    CASE WHEN EXISTS (SELECT 1 FROM remote WHERE task_id IS NOT NULL)
                         THEN ' Previous remote task IDs: ' || (SELECT group_concat(task_id, ', ') FROM remote)
                         ELSE '' END),
                 json_array(
                    json_object('choice', 'resume', 'label', 'Resume', 'recommended', json('false'),
                        'requiresConfirm', json(CASE WHEN EXISTS (SELECT 1 FROM remote) THEN 'true' ELSE 'false' END),
                        'disabledReason', NULL),
                    json_object('choice', 'stop', 'label', 'Stop', 'recommended', json('false'),
                        'requiresConfirm', json('false'), 'disabledReason', NULL)),
                 ?3",
            params![new_id(), run_id, now, session_id, turn_id],
        )?;
        conn.execute(
            "UPDATE sessions SET updated_at = ?2 WHERE id = ?1",
            params![session_id, now],
        )?;
    }
    Ok(())
}
