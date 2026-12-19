use arr_kernel_api::{AuditOutcome, Authorization};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde_json::json;

use super::{
    approval_audit::{append_log, redact_path_detail},
    audit_logs, encode_json, read_json, require_changed,
};
use crate::{
    approval::guard::Guard,
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ipc::dto::{MergeReceiptView, SandboxMergeReq, SandboxMergeRes},
    storage::{db::db_error, Storage},
};

pub(crate) fn stale(reason: &str) -> AppError {
    let mut error = AppError::new(
        ErrorCode::SandboxMergeStale,
        "Sandbox merge needs a fresh review",
    );
    error.detail = Some(json!({"reason": reason}));
    error
}

pub(crate) fn interrupted(id: String) -> AppError {
    let mut error = stale("interrupted_applying");
    error.message = "Recover the interrupted sandbox merge before writing to this target".into();
    error.detail = Some(json!({"reason":"interrupted_applying","interruptedMergeId":id}));
    error
}

fn receipt(
    conn: &Connection,
    card: &str,
    attempt: u32,
    path: &str,
) -> Result<Option<MergeReceiptView>, AppError> {
    conn.query_row(&format!("SELECT id, merged_files_json, target_path, commit_sha, forced_out_of_scope_json,
        post_merge_state, shadow_ref, rolled_back_at
        FROM sandbox_merges WHERE task_card_id=?1 AND attempt=?2 AND target_path = ?3 COLLATE {PATH_COLLATION} AND state='applied'
        ORDER BY created_at DESC, rowid DESC LIMIT 1"), params![card,attempt,path], |r| Ok(MergeReceiptView {
            merge_id:r.get(0)?, merged_files: read_json(r,1)?, target_path:r.get(2)?, commit_sha:r.get(3)?, forced_out_of_scope:read_json(r,4)?,
            post_merge_state: r.get(5)?, shadow_ref: r.get(6)?, rolled_back_at: r.get(7)?,
        })).optional().map_err(db_error)
}

// Historical receipts may spell any Windows path component in a different case.
const PATH_COLLATION: &str = if cfg!(windows) { "NOCASE" } else { "BINARY" };

impl Storage {
    pub(crate) async fn latest_merge(
        &self,
        card: String,
        attempt: u32,
        path: String,
    ) -> Result<Option<MergeReceiptView>, AppError> {
        self.read(move |conn| receipt(conn, &card, attempt, &path))
            .await
    }

    pub(crate) async fn fail_applying_merge(&self, merge_id: String) -> Result<(), AppError> {
        // Keep this recovery write independent of the transaction and audit that failed.
        self.write(move |conn| mark_failed(conn, &merge_id).map(|_| ()))
            .await
    }

    pub(crate) async fn interrupted_merge(
        &self,
        worktree: Option<String>,
        path: String,
    ) -> Result<Option<String>, AppError> {
        self.read(move |conn| applying_to(conn, worktree.as_deref(), &path))
            .await
    }
}

pub(crate) fn applying_to(
    conn: &Connection,
    worktree: Option<&str>,
    path: &str,
) -> Result<Option<String>, AppError> {
    let stored_path = if cfg!(windows) {
        "replace(target_path, char(92), '/')"
    } else {
        "target_path"
    };
    conn.query_row(
        &format!(
            "SELECT id FROM sandbox_merges WHERE state='applying'
            AND (target_worktree_id=?1 OR {stored_path}=?2 COLLATE {PATH_COLLATION})
            ORDER BY created_at, id LIMIT 1"
        ),
        params![
            worktree,
            if cfg!(windows) {
                path.replace('\\', "/")
            } else {
                path.to_owned()
            }
        ],
        |row| row.get(0),
    )
    .optional()
    .map_err(db_error)
}

pub(crate) fn recover(
    tx: &Transaction<'_>,
    guard: &Guard,
    permit: Authorization,
    mut detail: serde_json::Value,
) -> Result<(), AppError> {
    if mark_failed(tx, &guard.action.target_id)? != 1 {
        return Err(stale("not_applying"));
    }
    redact_path_detail(&mut detail);
    guard.succeeded(
        tx,
        permit,
        detail.clone(),
        "sandbox_merge_recover",
        "sandbox_merge",
        detail,
    )
}

