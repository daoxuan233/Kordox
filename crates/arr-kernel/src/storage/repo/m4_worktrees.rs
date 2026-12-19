use rusqlite::{params, OptionalExtension, Row};
use serde_json::json;

use crate::{
    approval::guard::Guard,
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ipc::dto::{OrchestrationState, SandboxMergePreviewReq, SandboxOutputView},
    sandbox::violation,
    storage::{db::db_error, Storage},
};

use super::{
    read_json, read_optional_json, read_tag, require_changed, sandbox_outputs::view_from_row,
};

#[derive(Debug)]
pub struct SandboxMergeRecord {
    pub id: String,
    pub run_id: String,
    pub task_card_id: String,
    pub attempt: u32,
    pub target_worktree_id: Option<String>,
    pub target_path: String,
    pub merged_files: Vec<String>,
    pub commit_sha: Option<String>,
    pub created_at: i64,
    pub state: String,
    pub idempotency_key: Option<String>,
    pub payload_digest: Option<String>,
    pub expected_outputs_digest: Option<String>,
    pub expected_target_head: Option<String>,
    pub expected_target_state: Option<String>,
    pub forced_out_of_scope: Vec<String>,
    pub receipt: Option<serde_json::Value>,
    pub shadow_ref: Option<String>,
    pub actor_device_id: Option<String>,
    pub actor_channel: String,
    pub updated_at: Option<i64>,
}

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
    pub async fn sandbox_merge(&self, id: &str) -> Result<Option<SandboxMergeRecord>, AppError> {
        let id = id.to_owned();
        self.read(move |conn| {
            conn.query_row(
                "SELECT id, run_id, task_card_id, attempt, target_worktree_id, target_path,
                merged_files_json, commit_sha, created_at, state, idempotency_key, payload_digest,
                expected_outputs_digest, expected_target_head, expected_target_state, forced_out_of_scope_json,
                json_remove(receipt_json, '$.post_merge_manifest'), shadow_ref, actor_device_id, actor_channel, updated_at
                FROM sandbox_merges WHERE id = ?1",
                [id],
                decode_merge,
            )
            .optional()
            .map_err(db_error)
        })
        .await
    }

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

    pub(crate) async fn precheck_discard(&self, guard: Guard) -> Result<Option<String>, AppError> {
        self.guarded(guard, |g, tx| discard_project(tx, g)).await
    }

    pub(crate) async fn discard_worktree(
        &self,
        guard: Guard,
        confirm: Option<arr_kernel_api::ConfirmGate>,
        lock: Option<(String, std::fs::File)>,
        capture: Option<DiscardCapture>,
        cleanup: impl FnOnce(&WorktreeRecord, &str, &str, Option<DiscardProof>) -> Result<(), AppError>
            + Send
            + 'static,
    ) -> Result<(), AppError> {
        let project = lock.as_ref().map(|(id, _)| id.clone());
        // Disarm the ref cleanup on the writer, immediately after COMMIT.
        let mut admission = guard.clone();
        let pending = self
            .write(move |conn| {
                let mut pending = admission.transaction(conn, |guard, tx| {
                    logical_discard(tx, guard, project.as_deref(), confirm.as_ref(), capture)
                })?;
                if let Some(proof) = pending.as_mut().and_then(|p| p.proof.as_mut()) {
                    proof.on_abort = None;
                }
                Ok(pending)
            })
            .await?;
        let Some(PendingDiscard {
            row,
            root,
            now,
            expected_head,
            proof,
        }) = pending
        else {
            return Ok(());
        };
        let result =
            tokio::task::spawn_blocking(move || cleanup(&row, &root, &expected_head, proof))
                .await
                .unwrap_or_else(|_| Err(violation("Worktree cleanup worker failed")));
        let failure = result.as_ref().err().map(|e| e.code);
        self.guarded(guard,move |guard,tx| {
            let changed=tx.execute("UPDATE project_worktrees SET discarded_at=?2 WHERE run_id=?1 AND discarded_at=?3",
                params![guard.action.target_id, failure.is_none().then_some(now),-now]).map_err(db_error)?;
            require_changed(changed,"Pending discard")?;
            if let Some(code)=failure {
                guard.append(tx,arr_kernel_api::AuditOutcome::Rejected,json!({"code":code,"phase":"git_cleanup"}))?;
            }
            Ok(())
        }).await?;
        drop(lock);
        result
    }

    pub(crate) async fn merge_attempt(
        &self,
        req: SandboxMergePreviewReq,
    ) -> Result<MergeAttempt, AppError> {
        self.read(move |conn| merge_attempt(conn, &req)).await
    }
}

