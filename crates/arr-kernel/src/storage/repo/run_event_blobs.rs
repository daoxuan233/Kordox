use rusqlite::{params, Connection, OptionalExtension, Transaction};
use sha2::{Digest, Sha256};

use crate::{
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    storage::db::{db_error, db_unavailable},
};

const MAX_BLOB_BYTES: u32 = 8 * 1024 * 1024;

pub fn put(tx: &Transaction<'_>, run_id: &str, bytes: &[u8]) -> Result<String, AppError> {
    let len = u32::try_from(bytes.len())
        .ok()
        .filter(|len| *len <= MAX_BLOB_BYTES)
        .ok_or_else(|| AppError::new(ErrorCode::InvalidArgument, "Run event blob exceeds 8 MiB"))?;
    let sha256 = digest(bytes);
    // Skip existing keys before the INSERT trigger rejects conflicting writes.
    let inserted = tx
        .execute(
            "INSERT OR IGNORE INTO run_event_blobs (run_id, sha256, bytes, body, created_at)
             SELECT ?1, ?2, ?3, ?4, ?5
             WHERE NOT EXISTS (SELECT 1 FROM run_event_blobs WHERE run_id = ?1 AND sha256 = ?2)",
            params![run_id, sha256, len, bytes, now_utc_ms()],
        )
        .map_err(db_error)?;
    if inserted == 0 {
        let (stored_len, body): (u32, Vec<u8>) = tx
            .query_row(
                "SELECT bytes, body FROM run_event_blobs WHERE run_id = ?1 AND sha256 = ?2",
                params![run_id, sha256],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(db_error)?;
        if stored_len != len || body.len() != bytes.len() {
            return Err(db_unavailable("Run event blob length mismatch"));
        }
        if body != bytes {
            return Err(db_unavailable("Run event blob integrity check failed"));
        }
    }
    Ok(sha256)
}

pub fn get(conn: &Connection, run_id: &str, sha256: &str) -> Result<Option<Vec<u8>>, AppError> {
    let blob: Option<(u32, Vec<u8>)> = conn
        .query_row(
            "SELECT bytes, body FROM run_event_blobs WHERE run_id = ?1 AND sha256 = ?2",
            params![run_id, sha256],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(db_error)?;
    let Some((bytes, body)) = blob else {
        return Ok(None);
    };
    if u32::try_from(body.len()).ok() != Some(bytes) || digest(&body) != sha256 {
        return Err(db_unavailable("Run event blob integrity check failed"));
    }
    Ok(Some(body))
}

fn digest(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}
