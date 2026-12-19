use arr_ccp::wire::{InboxCard, InboxListResult, InboxSegment};
use rusqlite::{params, Connection};
use serde_json::json;

use super::invalid;
use crate::{error::AppError, storage::repo::approval_audit::db_error};

pub type InboxPage = InboxListResult;

/// None is the local desktop view. An empty Companion scope selects nothing.
pub fn project(
    conn: &Connection,
    scope: Option<&[String]>,
    segment: InboxSegment,
) -> Result<InboxPage, AppError> {
    page(conn, scope, segment, None, None)
}

pub(super) fn page(
    conn: &Connection,
    scope: Option<&[String]>,
    segment: InboxSegment,
    cursor: Option<&str>,
    after: Option<u64>,
) -> Result<InboxPage, AppError> {
    let filter = scope.map(|ids| json!(ids).to_string());
    let after = after
        .map(i64::try_from)
        .transpose()
        .map_err(|_| invalid())?;
    let segment = match segment {
        InboxSegment::All => "all",
        InboxSegment::Merge => "merge",
        InboxSegment::PcOnly => "pc_only",
        InboxSegment::Decide => "decide",
    };
    let offset = cursor
        .map(str::parse::<u32>)
        .transpose()
        .map_err(|_| invalid())?
        .unwrap_or(0);
    let mut stmt = conn
        .prepare(
            "WITH pending AS (
            SELECT d.run_id, count(*) AS n,
                   max(coalesce(e.external_approval_only,0)) AS external,
                   max(d.created_at) AS at
            FROM decisions d LEFT JOIN execution_spans e ON e.id=d.anchor_span_id
            WHERE d.state='pending' OR d.queued=1 GROUP BY d.run_id
            HAVING max(d.state='pending')
         ), ready AS (
            SELECT o.run_id, max(o.created_at) AS at FROM sandbox_outputs o
            WHERE NOT EXISTS (SELECT 1 FROM sandbox_merges m
                WHERE m.task_card_id=o.task_card_id AND m.attempt=o.attempt AND m.state='applied')
            GROUP BY o.run_id
         ), cards AS (
            SELECT r.id, coalesce(d.n-1,0) AS queued,
                   CASE WHEN r.external_approval_only OR d.external THEN 'pc_only'
                        WHEN d.n>0 THEN 'decide' ELSE 'merge' END AS segment,
                   coalesce(d.at,m.at) AS at
            FROM orchestration_runs r JOIN projects p ON p.id=r.project_id
            LEFT JOIN pending d ON d.run_id=r.id LEFT JOIN ready m ON m.run_id=r.id
            WHERE p.archived_at IS NULL AND (d.n>0 OR (m.at IS NOT NULL
                  AND r.state IN ('completed','failed','cancelled')))
              AND (?1 IS NULL OR r.project_id IN (SELECT value FROM json_each(?1)))
              AND (?3 IS NULL OR EXISTS (SELECT 1 FROM companion_outbox b
                   WHERE b.run_id=r.id AND b.project_id=r.project_id AND b.seq>?3))
         )
         SELECT id,queued,segment FROM cards WHERE ?2='all' OR segment=?2
         ORDER BY at DESC,id LIMIT 101 OFFSET ?4",
        )
        .map_err(db_error)?;
    let rows = stmt
        .query_map(params![filter, segment, after, offset], |row| {
            let segment = match row.get::<_, String>(2)?.as_str() {
                "decide" => InboxSegment::Decide,
                "merge" => InboxSegment::Merge,
                _ => InboxSegment::PcOnly,
            };
            Ok(InboxCard {
                run_id: row.get(0)?,
                queued_behind: row.get(1)?,
                external_approval_only: segment == InboxSegment::PcOnly,
                segment,
            })
        })
        .map_err(db_error)?;
    let mut cards = rows
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(db_error)?;
    let next_cursor = (cards.len() > 100).then(|| offset.saturating_add(100).to_string());
    cards.truncate(100);
    Ok(InboxPage { cards, next_cursor })
}
