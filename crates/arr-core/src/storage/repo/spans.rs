use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::{
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ids::new_id,
    ipc::dto::{Effort, ParserCapabilities, Role, RunnerKind, SpanState, SpanView, StepRef},
    storage::{db::db_error, Storage},
};

use super::{
    encode_json, encode_tag, invalid_text, not_found, read_count, read_json, read_tag,
    require_changed,
};
use super::{sessions::recompute_status, span_usage, transcripts::hash_stdout};

pub(super) const SELECT: &str = "
    SELECT e.id, e.session_id, e.turn_id, e.parent_span_id, e.role, e.provider, e.executable,
           e.model_alias, e.cli_model, e.effort, e.exec_node, e.runner, e.state, e.queued_at,
           e.started_at, e.ended_at, e.exit_code, e.error_code, e.error_message, e.final_text,
           e.transcript_lines, e.transcript_sha256, e.parser_caps_json, e.remote_task_id,
           e.remote_state, e.rev, e.aliases_revision, e.dispatched_at, e.last_heartbeat, e.pid,
           u.span_id, u.tokens_in, u.tokens_out, u.tokens_cached, u.source_seq, u.occurred_at,
           os.id, os.run_id, os.phase, os.kind, os.round, os.attempt, c.card_key
    FROM execution_spans e
    LEFT JOIN span_usage u ON u.span_id = e.id
    LEFT JOIN orchestration_steps os ON os.span_id = e.id
    LEFT JOIN task_cards c ON c.id = os.task_card_id";

pub struct NewSpan {
    pub turn_id: String,
    pub parent_span_id: Option<String>,
    pub role: Role,
    pub provider: String,
    pub executable: String,
    pub model_alias: String,
    pub cli_model: String,
    pub effort: Effort,
    pub exec_node: String,
    pub runner: RunnerKind,
    pub aliases_revision: String,
    pub parser_caps: ParserCapabilities,
}

#[derive(Clone)]
pub struct SpanRecord {
    pub view: SpanView,
    pub aliases_revision: String,
    pub dispatched_at: Option<i64>,
    pub last_heartbeat: Option<i64>,
    pub pid: Option<u32>,
}

pub struct SpanCompletion {
    pub state: SpanState,
    pub exit_code: Option<i32>,
    pub error_code: Option<ErrorCode>,
    pub error_message: Option<String>,
    pub final_text: Option<String>,
}

pub struct SpanUsage {
    pub input: Option<u64>,
    pub output: Option<u64>,
    pub cached: Option<u64>,
    pub source_seq: u64,
    pub occurred_at: i64,
}

impl Storage {
    pub async fn create_span(&self, span: NewSpan) -> Result<SpanRecord, AppError> {
        self.write(move |conn| {
            let tx = conn.transaction().map_err(db_error)?;
            let now = now_utc_ms();
            let id = new_id();
            let changed = tx
                .execute(
                    "INSERT INTO execution_spans
                        (id, session_id, turn_id, parent_span_id, role, provider, executable,
                         model_alias, cli_model, effort, exec_node, runner, aliases_revision,
                         parser_caps_json, state, queued_at)
                     SELECT ?1, t.session_id, t.id, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10,
                            ?11, ?12, ?13, 'queued', ?14 FROM turns t WHERE t.id = ?2",
                    params![
                        id,
                        span.turn_id,
                        span.parent_span_id,
                        encode_tag(span.role)?,
                        span.provider,
                        span.executable,
                        span.model_alias,
                        span.cli_model,
                        encode_tag(span.effort)?,
                        span.exec_node,
                        encode_tag(span.runner)?,
                        span.aliases_revision,
                        encode_json(&span.parser_caps)?,
                        now,
                    ],
                )
                .map_err(db_error)?;
            require_changed(changed, "Turn")?;
            let record = fetch(&tx, &id)?;
            recompute_status(&tx, &record.view.session_id, now).map_err(db_error)?;
            tx.commit().map_err(db_error)?;
            Ok(record)
        })
        .await
    }

    pub async fn get_span(&self, id: &str) -> Result<Option<SpanRecord>, AppError> {
        let id = id.to_owned();
        self.read(move |conn| find(conn, &id).map_err(db_error))
            .await
    }

    pub async fn list_spans(&self, session_id: &str) -> Result<Vec<SpanRecord>, AppError> {
        let session_id = session_id.to_owned();
        self.read(move |conn| list_for_session(conn, &session_id).map_err(db_error))
            .await
    }

    pub async fn count_active_spans(&self, executable: Option<&str>) -> Result<u32, AppError> {
        let executable = executable.map(str::to_owned);
        self.read(move |conn| {
            conn.query_row(
                "SELECT count(*) FROM execution_spans
                 WHERE state IN ('queued', 'running', 'waiting_user')
                   AND (?1 IS NULL OR executable = ?1)",
                [executable],
                |row| row.get(0),
            )
            .map_err(db_error)
        })
        .await
    }