pub(crate) type DiscardCapture = Box<
    dyn FnOnce(
            &WorktreeRecord,
            &str,
            &str,
            Option<&[serde_json::Value]>,
        ) -> Result<DiscardProof, AppError>
        + Send,
>;

struct PendingDiscard {
    row: WorktreeRecord,
    root: String,
    now: i64,
    expected_head: String,
    proof: Option<DiscardProof>,
}

fn logical_discard(
    tx: &rusqlite::Transaction<'_>,
    guard: &Guard,
    project: Option<&str>,
    confirm: Option<&arr_kernel_api::ConfirmGate>,
    capture: Option<DiscardCapture>,
) -> Result<Option<PendingDiscard>, AppError> {
    let run = &guard.action.target_id;
    if guard.actor.channel().is_companion() {
        discard_project(tx, guard)?;
    }
    let mut row = tx
        .query_row(
            &format!("{WORKTREES} WHERE w.run_id=?1"),
            [run],
            decode_worktree,
        )
        .optional()
        .map_err(db_error)?
        .ok_or_else(|| super::not_found("Project worktree"))?;
    if project != Some(row.project_id.as_str()) {
        return Err(violation("Worktree ownership changed"));
    }
    let snapshot = capture.is_some();
    let applying: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM sandbox_merges WHERE target_worktree_id=?1 AND state='applying')",
                [run], |r| r.get(0),
            ).map_err(db_error)?;
    if applying {
        return Err(super::sandbox_merges::stale("interrupted_applying"));
    }
    let done = row.discarded_at.is_some_and(|at| at >= 0);
    if done && !snapshot {
        let permit = guard.authorize_replay_scope(tx, Some(&row.project_id))?;
        guard.replayed(tx, permit)?;
        return Ok(None);
    }
    let root: String = tx
        .query_row(
            "SELECT root_path FROM projects WHERE id=?1",
            [&row.project_id],
            |r| r.get(0),
        )
        .map_err(db_error)?;
    let prior = if snapshot {
        let mut stmt = tx
            .prepare(
                "SELECT detail_json FROM approval_audit
                    WHERE action='worktree.discard' AND target_id=?1 AND outcome='succeeded'
                    AND json_extract(detail_json,'$.phase')='logical_discard' ORDER BY seq",
            )
            .map_err(db_error)?;
        let audits = stmt
            .query_map([run], |r| read_json::<serde_json::Value>(r, 0))
            .map_err(db_error)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(db_error)?;
        (row.discarded_at.is_some() || !audits.is_empty()).then_some(audits)
    } else {
        None
    };
    if done {
        let verify = capture.ok_or_else(|| violation("Missing snapshot verifier"))?;
        verify(&row, &root, &row.base_sha, prior.as_deref())?;
        let permit = guard.authorize_replay_scope(tx, Some(&row.project_id))?;
        guard.replayed(tx, permit)?;
        return Ok(None);
    }
    crate::sandbox::worktree::require_terminal(row.run_state)?;
    let mut previous = json!({"runId": run, "projectId": row.project_id, "branch": row.branch,
                "baseSha": row.base_sha, "runState": row.run_state, "createdAt": row.created_at, "discardedAt": null});
    let integrated: Option<String> = tx.query_row(
                "SELECT json_extract(integrity_json, '$.runHead') FROM card_worktrees
                 WHERE run_id=?1 AND state='merged_to_run' AND json_type(integrity_json, '$.runHead')='text'
                 ORDER BY updated_at DESC,rowid DESC LIMIT 1",
                [run], |r| r.get(0),
            ).optional().map_err(db_error)?;
    if let Some(head) = &integrated {
        previous["integrationHead"] = json!(head);
    }
    let expected_head = integrated.unwrap_or_else(|| row.base_sha.clone());
    let (summary, payload) = crate::approval::confirm::discard_intent(
        &row.branch,
        &expected_head,
        &previous,
        &root,
        snapshot,
    );
    let permit = guard.check(tx, Some(&row.project_id), &summary, &payload, confirm)?;
    let mut detail = json!({"previous_value":previous,"phase":"logical_discard"});
    let proof = if let Some(create) = capture {
        let proof = create(&row, &root, &expected_head, prior.as_deref()).map_err(|mut e| {
            if prior.is_none() {
                e.detail = Some(json!({"phase":"snapshot"}));
            }
            e
        })?;
        detail["shadowRef"] = json!(proof.reference);
        detail["shadowSha"] = json!(proof.sha);
        if let Some(old) = &proof.replaced {
            detail["replacedOrphanSha"] = json!(old);
        }
        Some(proof)
    } else {
        None
    };
    // A negative timestamp is a durable logical discard awaiting Git cleanup.
    // It hides the checkout as a merge target and survives process death.
    let now = row
        .discarded_at
        .map_or_else(now_utc_ms, i64::saturating_abs);
    let changed = tx
        .execute(
            "UPDATE project_worktrees SET discarded_at = ?2
                 WHERE run_id = ?1 AND (discarded_at IS NULL OR discarded_at < 0)",
            params![run, -now],
        )
        .map_err(db_error)?;
    require_changed(changed, "Project worktree")?;
    detail["discardedAt"] = json!(now);
    guard.succeeded(
        tx,
        permit,
        detail,
        "project_worktree_discard",
        "run",
        json!({"projectId": row.project_id}),
    )?;
    row.discarded_at = None;
    Ok(Some(PendingDiscard {
        row,
        root,
        now,
        expected_head,
        proof,
    }))
}

