use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::{
    clock::now_utc_ms,
    error::AppError,
    ids::new_id,
    ipc::dto::{OrchTurnRef, SessionDetail, SessionSummary, SessionUpdateReq, SpanView, TurnView},
    storage::{db::db_error, Storage},
};

use super::{not_found, read_optional_tag, read_tag, require_changed, spans, turns};

const SUMMARY: &str = "
    SELECT s.id, s.project_id, s.title, s.status, s.updated_at,
           (SELECT substr(t.reply_text, 1, 160) FROM turns t
            WHERE t.session_id = s.id AND t.reply_text IS NOT NULL ORDER BY t.seq DESC LIMIT 1),
           (SELECT count(*) FROM execution_spans e WHERE e.session_id = s.id
            AND e.state IN ('queued', 'running', 'waiting_user')),
           (SELECT e.error_code FROM execution_spans e WHERE e.session_id = s.id
            ORDER BY e.queued_at DESC, e.id DESC LIMIT 1),
           s.branch_label, s.created_at, s.archived_at
    FROM sessions s";

#[derive(Clone)]
pub struct SessionRecord {
    pub summary: SessionSummary,
    pub branch_label: Option<String>,
    pub created_at: i64,
    pub archived_at: Option<i64>,
}

impl Storage {
    pub async fn create_session(
        &self,
        project_id: &str,
        title: String,
    ) -> Result<SessionSummary, AppError> {
        let project_id = project_id.to_owned();
        self.write(move |conn| {
            let id = new_id();
            conn.execute(
                "INSERT INTO sessions (id, project_id, title, status, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'idle', ?4, ?4)",
                params![id, project_id, title, now_utc_ms()],
            )
            .map_err(db_error)?;
            summary(conn, &id)
        })
        .await
    }

    pub async fn get_session(&self, id: &str) -> Result<Option<SessionRecord>, AppError> {
        let id = id.to_owned();
        self.read(move |conn| find(conn, &id).map_err(db_error))
            .await
    }

    pub async fn list_sessions(
        &self,
        project_id: Option<&str>,
        include_archived: bool,
    ) -> Result<Vec<SessionRecord>, AppError> {
        let project_id = project_id.map(str::to_owned);
        self.read(move |conn| {
            let project_filter = if project_id.is_some() {
                "s.project_id = ?2"
            } else {
                "?2 IS NULL"
            };
            let mut stmt = conn
                .prepare(&format!(
                    "{SUMMARY} WHERE (?1 OR s.archived_at IS NULL) AND {project_filter}
                     ORDER BY s.updated_at DESC, s.id DESC"
                ))
                .map_err(db_error)?;
            let rows = stmt
                .query_map(params![include_archived, project_id], decode)
                .map_err(db_error)?;
            rows.collect::<rusqlite::Result<_>>().map_err(db_error)
        })
        .await
    }

    pub async fn update_session(
        &self,
        patch: SessionUpdateReq,
    ) -> Result<SessionSummary, AppError> {
        self.write(move |conn| {
            let changed = conn
                .execute(
                    "UPDATE sessions SET title = COALESCE(?2, title), updated_at = ?4,
                         archived_at = CASE WHEN ?3 IS NULL THEN archived_at
                                            WHEN ?3 THEN COALESCE(archived_at, ?4)
                                            ELSE NULL END
                     WHERE id = ?1",
                    params![patch.id, patch.title, patch.archived, now_utc_ms()],
                )
                .map_err(db_error)?;
            require_changed(changed, "Session")?;
            summary(conn, &patch.id)
        })
        .await
    }

    pub async fn session_detail(&self, id: &str) -> Result<SessionDetail, AppError> {
        let id = id.to_owned();
        self.read(move |conn| {
            let tx = conn.unchecked_transaction().map_err(db_error)?;
            let session = summary(&tx, &id)?;
            let mut by_turn: HashMap<String, Vec<SpanView>> = HashMap::new();
            for span in spans::list_for_session(&tx, &id).map_err(db_error)? {
                by_turn
                    .entry(span.view.turn_id.clone())
                    .or_default()
                    .push(span.view);
            }
            let turns = turn_views(&tx, &id, by_turn).map_err(db_error)?;
            tx.commit().map_err(db_error)?;
            Ok(SessionDetail { session, turns })
        })
        .await
    }