pub(crate) fn replay(
    tx: &Transaction<'_>,
    key: &str,
    payload: &str,
    actor: &arr_kernel_api::ActorContext,
) -> Result<Option<SandboxMergeRes>, AppError> {
    let row = tx
        .query_row(
            "SELECT id,state,payload_digest,receipt_json,actor_device_id,actor_channel,
                    post_merge_state,shadow_ref,rolled_back_at
             FROM sandbox_merges WHERE idempotency_key=?1",
            [key],
            |r| {
                let mut receipt = super::read_optional_json::<SandboxMergeRes>(r, 3)?;
                if let Some(res) = &mut receipt {
                    // Rollback updates the row in a later transaction, not the original JSON.
                    res.post_merge_state = r.get(6)?;
                    res.shadow_ref = r.get(7)?;
                    res.rolled_back_at = r.get(8)?;
                }
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    receipt,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, String>(5)?,
                ))
            },
        )
        .optional()
        .map_err(db_error)?;
    let Some((id, state, stored, receipt, device, channel)) = row else {
        return Ok(None);
    };
    if stored.as_deref() != Some(payload)
        || device.as_deref() != actor.device_id()
        || channel != super::encode_tag(actor.channel())?
    {
        return Err(AppError::new(
            ErrorCode::IdempotencyConflict,
            "Idempotency key belongs to another payload",
        ));
    }
    match state.as_str() {
        "applied" => receipt
            .map(|mut res| {
                res.replayed = true;
                Some(res)
            })
            .ok_or_else(|| stale("missing_receipt")),
        "applying" => Err(interrupted(id)),
        _ => Err(stale("previously_failed")),
    }
}

pub(crate) fn check_target(
    tx: &Transaction<'_>,
    req: &SandboxMergeReq,
    attempt: u32,
    path: &str,
) -> Result<(), AppError> {
    if let Some(id) = applying_to(tx, req.target_worktree_id.as_deref(), path)? {
        return Err(interrupted(id));
    }
    if !req.allow_remerge && receipt(tx, &req.task_card_id, attempt, path)?.is_some() {
        return Err(AppError::new(
            ErrorCode::SandboxMergeDuplicate,
            "This attempt has already been merged into the target",
        ));
    }
    Ok(())
}

pub(crate) fn reserve(
    tx: &Transaction<'_>,
    req: &SandboxMergeReq,
    attempt: u32,
    payload: &str,
    res: &SandboxMergeRes,
    actor: &arr_kernel_api::ActorContext,
    shadow: Option<(&str, &str)>,
) -> Result<(), AppError> {
    tx.execute("INSERT INTO sandbox_merges (id,run_id,task_card_id,attempt,target_worktree_id,target_path,merged_files_json,
        state,idempotency_key,payload_digest,expected_outputs_digest,expected_target_head,expected_target_state,created_at,updated_at,actor_device_id,actor_channel,shadow_ref,shadow_sha)
        VALUES (?1,?2,?3,?4,?5,?6,'[]',?15,?7,?8,?9,?10,?11,?12,?12,?13,?14,?16,?17)",
        params![res.merge_id,req.run_id,req.task_card_id,attempt,req.target_worktree_id,res.target_path,req.idempotency_key,payload,
            req.expected_outputs_digest,req.expected_target_head,req.expected_target_state,now_utc_ms(),
            actor.device_id(),super::encode_tag(actor.channel())?,
            if shadow.is_some() {"applying"} else {"failed"},shadow.map(|v|v.0),shadow.map(|v|v.1)]).map_err(db_error)?;
    Ok(())
}