    pub async fn count_running_bridge_spans(&self, node: &str) -> Result<u32, AppError> {
        let node = node.to_owned();
        self.read(move |conn| {
            conn.query_row(
                "SELECT count(*) FROM execution_spans WHERE runner = 'mac-bridge'
                   AND exec_node = ?1 AND state = 'running'",
                [node],
                |row| row.get(0),
            )
            .map_err(db_error)
        })
        .await
    }

    pub async fn set_span_remote(
        &self,
        span_id: &str,
        task_id: &str,
        state: Option<&str>,
    ) -> Result<(), AppError> {
        if task_id.is_empty() {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "Remote task ID is empty",
            ));
        }
        let (span_id, task_id, state) = (
            span_id.to_owned(),
            task_id.to_owned(),
            state.map(str::to_owned),
        );
        self.write(move |conn| {
            let count = conn.execute(
                "UPDATE execution_spans SET remote_task_id = ?2, remote_state = ?3, rev = rev + 1
                 WHERE id = ?1",
                params![span_id, task_id, state],
            ).map_err(db_error)?;
            require_changed(count, "Span")
        })
        .await
    }

    pub async fn mark_span_dispatched(&self, id: &str) -> Result<SpanRecord, AppError> {
        self.change_span(id, |conn, id, now| {
            update_span(
                conn,
                id,
                "dispatched_at = COALESCE(dispatched_at, ?2)",
                "state = 'queued'",
                params![id, now],
            )
        })
        .await
    }

    pub async fn mark_span_running(
        &self,
        id: &str,
        pid: Option<u32>,
    ) -> Result<SpanRecord, AppError> {
        self.change_span(id, move |conn, id, now| {
            update_span(
                conn,
                id,
                "state = 'running', started_at = COALESCE(started_at, ?2),
                 last_heartbeat = ?2, pid = COALESCE(?3, pid)",
                "state IN ('queued', 'waiting_user')",
                params![id, now, pid],
            )
        })
        .await
    }

    pub async fn mark_span_waiting_user(&self, id: &str) -> Result<SpanRecord, AppError> {
        self.change_span(id, |conn, id, _| {
            update_span(
                conn,
                id,
                "state = 'waiting_user'",
                "state = 'running'",
                [id],
            )
        })
        .await
    }

    pub async fn touch_span_heartbeat(&self, id: &str) -> Result<(), AppError> {
        let id = id.to_owned();
        self.write(move |conn| {
            let count = conn
                .execute(
                    "UPDATE execution_spans SET last_heartbeat = ?2
                 WHERE id = ?1 AND state IN ('running', 'waiting_user')",
                    params![id, now_utc_ms()],
                )
                .map_err(db_error)?;
            if count == 0 {
                return Err(inactive_or_missing(conn, &id));
            }
            Ok(())
        })
        .await
    }

    /// Persist the terminal state, exact stdout hash and session status in one transaction.
    pub async fn finish_span(
        &self,
        id: &str,
        completion: SpanCompletion,
    ) -> Result<SpanRecord, AppError> {
        if !matches!(
            completion.state,
            SpanState::Done | SpanState::Failed | SpanState::Interrupted
        ) {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "Expected a terminal span state",
            ));
        }
        self.change_span(id, move |conn, id, now| {
            let sha = hash_stdout(conn, id).map_err(db_error)?;
            let error_code = completion.error_code.map(encode_tag).transpose()?;
            update_span(
                conn,
                id,
                "state = ?2, ended_at = ?3, exit_code = ?4, error_code = ?5,
                 error_message = ?6, final_text = ?7, transcript_sha256 = ?8",
                "state IN ('queued', 'running', 'waiting_user')",
                params![
                    id,
                    encode_tag(completion.state)?,
                    now,
                    completion.exit_code,
                    error_code,
                    completion.error_message,
                    completion.final_text,
                    sha
                ],
            )
        })
        .await
    }

    /// Publish the turn reply and its single terminal usage observation with
    /// the span. change_span recomputes the session before committing.
    pub async fn complete_span(
        &self,
        id: &str,
        completion: SpanCompletion,
        stdout_sha256: [u8; 32],
        usage: Option<SpanUsage>,
    ) -> Result<SpanRecord, AppError> {
        if !matches!(
            completion.state,
            SpanState::Done | SpanState::Failed | SpanState::Interrupted
        ) {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "Expected a terminal span state",
            ));
        }
        self.change_span(id, move |conn, id, now| {
            let span = update_span(
                conn,
                id,
                "state = ?2, ended_at = ?3, exit_code = ?4, error_code = ?5,
                 error_message = ?6, final_text = ?7, transcript_sha256 = ?8",
                "state IN ('queued', 'running', 'waiting_user')",
                params![
                    id,
                    encode_tag(completion.state)?,
                    now,
                    completion.exit_code,
                    completion.error_code.map(encode_tag).transpose()?,
                    completion.error_message,
                    completion.final_text,
                    hex::encode(stdout_sha256)
                ],
            )?;
            conn.execute(
                "UPDATE turns SET reply_text = ?2, reply_span_id = ?3 WHERE id = ?1
                   AND NOT EXISTS (SELECT 1 FROM orchestration_runs WHERE turn_id = ?1)",
                params![span.view.turn_id, completion.final_text, id],
            )
            .map_err(db_error)?;
            if let Some(u) = usage {
                span_usage::upsert(conn, id, &u)?;
                return fetch(conn, id);
            }
            Ok(span)
        })
        .await
    }

    async fn change_span(
        &self,
        id: &str,
        change: impl FnOnce(&Connection, &str, i64) -> Result<SpanRecord, AppError> + Send + 'static,
    ) -> Result<SpanRecord, AppError> {
        let id = id.to_owned();
        self.write(move |conn| {
            let tx = conn.transaction().map_err(db_error)?;
            let now = now_utc_ms();
            let span = change(&tx, &id, now)?;
            recompute_status(&tx, &span.view.session_id, now).map_err(db_error)?;
            tx.commit().map_err(db_error)?;
            Ok(span)
        })
        .await
    }
}