    pub async fn recompute_session_status(&self, id: &str) -> Result<SessionSummary, AppError> {
        let id = id.to_owned();
        self.write(move |conn| {
            recompute_status(conn, &id, now_utc_ms()).map_err(db_error)?;
            summary(conn, &id)
        })
        .await
    }
}

fn turn_views(
    conn: &Connection,
    session_id: &str,
    mut by_turn: HashMap<String, Vec<SpanView>>,
) -> rusqlite::Result<Vec<TurnView>> {
    let mut stmt = conn.prepare(
        "SELECT t.id, t.session_id, t.seq, t.user_prompt, t.refs_json, t.reply_text,
                t.reply_span_id, t.created_at, r.id, r.state, r.triage_level, d.id
         FROM turns t
         LEFT JOIN orchestration_runs r ON r.turn_id = t.id
         LEFT JOIN decisions d ON d.run_id = r.id AND d.state = 'pending'
         WHERE t.session_id = ?1 ORDER BY t.seq",
    )?;
    let rows = stmt.query_map([session_id], |row| {
        let turn = turns::decode(row)?;
        let orchestration = if let Some(run_id) = row.get(8)? {
            Some(OrchTurnRef {
                run_id,
                state: read_tag(row, 9)?,
                level: read_optional_tag(row, 10)?,
                pending_decision_id: row.get(11)?,
            })
        } else {
            None
        };
        Ok(TurnView {
            spans: by_turn.remove(&turn.id).unwrap_or_default(),
            id: turn.id,
            seq: turn.seq,
            user_prompt: turn.user_prompt,
            refs: turn.refs,
            created_at: turn.created_at,
            reply_text: turn.reply_text,
            reply_span_id: turn.reply_span_id,
            orchestration,
        })
    })?;
    rows.collect()
}

pub(in crate::storage) fn recompute_status(
    conn: &Connection,
    session_id: &str,
    now: i64,
) -> rusqlite::Result<()> {
    // Active work takes precedence; otherwise show the most recently queued span.
    conn.execute(
        "UPDATE sessions SET updated_at = ?2, status = COALESCE((
             SELECT CASE state WHEN 'queued' THEN 'running' ELSE state END
             FROM execution_spans WHERE session_id = ?1
             ORDER BY CASE state WHEN 'running' THEN 0 WHEN 'queued' THEN 0
                                 WHEN 'waiting_user' THEN 1 ELSE 2 END,
                      queued_at DESC, id DESC LIMIT 1
         ), 'idle') WHERE id = ?1",
        params![session_id, now],
    )?;
    Ok(())
}

fn find(conn: &Connection, id: &str) -> rusqlite::Result<Option<SessionRecord>> {
    conn.query_row(&format!("{SUMMARY} WHERE s.id = ?1"), [id], decode)
        .optional()
}

fn summary(conn: &Connection, id: &str) -> Result<SessionSummary, AppError> {
    Ok(find(conn, id)
        .map_err(db_error)?
        .ok_or_else(|| not_found("Session"))?
        .summary)
}

fn decode(row: &Row<'_>) -> rusqlite::Result<SessionRecord> {
    Ok(SessionRecord {
        summary: SessionSummary {
            id: row.get(0)?,
            project_id: row.get(1)?,
            title: row.get(2)?,
            status: read_tag(row, 3)?,
            updated_at: row.get(4)?,
            last_reply_preview: row.get(5)?,
            active_span_count: row.get(6)?,
            last_error_code: super::spans::read_error_code(row, 7)?,
        },
        branch_label: row.get(8)?,
        created_at: row.get(9)?,
        archived_at: row.get(10)?,
    })
}
