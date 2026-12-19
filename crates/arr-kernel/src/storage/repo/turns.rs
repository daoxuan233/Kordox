use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::{
    clock::now_utc_ms,
    error::AppError,
    ids::new_id,
    storage::{db::db_error, Storage},
};

use super::{encode_json, not_found, read_count, read_json};

const COLUMNS: &str =
    "id, session_id, seq, user_prompt, refs_json, reply_text, reply_span_id, created_at";

#[derive(Clone)]
pub struct TurnRecord {
    pub id: String,
    pub session_id: String,
    pub seq: u64,
    pub user_prompt: String,
    pub refs: Vec<String>,
    pub reply_text: Option<String>,
    pub reply_span_id: Option<String>,
    pub created_at: i64,
}

impl Storage {
    pub async fn append_turn(
        &self,
        session_id: &str,
        user_prompt: String,
        refs: Vec<String>,
    ) -> Result<TurnRecord, AppError> {
        self.append_turn_at_sequence(session_id, user_prompt, refs, None)
            .await
    }

    pub(crate) async fn append_turn_at_sequence(
        &self,
        session_id: &str,
        user_prompt: String,
        refs: Vec<String>,
        expected_sequence: Option<u64>,
    ) -> Result<TurnRecord, AppError> {
        let session_id = session_id.to_owned();
        self.write(move |conn| {
            let tx = conn.transaction().map_err(db_error)?;
            check_sequence(&tx, &session_id, expected_sequence)?;
            let turn = insert(&tx, &session_id, &user_prompt, &refs, now_utc_ms())?;
            tx.commit().map_err(db_error)?;
            Ok(turn)
        })
        .await
    }

    pub(crate) async fn turn_sequence(&self, session_id: &str) -> Result<u64, AppError> {
        let session_id = session_id.to_owned();
        self.read(move |conn| sequence(conn, &session_id).map_err(db_error))
            .await
    }

    pub async fn get_turn(&self, id: &str) -> Result<Option<TurnRecord>, AppError> {
        let id = id.to_owned();
        self.read(move |conn| {
            conn.query_row(
                &format!("SELECT {COLUMNS} FROM turns WHERE id = ?1"),
                [id],
                decode,
            )
            .optional()
            .map_err(db_error)
        })
        .await
    }

    pub async fn list_turns(&self, session_id: &str) -> Result<Vec<TurnRecord>, AppError> {
        let session_id = session_id.to_owned();
        self.read(move |conn| list_for_session(conn, &session_id).map_err(db_error))
            .await
    }

    /// Publish the single orchestration reply (optionally anchored to the summary span).
    pub async fn set_turn_reply(
        &self,
        turn_id: &str,
        reply_text: Option<String>,
        reply_span_id: Option<String>,
    ) -> Result<(), AppError> {
        let turn_id = turn_id.to_owned();
        self.write(move |conn| {
            let tx = conn.transaction().map_err(db_error)?;
            let session_id: String = tx.query_row(
                "UPDATE turns SET reply_text = ?2, reply_span_id = ?3 WHERE id = ?1 RETURNING session_id",
                params![turn_id, reply_text, reply_span_id],
                |row| row.get(0),
            ).optional().map_err(db_error)?.ok_or_else(|| not_found("Turn"))?;
            touch_session(&tx, &session_id, now_utc_ms()).map_err(db_error)?;
            tx.commit().map_err(db_error)
        })
        .await
    }
}

fn sequence(conn: &Connection, session_id: &str) -> rusqlite::Result<u64> {
    conn.query_row(
        "SELECT COALESCE(MAX(seq), 0) FROM turns WHERE session_id = ?1",
        [session_id],
        |row| read_count(row, 0),
    )
}

pub(super) fn check_sequence(
    conn: &Connection,
    session_id: &str,
    expected: Option<u64>,
) -> Result<(), AppError> {
    if let Some(expected) = expected {
        if sequence(conn, session_id).map_err(db_error)? != expected {
            let mut error = AppError::new(
                crate::error::ErrorCode::ConfirmDigestMismatch,
                "The session advanced after placement confirmation",
            );
            error.detail = Some(serde_json::json!({
                "reason": arr_kernel_api::ConfirmReason::PlacementConfirm,
                "diagnostic": "turn_sequence_changed",
            }));
            return Err(error);
        }
    }
    Ok(())
}

pub(super) fn insert(
    conn: &Connection,
    session_id: &str,
    user_prompt: &str,
    refs: &[String],
    now: i64,
) -> Result<TurnRecord, AppError> {
    let refs = encode_json(&refs)?;
    let turn = conn
        .query_row(
            &format!(
                "INSERT INTO turns (id, session_id, seq, user_prompt, refs_json, created_at)
             VALUES (?1, ?2, (SELECT COALESCE(MAX(seq), 0) + 1 FROM turns WHERE session_id = ?2),
                     ?3, ?4, ?5) RETURNING {COLUMNS}"
            ),
            params![new_id(), session_id, user_prompt, refs, now],
            decode,
        )
        .map_err(db_error)?;
    touch_session(conn, session_id, now).map_err(db_error)?;
    Ok(turn)
}

pub(super) fn list_for_session(
    conn: &Connection,
    session_id: &str,
) -> rusqlite::Result<Vec<TurnRecord>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {COLUMNS} FROM turns WHERE session_id = ?1 ORDER BY seq"
    ))?;
    let rows = stmt.query_map([session_id], decode)?;
    rows.collect()
}

fn touch_session(conn: &Connection, session_id: &str, now: i64) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE sessions SET updated_at = ?2 WHERE id = ?1",
        params![session_id, now],
    )?;
    Ok(())
}

pub(super) fn decode(row: &Row<'_>) -> rusqlite::Result<TurnRecord> {
    Ok(TurnRecord {
        id: row.get(0)?,
        session_id: row.get(1)?,
        seq: read_count(row, 2)?,
        user_prompt: row.get(3)?,
        refs: read_json(row, 4)?,
        reply_text: row.get(5)?,
        reply_span_id: row.get(6)?,
        created_at: row.get(7)?,
    })
}
