use super::{approval_audit::db_error, encode_json, read_json, read_tag};
use crate::{
    error::AppError,
    ipc::dto::{
        MemoryCandidateView, MemoryCandidatesPage, MemoryCaptureFailureView, MemoryItemView,
    },
};
use rusqlite::{params, Connection};

#[derive(Debug, PartialEq, Eq)]
pub struct ActiveRule {
    pub id: String,
    pub rule_id: String,
    pub candidate_id: Option<String>,
    pub kind: String,
    pub scope_prefix: String,
    pub file_path: String,
}

pub fn active_rules(conn: &Connection, project_id: &str) -> rusqlite::Result<Vec<ActiveRule>> {
    let mut stmt = conn.prepare(
        "SELECT id, rule_id, candidate_id, kind, scope_prefix, file_path FROM repo_memory_items
         WHERE project_id = ?1 AND state = 'active' ORDER BY rule_id",
    )?;
    let rows = stmt.query_map([project_id], |row| {
        Ok(ActiveRule {
            id: row.get(0)?,
            rule_id: row.get(1)?,
            candidate_id: row.get(2)?,
            kind: row.get(3)?,
            scope_prefix: row.get(4)?,
            file_path: row.get(5)?,
        })
    })?;
    rows.collect()
}

#[derive(Debug)]
pub struct ActiveMemoryItem {
    pub id: String,
    pub project_id: String,
    pub rule_id: String,
    pub candidate_id: Option<String>,
    pub capture_id: Option<String>,
    pub kind: String,
    pub scope_prefix: String,
    pub file_path: String,
    pub content_sha256: String,
    pub sync_state: String,
    pub hit_count: u64,
    pub last_hit_at: Option<i64>,
    pub created_at: i64,
    pub payload_json: Option<String>,
}

pub fn active_items(
    conn: &Connection,
    project_id: &str,
    kind: &str,
) -> rusqlite::Result<Vec<ActiveMemoryItem>> {
    let mut stmt = conn.prepare(
        "SELECT i.id,i.project_id,i.rule_id,i.candidate_id,c.capture_id,i.kind,i.scope_prefix,
                i.file_path,i.content_sha256,i.sync_state,i.hit_count,i.last_hit_at,i.created_at,c.payload_json
         FROM repo_memory_items i LEFT JOIN repo_memory_candidates c ON c.id=i.candidate_id
         WHERE i.project_id=?1 AND i.state='active' AND i.kind=?2 ORDER BY i.rule_id",
    )?;
    let rows = stmt.query_map([project_id, kind], |r| {
        Ok(ActiveMemoryItem {
            id: r.get(0)?,
            project_id: r.get(1)?,
            rule_id: r.get(2)?,
            candidate_id: r.get(3)?,
            capture_id: r.get(4)?,
            kind: r.get(5)?,
            scope_prefix: r.get(6)?,
            file_path: r.get(7)?,
            content_sha256: r.get(8)?,
            sync_state: r.get(9)?,
            hit_count: super::read_count(r, 10)?,
            last_hit_at: r.get(11)?,
            created_at: r.get(12)?,
            payload_json: r.get(13)?,
        })
    })?;
    rows.collect()
}

pub(crate) fn page(
    conn: &Connection,
    projects: &[String],
    cursor: Option<&str>,
    desktop: bool,
) -> Result<MemoryCandidatesPage, AppError> {
    let scope = serde_json::json!(projects).to_string();
    let mut stmt = conn
        .prepare(
            "SELECT c.id,m.project_id,m.id,c.kind,c.title,c.rationale,c.path_prefix,c.payload_json,c.payload_sha256
             FROM repo_memory_candidates c JOIN repo_memory_captures m ON m.id=c.capture_id
             JOIN projects p ON p.id=m.project_id AND p.archived_at IS NULL
             WHERE m.project_id IN (SELECT value FROM json_each(?1)) AND c.validation='valid'
               AND c.resolution='pending' AND (?2 IS NULL OR c.id<?2)
             ORDER BY c.id DESC LIMIT 21",
        )
        .map_err(db_error)?;
    let mut rows = stmt.query(params![scope, cursor]).map_err(db_error)?;
    let mut items = Vec::new();
    let mut next_cursor = None;
    let mut bytes = 0;
    while let Some(row) = rows.next().map_err(db_error)? {
        let item = MemoryCandidateView {
            candidate_id: row.get(0).map_err(db_error)?,
            project_id: row.get(1).map_err(db_error)?,
            capture_id: row.get(2).map_err(db_error)?,
            kind: read_tag(row, 3).map_err(db_error)?,
            title: row.get(4).map_err(db_error)?,
            rationale: row.get(5).map_err(db_error)?,
            path_prefix: row.get(6).map_err(db_error)?,
            payload: read_json(row, 7).map_err(db_error)?,
            payload_sha256: row.get(8).map_err(db_error)?,
        };
        bytes += encode_json(&item)?.len() + 1;
        if items.len() == 20 || bytes > arr_ccp::wire::MAX_RESPONSE_BYTES - 2048 {
            next_cursor = items
                .last()
                .map(|i: &MemoryCandidateView| i.candidate_id.clone());
            break;
        }
        items.push(item);
    }
    let mut failed_captures = Vec::new();
    if desktop && cursor.is_none() {
        let mut failures = conn
            .prepare(
                "SELECT m.id,m.run_id,COALESCE(m.failure,'failed'),m.updated_at
                 FROM repo_memory_captures m JOIN projects p ON p.id=m.project_id AND p.archived_at IS NULL
                 WHERE m.project_id IN (SELECT value FROM json_each(?1)) AND m.state='failed'
                 ORDER BY m.updated_at DESC,m.id DESC LIMIT 20",
            )
            .map_err(db_error)?;
        failed_captures = failures
            .query_map([scope], |r| {
                Ok(MemoryCaptureFailureView {
                    capture_id: r.get(0)?,
                    run_id: r.get(1)?,
                    failure: r.get(2)?,
                    updated_at: r.get(3)?,
                })
            })
            .map_err(db_error)?
            .collect::<Result<_, _>>()
            .map_err(db_error)?;
    }
    Ok(MemoryCandidatesPage {
        available: true,
        items,
        failed_captures,
        next_cursor,
    })
}

