use rusqlite::{params, OptionalExtension, Row};
use serde_json::json;

use crate::{
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ids::new_id,
    ipc::dto::{OrchestrationState, SandboxMergeReq, SandboxMergeRes, SandboxOutputView},
    sandbox::violation,
    storage::{db::db_error, Storage},
};

use super::{encode_json, read_tag, require_changed, sandbox_outputs::view_from_row};

pub(crate) struct WorktreeRecord {
    pub run_id: String,
    pub project_id: String,
    pub branch: String,
    pub base_sha: String,
    pub run_state: OrchestrationState,
    pub created_at: i64,
    pub discarded_at: Option<i64>,
}

pub(crate) struct MergeAttempt {
    pub card_key: String,
    pub number: u32,
    pub outputs: Vec<MergeOutput>,
}

pub(crate) struct MergeOutput {
    pub view: SandboxOutputView,
    pub stored_rel: Option<String>,
    pub seed_manifest_sha256: Option<String>,
}

const WORKTREES: &str =
    "SELECT w.run_id, r.project_id, w.branch, w.base_sha, r.state, w.created_at, w.discarded_at
     FROM project_worktrees w JOIN orchestration_runs r ON r.id = w.run_id";

impl Storage {
    pub(crate) async fn worktree(&self, run: &str) -> Result<Option<WorktreeRecord>, AppError> {
        let run = run.to_owned();
        self.read(move |conn| {
            conn.query_row(
                &format!("{WORKTREES} WHERE w.run_id = ?1"),
                [run],
                decode_worktree,
            )
            .optional()
            .map_err(db_error)
        })
        .await
    }

    pub(crate) async fn worktrees(&self, project: String) -> Result<Vec<WorktreeRecord>, AppError> {
        self.read(move |conn| {
            let mut stmt = conn
                .prepare(&format!(
                    "{WORKTREES} WHERE r.project_id = ?1 ORDER BY w.created_at, w.run_id"
                ))
                .map_err(db_error)?;
            let rows = stmt
                .query_map([project], decode_worktree)
                .map_err(db_error)?;
            rows.collect::<rusqlite::Result<_>>().map_err(db_error)
        })
        .await
    }

    pub(crate) async fn record_worktree(
        &self,
        run_id: String,
        branch: String,
        base_sha: String,
    ) -> Result<(), AppError> {
        self.write(move |conn| {
            conn.execute(
                "INSERT INTO project_worktrees (run_id, branch, base_sha, created_at)
                 VALUES (?1, ?2, ?3, ?4)",
                params![run_id, branch, base_sha, now_utc_ms()],
            )
            .map_err(db_error)?;
            Ok(())
        })
        .await
    }

    pub(crate) async fn discard_worktree(&self, run: String) -> Result<(), AppError> {
        self.write(move |conn| {
            let changed = conn
                .execute(
                    "UPDATE project_worktrees SET discarded_at = ?2
                 WHERE run_id = ?1 AND discarded_at IS NULL",
                    params![run, now_utc_ms()],
                )
                .map_err(db_error)?;
            require_changed(changed, "Project worktree")
        })
        .await
    }

    pub(crate) async fn merge_attempt(
        &self,
        req: &SandboxMergeReq,
    ) -> Result<MergeAttempt, AppError> {
        let (run, card, attempt) = (req.run_id.clone(), req.task_card_id.clone(), req.attempt);
        self.read(move |conn| {
            let missing =
                || AppError::new(ErrorCode::NotFound, "Sandbox card or attempt was not found");
            let (card_key, number): (String, Option<u32>) = conn
                .query_row(
                    "SELECT c.card_key, COALESCE(?3, MAX(s.attempt))
                 FROM task_cards c LEFT JOIN orchestration_steps s
                   ON s.run_id = c.run_id AND s.task_card_id = c.id AND s.kind = 'execution'
                 WHERE c.run_id = ?1 AND c.id = ?2 GROUP BY c.id",
                    params![run, card, attempt],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(db_error)?
                .ok_or_else(missing)?;
            let number = number.ok_or_else(missing)?;
            let mut stmt = conn
                .prepare(
                    "SELECT o.rel_path, o.change_kind, o.in_scope, o.sha256, o.bytes, o.attempt,
                        o.stored_rel, o.seed_manifest_sha256,
                        s.run_id = o.run_id AND s.task_card_id = o.task_card_id
                        AND s.attempt = o.attempt AND s.kind = 'execution'
                 FROM sandbox_outputs o JOIN orchestration_steps s ON s.id = o.step_id
                 WHERE o.run_id = ?1 AND o.task_card_id = ?2 AND o.attempt = ?3
                 ORDER BY o.rel_path",
                )
                .map_err(db_error)?;
            let rows = stmt
                .query_map(params![run, card, number], |row| {
                    Ok((
                        MergeOutput {
                            view: view_from_row(row)?,
                            stored_rel: row.get(6)?,
                            seed_manifest_sha256: row.get(7)?,
                        },
                        row.get::<_, Option<bool>>(8)?,
                    ))
                })
                .map_err(db_error)?;
            let mut outputs = Vec::new();
            for row in rows {
                let (output, belongs) = row.map_err(db_error)?;
                if belongs != Some(true) {
                    return Err(violation(
                        "Sandbox output does not match its execution step",
                    ));
                }
                outputs.push(output);
            }
            if outputs.is_empty() {
                return Err(missing());
            }
            Ok(MergeAttempt {
                card_key,
                number,
                outputs,
            })
        })
        .await
    }

    pub(crate) async fn record_sandbox_merge(
        &self,
        project_id: String,
        req: SandboxMergeReq,
        attempt: u32,
        result: SandboxMergeRes,
    ) -> Result<(), AppError> {
        self.write(move |conn| {
            let tx = conn.transaction().map_err(db_error)?;
            let merge_id = new_id();
            let now = now_utc_ms();
            let files = encode_json(&result.merged_files)?;
            let payload = encode_json(&json!({
                "projectId": project_id, "runId": req.run_id, "taskCardId": req.task_card_id,
                "attempt": attempt, "targetWorktreeId": req.target_worktree_id, "mergeId": merge_id,
                "fileCount": result.merged_files.len()
            }))?;
            tx.execute(
                "INSERT INTO sandbox_merges (id, run_id, task_card_id, attempt, target_worktree_id,
                                             target_path, merged_files_json, commit_sha, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![merge_id, req.run_id, req.task_card_id, attempt, req.target_worktree_id,
                        result.target_path, files, result.commit_sha, now],
            ).map_err(db_error)?;
            tx.execute(
                "INSERT INTO audit_logs (id, at, actor, action, subject_type, subject_id, payload_json)
                 VALUES (?1, ?2, 'user', 'sandbox_merge_outputs', 'task_card', ?3, ?4)",
                params![new_id(), now, req.task_card_id, payload],
            ).map_err(db_error)?;
            tx.commit().map_err(db_error)
        })
        .await
    }
}

fn decode_worktree(row: &Row<'_>) -> rusqlite::Result<WorktreeRecord> {
    Ok(WorktreeRecord {
        run_id: row.get(0)?,
        project_id: row.get(1)?,
        branch: row.get(2)?,
        base_sha: row.get(3)?,
        run_state: read_tag(row, 4)?,
        created_at: row.get(5)?,
        discarded_at: row.get(6)?,
    })
}
