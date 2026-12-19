#![allow(dead_code, reason = "Wired into Companion by M2-B05")]

use rusqlite::{params, Connection};

use super::encode_json;
use crate::{
    error::{AppError, ErrorCode},
    storage::db::db_error,
};

const MAX_SUMMARY_BYTES: usize = 2_048;
const RETENTION_MS: i64 = 7 * 24 * 60 * 60 * 1_000;
const MAX_RETAINED_ROWS: i64 = 10_000;
const MAX_PAGE_ROWS: u32 = 500;

pub(crate) struct OutboxRow {
    pub seq: i64,
    pub project_id: String,
    pub run_id: Option<String>,
    pub kind: String,
    pub summary_json: String,
    pub created_at: i64,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct SeqBounds {
    pub first_retained: Option<i64>,
    pub last_assigned: i64,
}

pub(crate) fn append(
    conn: &Connection,
    project_id: &str,
    run_id: Option<&str>,
    kind: &str,
    summary_json: &str,
    now: i64,
) -> Result<i64, AppError> {
    if summary_json.len() > MAX_SUMMARY_BYTES {
        return Err(AppError::new(
            ErrorCode::InvalidArgument,
            "Companion outbox summary exceeds 2048 UTF-8 bytes",
        ));
    }
    conn.query_row(
        "INSERT INTO companion_outbox (project_id, run_id, kind, summary_json, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5) RETURNING seq",
        params![project_id, run_id, kind, summary_json, now],
        |row| row.get(0),
    )
    .map_err(db_error)
}

/// None selects all projects; an explicitly empty scope selects no rows.
pub(crate) fn page_after(
    conn: &Connection,
    seq: i64,
    project_filter: Option<&[&str]>,
    limit: u32,
) -> Result<Vec<OutboxRow>, AppError> {
    let filter = project_filter
        .map(|projects| encode_json(&projects))
        .transpose()?;
    let mut stmt = conn
        .prepare(
            "SELECT seq, project_id, run_id, kind, summary_json, created_at
             FROM companion_outbox WHERE seq > ?1
               AND (?2 IS NULL OR project_id IN (SELECT value FROM json_each(?2)))
             ORDER BY seq LIMIT ?3",
        )
        .map_err(db_error)?;
    let rows = stmt
        .query_map(params![seq, filter, limit.min(MAX_PAGE_ROWS)], |row| {
            Ok(OutboxRow {
                seq: row.get(0)?,
                project_id: row.get(1)?,
                run_id: row.get(2)?,
                kind: row.get(3)?,
                summary_json: row.get(4)?,
                created_at: row.get(5)?,
            })
        })
        .map_err(db_error)?;
    rows.collect::<rusqlite::Result<_>>().map_err(db_error)
}

/// The high-water mark distinguishes an empty history from a fully pruned one.
pub(crate) fn seq_bounds(conn: &Connection) -> Result<SeqBounds, AppError> {
    conn.query_row(
        "SELECT (SELECT min(seq) FROM companion_outbox),
            coalesce((SELECT seq FROM sqlite_sequence WHERE name = 'companion_outbox'), 0)",
        [],
        |row| {
            Ok(SeqBounds {
                first_retained: row.get(0)?,
                last_assigned: row.get(1)?,
            })
        },
    )
    .map_err(db_error)
}

/// Keep at most seven days and 10,000 rows (about 20 MiB of summary text).
pub(crate) fn prune(conn: &Connection, now: i64) -> Result<usize, AppError> {
    // Delete a prefix even if wall-clock order differs from seq order, so readers
    // can detect every removal rather than miss interior rows.
    conn.execute(
        "DELETE FROM companion_outbox WHERE seq <= max(
            coalesce((SELECT max(seq) FROM companion_outbox WHERE created_at < ?1), 0),
            coalesce((SELECT seq FROM companion_outbox ORDER BY seq DESC LIMIT 1 OFFSET ?2), 0)
         )",
        params![now.saturating_sub(RETENTION_MS), MAX_RETAINED_ROWS],
    )
    .map_err(db_error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::repo::companion_settings::test_db::{fixture, TestResult};

    #[test]
    fn prune_bounds_time_and_count_and_preserves_the_cursor_high_water() -> TestResult {
        let (_dir, conn) = fixture()?;
        let han = format!("\"{}\"", "\u{6c49}".repeat(700));
        assert!(matches!(
            append(&conn, "demo-api", None, "run.state", &han, 1),
            Err(error) if error.code == ErrorCode::InvalidArgument
        ));

        let first = append(&conn, "demo-api", None, "run.state", "{}", 1)?;
        let second = append(&conn, "demo-web", None, "run.state", "{}", 2)?;
        assert_eq!(prune(&conn, RETENTION_MS + 3)?, 2);
        assert_eq!(
            seq_bounds(&conn)?,
            SeqBounds {
                first_retained: None,
                last_assigned: second,
            }
        );

        let now = RETENTION_MS + 3;
        let next = append(&conn, "demo-api", None, "run.state", "{}", now)?;
        assert!(next > second && second > first);
        assert!(page_after(&conn, second, Some(&[]), 10)?.is_empty());
        let in_scope = page_after(&conn, second, Some(&["demo-api"]), 10)?;
        assert_eq!(in_scope.len(), 1);
        assert_eq!(in_scope[0].seq, next);

        conn.execute(
            "WITH RECURSIVE entries(n) AS (
                SELECT 1 UNION ALL SELECT n + 1 FROM entries WHERE n < ?1
             )
             INSERT INTO companion_outbox (project_id, kind, summary_json, created_at)
             SELECT 'demo-web', 'run.state', '{}', ?2 FROM entries",
            params![MAX_RETAINED_ROWS, now],
        )?;
        assert_eq!(prune(&conn, now)?, 1);
        let bounds = seq_bounds(&conn)?;
        assert_eq!(bounds.first_retained, Some(next + 1));
        assert_eq!(bounds.last_assigned, next + MAX_RETAINED_ROWS);
        Ok(())
    }
}