pub(crate) fn discard_project(
    tx: &rusqlite::Transaction<'_>,
    guard: &Guard,
) -> Result<Option<String>, AppError> {
    let project: Option<String> = tx
        .query_row(
            "SELECT r.project_id FROM project_worktrees w
        JOIN orchestration_runs r ON w.run_id=r.id WHERE w.run_id=?1",
            [&guard.action.target_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(db_error)?;
    guard.precheck_scope(tx, project.as_deref())?;
    Ok(project)
}

pub(crate) struct DiscardProof {
    pub reference: String,
    pub sha: String,
    pub replaced: Option<String>,
    pub on_abort: Option<Box<dyn FnOnce() + Send>>,
}

impl Drop for DiscardProof {
    fn drop(&mut self) {
        if let Some(abort) = self.on_abort.take() {
            abort();
        }
    }
}

pub(crate) fn merge_attempt(
    conn: &rusqlite::Connection,
    req: &SandboxMergePreviewReq,
) -> Result<MergeAttempt, AppError> {
    let (run, card, attempt) = (&req.run_id, &req.task_card_id, req.attempt);
    let missing = || AppError::new(ErrorCode::NotFound, "Sandbox card or attempt was not found");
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
    if super::harvest_findings::attempt_blocked(conn, run, card, number)? {
        return Err(AppError::new(
            ErrorCode::GuardForbidden,
            "Sandbox attempt has unresolved or forbidden harvest findings",
        ));
    }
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
}

fn decode_merge(row: &Row<'_>) -> rusqlite::Result<SandboxMergeRecord> {
    Ok(SandboxMergeRecord {
        id: row.get(0)?,
        run_id: row.get(1)?,
        task_card_id: row.get(2)?,
        attempt: row.get(3)?,
        target_worktree_id: row.get(4)?,
        target_path: row.get(5)?,
        merged_files: read_json(row, 6)?,
        commit_sha: row.get(7)?,
        created_at: row.get(8)?,
        state: row.get(9)?,
        idempotency_key: row.get(10)?,
        payload_digest: row.get(11)?,
        expected_outputs_digest: row.get(12)?,
        expected_target_head: row.get(13)?,
        expected_target_state: row.get(14)?,
        forced_out_of_scope: read_json(row, 15)?,
        receipt: read_optional_json(row, 16)?,
        shadow_ref: row.get(17)?,
        actor_device_id: row.get(18)?,
        actor_channel: row.get(19)?,
        updated_at: row.get(20)?,
    })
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
