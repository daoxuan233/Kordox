use rusqlite::{params, Connection, Row, Transaction, TransactionBehavior};

use crate::{
    error::AppError,
    storage::{db::db_error, Storage},
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RolloutTrace {
    pub id: String,
    pub run_id: Option<String>,
    pub format_version: i64,
    pub redaction_version: i64,
    pub sha256: String,
    pub bytes: i64,
    pub created_at: i64,
}

impl Storage {
    /// Index a finalized, redacted trace through the single database writer.
    pub async fn insert_rollout_trace(&self, trace: RolloutTrace) -> Result<(), AppError> {
        self.write(move |conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(db_error)?;
            insert(&tx, &trace)?;
            tx.commit().map_err(db_error)
        })
        .await
    }
}

pub fn insert(tx: &Transaction<'_>, trace: &RolloutTrace) -> Result<(), AppError> {
    tx.execute(
        "INSERT INTO rollout_traces (id, run_id, format_version, redaction_version, sha256, bytes, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            trace.id, trace.run_id, trace.format_version, trace.redaction_version,
            trace.sha256, trace.bytes, trace.created_at,
        ],
    ).map_err(db_error)?;
    Ok(())
}

pub fn list_by_run(conn: &Connection, run_id: &str) -> Result<Vec<RolloutTrace>, AppError> {
    let mut stmt = conn
        .prepare_cached(
            "SELECT id, run_id, format_version, redaction_version, sha256, bytes, created_at
         FROM rollout_traces WHERE run_id = ?1 ORDER BY created_at, id",
        )
        .map_err(db_error)?;
    let rows = stmt.query_map([run_id], decode).map_err(db_error)?;
    rows.collect::<rusqlite::Result<_>>().map_err(db_error)
}

fn decode(row: &Row<'_>) -> rusqlite::Result<RolloutTrace> {
    Ok(RolloutTrace {
        id: row.get(0)?,
        run_id: row.get(1)?,
        format_version: row.get(2)?,
        redaction_version: row.get(3)?,
        sha256: row.get(4)?,
        bytes: row.get(5)?,
        created_at: row.get(6)?,
    })
}