const ITEM_VIEW: &str =
    "SELECT i.id,i.project_id,i.rule_id,i.candidate_id,c.title,i.kind,i.scope_prefix,
            i.file_path,i.content_sha256,i.sync_state,i.synced_at,i.state,i.hit_count,
            i.last_hit_at,i.retire_suggested_at,i.retired_at,i.created_at
     FROM repo_memory_items i LEFT JOIN repo_memory_candidates c ON c.id=i.candidate_id
     JOIN projects p ON p.id=i.project_id AND p.archived_at IS NULL";

fn view(r: &rusqlite::Row<'_>) -> rusqlite::Result<MemoryItemView> {
    Ok(MemoryItemView {
        item_id: r.get(0)?,
        project_id: r.get(1)?,
        rule_id: r.get(2)?,
        candidate_id: r.get(3)?,
        title: r.get(4)?,
        kind: read_tag(r, 5)?,
        scope_prefix: r.get(6)?,
        file_path: r.get(7)?,
        content_sha256: r.get(8)?,
        sync_state: read_tag(r, 9)?,
        synced_at: r.get(10)?,
        state: read_tag(r, 11)?,
        hit_count: super::read_count(r, 12)?,
        last_hit_at: r.get(13)?,
        retire_suggested_at: r.get(14)?,
        retired_at: r.get(15)?,
        created_at: r.get(16)?,
    })
}

pub(crate) fn item_view(conn: &Connection, id: &str) -> Result<MemoryItemView, AppError> {
    conn.query_row(&format!("{ITEM_VIEW} WHERE i.id=?1"), [id], view)
        .map_err(db_error)
}

pub(crate) fn items_page(
    conn: &Connection,
    project: &str,
    state: Option<&str>,
    cursor: Option<&str>,
) -> Result<(Vec<MemoryItemView>, Option<String>), AppError> {
    let mut stmt = conn
        .prepare(&format!(
            "{ITEM_VIEW} WHERE i.project_id=?1 AND (?2 IS NULL OR i.state=?2)
         AND (?3 IS NULL OR i.id<?3) ORDER BY i.id DESC LIMIT 21"
        ))
        .map_err(db_error)?;
    let mut items = stmt
        .query_map(params![project, state, cursor], view)
        .map_err(db_error)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(db_error)?;
    let next = (items.len() > 20).then(|| items[19].item_id.clone());
    items.truncate(20);
    Ok((items, next))
}

// Use the same predicate for the read-only desktop query and daily materialization.
const INACTIVE: &str = "i.state='active' AND i.kind IN ('soft_rule','ast_grep_rule')
    AND i.created_at<=?2 AND (i.last_hit_at IS NULL OR i.last_hit_at<?2)
    AND NOT EXISTS(SELECT 1 FROM repo_memory_hits h WHERE h.item_id=i.id AND h.created_at>=?2)";

pub(crate) fn suggestions(
    conn: &Connection,
    project: &str,
    cutoff: i64,
) -> Result<Vec<MemoryItemView>, AppError> {
    let mut stmt = conn
        .prepare(&format!(
            "{ITEM_VIEW} WHERE i.project_id=?1 AND {INACTIVE} ORDER BY i.created_at,i.id"
        ))
        .map_err(db_error)?;
    let rows = stmt
        .query_map(params![project, cutoff], view)
        .map_err(db_error)?;
    rows.collect::<rusqlite::Result<_>>().map_err(db_error)
}

pub(crate) fn mark_suggestions(conn: &Connection, now: i64, cutoff: i64) -> Result<(), AppError> {
    conn.execute(
        &format!(
            "UPDATE repo_memory_items AS i SET retire_suggested_at=?1
         WHERE i.retire_suggested_at IS NULL AND {INACTIVE}
         AND EXISTS(SELECT 1 FROM projects p WHERE p.id=i.project_id AND p.archived_at IS NULL)"
        ),
        params![now, cutoff],
    )
    .map_err(db_error)?;
    Ok(())
}
