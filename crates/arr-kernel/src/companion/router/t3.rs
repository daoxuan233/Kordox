use crate::{approval::confirm, error::AppError, storage::repo::approval_audit::db_error};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};

// Match the durable discard intent, including the last integrated head.
pub(super) fn discard(
    c: &Connection,
    run: &str,
    snapshot: bool,
) -> Result<(String, Value), AppError> {
    let (project,branch,base,state,created,root):(String,String,String,String,i64,String) = c.query_row(
        "SELECT r.project_id,w.branch,w.base_sha,r.state,w.created_at,p.root_path FROM project_worktrees w
         JOIN orchestration_runs r ON w.run_id=r.id JOIN projects p ON p.id=r.project_id WHERE w.run_id=?1",
        [run],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?)))
        .optional().map_err(db_error)?
        .ok_or_else(|| AppError::new(crate::error::ErrorCode::NotFound, "Worktree not found"))?;
    let mut previous = json!({"runId":run,"projectId":project,"branch":branch,"baseSha":base,
        "runState":state,"createdAt":created,"discardedAt":null});
    let integrated:Option<String> = c.query_row("SELECT json_extract(integrity_json,'$.runHead')
        FROM card_worktrees WHERE run_id=?1 AND state='merged_to_run'
        AND json_type(integrity_json,'$.runHead')='text' ORDER BY updated_at DESC,rowid DESC LIMIT 1",
        [run],|r| r.get(0)).optional().map_err(db_error)?;
    if let Some(head) = &integrated {
        previous["integrationHead"] = json!(head);
    }
    let (_, payload) = confirm::discard_intent(
        &branch,
        integrated.as_ref().unwrap_or(&base),
        &previous,
        &root,
        snapshot,
    );
    Ok((project, payload))
}