pub(crate) fn finish(
    tx: &Transaction<'_>,
    guard: &Guard,
    permit: Authorization,
    res: &SandboxMergeRes,
    error: Option<&AppError>,
    post: Option<&(String, serde_json::Value)>,
) -> Result<(), AppError> {
    let mut detail = json!({"mergeId":res.merge_id,"targetPath":res.target_path,"forcedOutOfScope":res.forced_out_of_scope,"error":error.map(|e|e.code),"failureDetail":error.and_then(|e|e.detail.as_ref())});
    redact_path_detail(&mut detail);
    if error.is_some() {
        require_changed(mark_failed(tx, &res.merge_id)?, "Applying merge")?;
        let seq = guard.append(tx, AuditOutcome::Rejected, detail.clone())?;
        return append_log(
            tx,
            seq,
            audit_logs::AuditEntry {
                actor: "user".into(),
                action: "sandbox_merge_outputs".into(),
                subject_type: Some("task_card".into()),
                subject_id: Some(guard.action.target_id.clone()),
                payload: Some(detail),
            },
        );
    }
    let (state, manifest) = post.ok_or_else(|| stale("missing_receipt"))?;
    let mut receipt = json!(res);
    receipt["post_merge_manifest"] = manifest.clone();
    require_changed(
        tx.execute(
            "UPDATE sandbox_merges SET state='applied',merged_files_json=?2,receipt_json=?3,
        forced_out_of_scope_json=?4,updated_at=?5,post_merge_state=?6 WHERE id=?1 AND state='applying'
        AND shadow_ref IS NOT NULL AND shadow_sha IS NOT NULL",
            params![
                res.merge_id,
                encode_json(&res.merged_files)?,
                encode_json(&receipt)?,
                encode_json(&res.forced_out_of_scope)?,
                now_utc_ms(),state
            ],
        )
        .map_err(db_error)?,
        "Applying merge",
    )?;
    if !res.forced_out_of_scope.is_empty() {
        tx.execute("UPDATE task_cards SET risk_flags_json=json_insert(risk_flags_json,'$[#]','out_of_scope_forced')
            WHERE id=?1 AND NOT EXISTS (SELECT 1 FROM json_each(risk_flags_json) WHERE value='out_of_scope_forced')",
            [&guard.action.target_id]).map_err(db_error)?;
    }
    guard.succeeded(
        tx,
        permit,
        detail.clone(),
        "sandbox_merge_outputs",
        "task_card",
        detail,
    )
}

pub(crate) struct RollbackRow {
    pub run: String,
    pub card: String,
    pub worktree: Option<String>,
    pub target: String,
    pub created: i64,
    pub reference: Option<String>,
    pub sha: Option<String>,
    pub head: Option<String>,
    pub before: Option<String>,
    pub post: Option<String>,
    pub paths: Vec<String>,
    pub receipt: serde_json::Value,
    pub rolled_back: bool,
    pub replay: bool,
}

pub(crate) fn rollback_project(tx: &Transaction<'_>, guard: &Guard) -> Result<String, AppError> {
    let project: Option<String> = tx
        .query_row(
            "SELECT r.project_id FROM sandbox_merges m
        JOIN orchestration_runs r ON m.run_id=r.id WHERE m.id=?1",
            [&guard.action.target_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(db_error)?;
    guard.precheck_scope(tx, project.as_deref())?;
    project.ok_or_else(|| super::not_found("Sandbox merge"))
}

pub(crate) fn rollback_row(
    tx: &Transaction<'_>,
    guard: &Guard,
    key: &str,
) -> Result<RollbackRow, AppError> {
    let row = tx
        .query_row(
            "SELECT m.run_id,m.task_card_id,m.target_worktree_id,m.target_path,m.created_at,
        m.shadow_ref,m.shadow_sha,m.expected_target_head,m.expected_target_state,m.post_merge_state,
        m.merged_files_json,m.receipt_json,m.rolled_back_at IS NOT NULL,
        coalesce(m.rollback_request_id=?2 AND a.actor_device_id IS ?3 AND a.channel=?4
            AND a.action='merge.rollback' AND a.target_id=m.id AND a.outcome='succeeded',0)
        FROM sandbox_merges m LEFT JOIN approval_audit a ON a.seq=m.rollback_audit_seq
        WHERE m.id=?1 AND m.state='applied'",
            params![
                guard.action.target_id,
                key,
                guard.actor.device_id(),
                super::encode_tag(guard.actor.channel())?
            ],
            |r| {
                Ok(RollbackRow {
                    run: r.get(0)?,
                    card: r.get(1)?,
                    worktree: r.get(2)?,
                    target: r.get(3)?,
                    created: r.get(4)?,
                    reference: r.get(5)?,
                    sha: r.get(6)?,
                    head: r.get(7)?,
                    before: r.get(8)?,
                    post: r.get(9)?,
                    paths: read_json(r, 10)?,
                    receipt: super::read_optional_json(r, 11)?.unwrap_or_default(),
                    rolled_back: r.get(12)?,
                    replay: r.get(13)?,
                })
            },
        )
        .optional()
        .map_err(db_error)?
        .ok_or_else(|| super::not_found("Applied sandbox merge"))?;
    if row.rolled_back && !row.replay {
        return Err(super::not_found("Applied sandbox merge"));
    }
    if !row.rolled_back
        && tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sandbox_merges WHERE rollback_request_id=?1)",
                [key],
                |r| r.get::<_, bool>(0),
            )
            .map_err(db_error)?
    {
        return Err(AppError::new(
            ErrorCode::IdempotencyConflict,
            "Rollback key is already in use",
        ));
    }
    Ok(row)
}

