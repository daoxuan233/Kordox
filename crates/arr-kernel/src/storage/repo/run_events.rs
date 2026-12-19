use std::fmt;

use rusqlite::{params, Connection, OptionalExtension, Row, Transaction};
use serde::Serialize;
use serde_json::Value;

use crate::{
    error::AppError,
    storage::db::{db_error, db_unavailable},
};

use super::{encode_json, read_json};

pub const MAX_PAYLOAD_BYTES: usize = 16 * 1024;

#[derive(Debug)]
pub enum AppendError {
    PayloadTooLarge { bytes: usize },
    Storage(AppError),
}

impl fmt::Display for AppendError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::PayloadTooLarge { bytes } => {
                write!(
                    f,
                    "Event payload is {bytes} bytes; limit is {MAX_PAYLOAD_BYTES}"
                )
            }
            Self::Storage(error) => error.fmt(f),
        }
    }
}

impl std::error::Error for AppendError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Storage(error) => Some(error),
            Self::PayloadTooLarge { .. } => None,
        }
    }
}

impl From<AppError> for AppendError {
    fn from(error: AppError) -> Self {
        Self::Storage(error)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunEvent {
    pub run_id: String,
    pub seq: i64,
    pub kind: String,
    pub schema_version: i64,
    pub payload: Value,
    pub idempotency_key: Option<String>,
    pub created_at: i64,
}

const COLUMNS: &str =
    "run_id, seq, kind, schema_version, payload_json, idempotency_key, created_at";

/// Append in the caller's write transaction. The caller resolves duplicate keys and blob fallback.
pub fn append(
    tx: &Transaction<'_>,
    run_id: &str,
    kind: &str,
    schema_version: i64,
    payload: &impl Serialize,
    idempotency_key: Option<&str>,
    now: i64,
) -> Result<i64, AppendError> {
    let payload = encode_json(payload)?;
    if payload.len() > MAX_PAYLOAD_BYTES {
        return Err(AppendError::PayloadTooLarge {
            bytes: payload.len(),
        });
    }
    let last: i64 = tx
        .query_row(
            "SELECT COALESCE(MAX(seq), 0) FROM run_events WHERE run_id = ?1",
            [run_id],
            |row| row.get(0),
        )
        .map_err(db_error)?;
    let seq = last
        .checked_add(1)
        .ok_or_else(|| db_unavailable("Run event sequence is exhausted"))?;
    tx.execute(
        "INSERT INTO run_events (run_id, seq, kind, schema_version, payload_json, idempotency_key, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![run_id, seq, kind, schema_version, payload, idempotency_key, now],
    ).map_err(db_error)?;
    Ok(seq)
}

pub fn by_idempotency(
    tx: &Transaction<'_>,
    run_id: &str,
    key: &str,
) -> Result<Option<RunEvent>, AppError> {
    tx.query_row(
        &format!("SELECT {COLUMNS} FROM run_events WHERE run_id = ?1 AND idempotency_key = ?2"),
        params![run_id, key],
        decode,
    )
    .optional()
    .map_err(db_error)
}

pub fn list_after(
    conn: &Connection,
    run_id: &str,
    after_seq: i64,
    limit: u32,
) -> Result<Vec<RunEvent>, AppError> {
    let mut stmt = conn
        .prepare_cached(&format!(
            "SELECT {COLUMNS} FROM run_events WHERE run_id = ?1 AND seq > ?2 ORDER BY seq LIMIT ?3"
        ))
        .map_err(db_error)?;
    let rows = stmt
        .query_map(params![run_id, after_seq, limit], decode)
        .map_err(db_error)?;
    rows.collect::<rusqlite::Result<_>>().map_err(db_error)
}

pub fn latest_snapshot(conn: &Connection, run_id: &str) -> Result<Option<RunEvent>, AppError> {
    conn.query_row(
        &format!("SELECT {COLUMNS} FROM run_events WHERE run_id = ?1 AND kind = 'snapshot' ORDER BY seq DESC LIMIT 1"),
        [run_id],
        decode,
    ).optional().map_err(db_error)
}

fn decode(row: &Row<'_>) -> rusqlite::Result<RunEvent> {
    Ok(RunEvent {
        run_id: row.get(0)?,
        seq: row.get(1)?,
        kind: row.get(2)?,
        schema_version: row.get(3)?,
        payload: read_json(row, 4)?,
        idempotency_key: row.get(5)?,
        created_at: row.get(6)?,
    })
}

pub fn events_since(
    conn: &Connection,
    run_id: &str,
    after_seq: i64,
    limit: usize,
) -> Result<Vec<RunEvent>, AppError> {
    let mut stmt = conn
        .prepare_cached(&format!(
            "SELECT {COLUMNS} FROM run_events WHERE run_id = ?1 AND seq > ?2 ORDER BY seq LIMIT ?3"
        ))
        .map_err(db_error)?;
    let rows = stmt
        .query_map(
            params![run_id, after_seq, i64::try_from(limit).unwrap_or(i64::MAX)],
            decode,
        )
        .map_err(db_error)?;
    rows.collect::<rusqlite::Result<_>>().map_err(db_error)
}

impl crate::storage::Storage {
    /// Read a page of committed events, strictly after the given sequence.
    pub async fn events_since(
        &self,
        run_id: &str,
        after_seq: i64,
        limit: usize,
    ) -> Result<Vec<RunEvent>, AppError> {
        let run_id = run_id.to_owned();
        self.read(move |conn| events_since(conn, &run_id, after_seq, limit))
            .await
    }
}