fn update_span(
    conn: &Connection,
    id: &str,
    assignment: &str,
    state_filter: &str,
    params: impl rusqlite::Params,
) -> Result<SpanRecord, AppError> {
    let changed = conn
        .execute(
            &format!(
                "UPDATE execution_spans SET {assignment}, rev = rev + 1
             WHERE id = ?1 AND {state_filter}"
            ),
            params,
        )
        .map_err(db_error)?;
    if changed == 0 {
        return Err(inactive_or_missing(conn, id));
    }
    fetch(conn, id)
}

fn find(conn: &Connection, id: &str) -> rusqlite::Result<Option<SpanRecord>> {
    conn.query_row(&format!("{SELECT} WHERE e.id = ?1"), [id], decode)
        .optional()
}

fn fetch(conn: &Connection, id: &str) -> Result<SpanRecord, AppError> {
    find(conn, id)
        .map_err(db_error)?
        .ok_or_else(|| not_found("Span"))
}

pub(super) fn inactive_or_missing(conn: &Connection, id: &str) -> AppError {
    match conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM execution_spans WHERE id = ?1)",
        [id],
        |row| row.get(0),
    ) {
        Ok(true) => AppError::new(
            ErrorCode::RunNotActive,
            "Span is not in the expected run state",
        ),
        Ok(false) => not_found("Span"),
        Err(err) => db_error(err),
    }
}

pub(super) fn list_for_session(
    conn: &Connection,
    session_id: &str,
) -> rusqlite::Result<Vec<SpanRecord>> {
    let mut stmt = conn.prepare(&format!(
        "{SELECT} WHERE e.session_id = ?1 ORDER BY e.queued_at, e.id"
    ))?;
    let rows = stmt.query_map([session_id], decode)?;
    rows.collect()
}

pub(super) fn decode(row: &Row<'_>) -> rusqlite::Result<SpanRecord> {
    let caps: serde_json::Value = read_json(row, 22)?;
    let parser_caps = if caps.as_object().is_some_and(serde_json::Map::is_empty) {
        ParserCapabilities::default()
    } else {
        serde_json::from_value(caps).map_err(|err| invalid_text(22, err))?
    };
    let dispatched_at = row.get(27)?;
    let step = if let Some(step_id) = row.get(36)? {
        Some(StepRef {
            step_id,
            run_id: row.get(37)?,
            phase: read_tag(row, 38)?,
            kind: read_tag(row, 39)?,
            round: row.get(40)?,
            attempt: row.get(41)?,
            task_card_key: row.get(42)?,
        })
    } else {
        None
    };
    Ok(SpanRecord {
        view: SpanView {
            id: row.get(0)?,
            session_id: row.get(1)?,
            turn_id: row.get(2)?,
            parent_span_id: row.get(3)?,
            role: read_tag(row, 4)?,
            provider: row.get(5)?,
            executable: row.get(6)?,
            model_alias: row.get(7)?,
            cli_model: row.get(8)?,
            effort: read_tag(row, 9)?,
            exec_node: row.get(10)?,
            runner: read_tag(row, 11)?,
            state: read_tag(row, 12)?,
            queued_at: row.get(13)?,
            started_at: row.get(14)?,
            ended_at: row.get(15)?,
            exit_code: row.get(16)?,
            error_code: row.get(17)?,
            error_message: row.get(18)?,
            final_text: row.get(19)?,
            transcript_lines: read_count(row, 20)?,
            transcript_sha256: row.get(21)?,
            parser_caps,
            remote_task_id: row.get(23)?,
            remote_state: row.get(24)?,
            rev: read_count(row, 25)?,
            dispatched_at,
            usage: row
                .get::<_, Option<String>>(30)?
                .map(|_| span_usage::decode(row, 31))
                .transpose()?,
            step,
        },
        aliases_revision: row.get(26)?,
        dispatched_at,
        last_heartbeat: row.get(28)?,
        pid: row.get(29)?,
    })
}