pub(crate) fn finish_rollback(
    tx: &Transaction<'_>,
    guard: &Guard,
    project: &str,
    row: &RollbackRow,
    key: &str,
    drift: &[String],
) -> Result<(), AppError> {
    let detail = json!({"mergeId":guard.action.target_id,"shadowRef":row.reference,"channel":guard.actor.channel(),"driftedPaths":drift});
    let seq = guard.append(tx, AuditOutcome::Succeeded, detail.clone())?;
    let now = now_utc_ms();
    require_changed(tx.execute("UPDATE sandbox_merges SET rolled_back_at=?2,rollback_request_id=?3,
        rollback_audit_seq=?4,updated_at=?2 WHERE id=?1 AND state='applied' AND rolled_back_at IS NULL",
        params![guard.action.target_id,now,key,seq]).map_err(db_error)?,"Applied sandbox merge")?;
    append_log(
        tx,
        seq,
        audit_logs::AuditEntry {
            actor: super::encode_tag(guard.actor.kind())?,
            action: "merge.rollback".into(),
            subject_type: Some("sandbox_merge".into()),
            subject_id: Some(guard.action.target_id.clone()),
            payload: Some(detail),
        },
    )?;
    super::companion_outbox::append(
        tx,
        project,
        Some(&row.run),
        "merge.rolled_back",
        &encode_json(&json!({"mergeId":guard.action.target_id}))?,
        now,
    )?;
    Ok(())
}

pub(crate) struct ShadowOwner {
    pub id: String,
    pub project: String,
    pub run_state: crate::ipc::dto::OrchestrationState,
    pub created: Option<i64>,
    pub reference: Option<String>,
    pub sha: Option<String>,
    pub pending: bool,
}

impl Storage {
    pub(crate) async fn shadow_projects(&self) -> Result<Vec<(String, String)>, AppError> {
        self.read(|conn| {
            let mut stmt = conn
                .prepare("SELECT id,root_path FROM projects ORDER BY id")
                .map_err(db_error)?;
            let rows = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .map_err(db_error)?;
            rows.collect::<rusqlite::Result<_>>().map_err(db_error)
        })
        .await
    }
}

pub(crate) fn shadow_owners(
    conn: &Connection,
    discard: bool,
) -> Result<Vec<ShadowOwner>, AppError> {
    let sql = if discard {
        "SELECT w.run_id,r.project_id,r.state,a.occurred_at,json_extract(a.detail_json,'$.shadowRef'),
            json_extract(a.detail_json,'$.shadowSha'),w.discarded_at IS NULL OR w.discarded_at<0
         FROM project_worktrees w JOIN orchestration_runs r ON w.run_id=r.id
         LEFT JOIN approval_audit a ON a.seq=(SELECT min(b.seq) FROM approval_audit b
            WHERE b.target_id=w.run_id AND b.action='worktree.discard' AND b.outcome='succeeded'
            AND json_extract(b.detail_json,'$.phase')='logical_discard'
            AND json_extract(b.detail_json,'$.shadowRef') IS NOT NULL)"
    } else {
        "SELECT m.id,r.project_id,r.state,m.created_at,m.shadow_ref,m.shadow_sha,m.state='applying'
         FROM sandbox_merges m JOIN orchestration_runs r ON r.id=m.run_id"
    };
    let mut stmt = conn.prepare(sql).map_err(db_error)?;
    let rows = stmt
        .query_map([], |r| {
            Ok(ShadowOwner {
                id: r.get(0)?,
                project: r.get(1)?,
                run_state: super::read_tag(r, 2)?,
                created: r.get(3)?,
                reference: r.get(4)?,
                sha: r.get(5)?,
                pending: r.get(6)?,
            })
        })
        .map_err(db_error)?;
    rows.collect::<rusqlite::Result<_>>().map_err(db_error)
}

fn mark_failed(conn: &Connection, merge_id: &str) -> Result<usize, AppError> {
    conn.execute(
        "UPDATE sandbox_merges SET state='failed',updated_at=?2 WHERE id=?1 AND state='applying'",
        params![merge_id, now_utc_ms()],
    )
    .map_err(db_error)
}
