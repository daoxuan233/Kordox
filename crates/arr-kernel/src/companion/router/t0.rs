use std::path::{Path, PathBuf};

use arr_ccp::wire::*;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;

use super::{error::outside, CcpRouter};
use crate::{
    companion::{
        inbox, invalid, outbox, projects,
        session::{self, Admission, SessionId},
    },
    error::AppError,
    ipc::dto::{MergeQueueGetReq, SandboxMergePreviewReq},
    storage::{repo::approval_audit::db_error, Storage},
};

impl CcpRouter {
    pub(super) async fn t0(
        &mut self,
        id: SessionId,
        admission: Admission,
        request: JsonRpcRequest,
    ) -> Result<Value, AppError> {
        let db = self.sessions.db.clone();
        let result = match request.method.as_str() {
            CompanionHelloParams::NAME => {
                let p = request
                    .into_params::<CompanionHelloParams>()
                    .map_err(|_| invalid())?;
                serde_json::to_value(session::hello(&db, &admission, p).await?)
            }
            CompanionPathsParams::NAME => {
                request
                    .into_params::<CompanionPathsParams>()
                    .map_err(|_| invalid())?;
                serde_json::to_value(session::paths(&db, &self.routes, &admission).await?)
            }
            CompanionPingParams::NAME => {
                request
                    .into_params::<CompanionPingParams>()
                    .map_err(|_| invalid())?;
                serde_json::to_value(CompanionPingResult {})
            }
            InboxListParams::NAME => {
                let p = request
                    .into_params::<InboxListParams>()
                    .map_err(|_| invalid())?;
                let mut scope = admission.scopes;
                if let Some(filter) = p.project_ids {
                    scope.retain(|project| filter.contains(project));
                }
                let page = db
                    .read(move |conn| {
                        inbox::page(
                            conn,
                            Some(&scope),
                            p.segment,
                            p.cursor.as_deref(),
                            p.after_seq,
                        )
                    })
                    .await?;
                serde_json::to_value(page)
            }
            InboxSubscribeParams::NAME => {
                let p = request
                    .into_params::<InboxSubscribeParams>()
                    .map_err(|_| invalid())?;
                let after = p.after_seq;
                let (_, gap) = db.read(move |conn| outbox::bounds(conn, after)).await?;
                self.sessions.subscribe(id, p)?;
                serde_json::to_value(InboxSubscribeResult { gap })
            }
            EvidenceGetParams::NAME => {
                let p = request
                    .into_params::<EvidenceGetParams>()
                    .map_err(|_| invalid())?;
                let batch = authorized_batch(&db, admission.scopes, p).await?;
                let evidence_report = match batch {
                    Some(batch) => db
                        .evidence_report_view(&batch.id)
                        .await?
                        .map(wire_view)
                        .transpose()?,
                    None => None,
                };
                serde_json::to_value(EvidenceGetResult { evidence_report })
            }
            MemoryCandidatesListParams::NAME => {
                let p = request
                    .into_params::<MemoryCandidatesListParams>()
                    .map_err(|_| invalid())?;
                let scope = if let Some(project) = p.project_id {
                    authorize_project(&db, admission.scopes, project.clone()).await?;
                    vec![project]
                } else {
                    admission.scopes
                };
                let available = self
                    .methods
                    .services
                    .as_ref()
                    .is_some_and(|s| s.engine.memory_available());
                let page = crate::orchestrator::memory::candidates::page(
                    &db, available, scope, p.cursor, false,
                )
                .await?;
                serde_json::to_value(MemoryCandidatesListResult {
                    available,
                    items: page.items,
                    next_cursor: page.next_cursor,
                })
            }
            RaceReportGetParams::NAME => {
                let p = request
                    .into_params::<RaceReportGetParams>()
                    .map_err(|_| invalid())?;
                let result = db
                    .read(move |conn| {
                        let tx = conn.unchecked_transaction().map_err(db_error)?;
                        authorize_run(&tx, &admission.scopes, &p.run_id, None)?;
                        crate::orchestrator::race::report::read(&tx, &p.run_id)
                    })
                    .await?;
                serde_json::to_value(RaceReportGetResult::from(result))
            }
            MergeQueueGetParams::NAME => {
                let p = request
                    .into_params::<MergeQueueGetParams>()
                    .map_err(|_| invalid())?;
                authorize_project(&db, admission.scopes, p.project_id.clone()).await?;
                let page = self
                    .queue_page(p.project_id, p.target_worktree_id, p.cursor)
                    .await?;
                serde_json::to_value(page)
            }
            MergePreviewParams::NAME => {
                let p = request
                    .into_params::<MergePreviewParams>()
                    .map_err(|_| invalid())?;
                serde_json::to_value(self.preview(admission.scopes, p).await?)
            }
            ProjectListParams::NAME => {
                request
                    .into_params::<ProjectListParams>()
                    .map_err(|_| invalid())?;
                serde_json::to_value(projects::list(&db, &admission.scopes).await?)
            }
            ProjectFilesSearchParams::NAME => {
                let p = request
                    .into_params::<ProjectFilesSearchParams>()
                    .map_err(|_| invalid())?;
                let root = authorize_project(&db, admission.scopes, p.project_id).await?;
                self.sessions.search_token(id, admission.now)?;
                let hits = tokio::task::spawn_blocking(move || {
                    projects::search_files(&root, &p.query, p.limit)
                })
                .await
                .map_err(|_| invalid())??;
                serde_json::to_value(hits)
            }
            SessionListParams::NAME => {
                let p = request
                    .into_params::<SessionListParams>()
                    .map_err(|_| invalid())?;
                authorize_project(&db, admission.scopes, p.project_id.clone()).await?;
                let sessions = db
                    .list_sessions(Some(&p.project_id), false)
                    .await?
                    .into_iter()
                    .map(|s| SessionSummary {
                        session_id: s.summary.id,
                    })
                    .collect();
                serde_json::to_value(SessionListResult { sessions })
            }
            _ => return Err(invalid()),
        };
        result.map_err(|_| invalid())
    }

    async fn queue_page(
        &self,
        project_id: String,
        target_worktree_id: Option<String>,
        cursor: Option<String>,
    ) -> Result<MergeQueueGetResult, AppError> {
        let view = self
            .sandbox
            .clone()
            .queue_view(
                &self.sessions.db,
                MergeQueueGetReq {
                    project_id,
                    target_worktree_id,
                    cursor,
                },
            )
            .await
            .map_err(super::t2::queue_error)?;
        wire_view(view)
    }

    async fn preview(
        &mut self,
        scope: Vec<String>,
        params: MergePreviewParams,
    ) -> Result<MergePreviewResult, AppError> {
        let data = self.sessions.data.clone();
        let db = &self.sessions.db;
        if let Some(batch_id) = params.batch_id {
            let batch = authorized_batch(
                db,
                scope,
                EvidenceGetParams {
                    run_id: params.run_id,
                    task_card_id: params.task_card_id,
                    attempt: params.attempt,
                    batch_id: Some(batch_id),
                },
            )
            .await?
            .ok_or_else(outside)?;
            if params.target_worktree_id.is_some() && params.target_worktree_id != batch.worktree {
                return Err(outside());
            }
            self.previews += 1;
            let ready = self
                .queue_page(batch.project, batch.worktree, params.cursor)
                .await?
                .ready_batch
                .filter(|b| b.batch_id == batch.id)
                .ok_or_else(outside)?;
            return Ok(MergePreviewResult {
                outputs_digest: ready.batch_digest,
                target_head: ready.target_head,
                target_state: ready.target_state,
                files: ready
                    .files
                    .into_iter()
                    .map(|file| PreviewFile {
                        in_scope: !ready.out_of_scope_paths.contains(&file.path),
                        path: file.path,
                    })
                    .collect(),
                next_cursor: ready.next_cursor,
            });
        }
        let request = SandboxMergePreviewReq {
            run_id: params.run_id,
            task_card_id: params.task_card_id,
            attempt: params.attempt,
            target_worktree_id: params.target_worktree_id,
        };
        let selection = request.clone();
        let project = db
            .read(move |conn| {
                let tx = conn.unchecked_transaction().map_err(db_error)?;
                let (project, root) = authorize_run(
                    &tx,
                    &scope,
                    &selection.run_id,
                    Some(&selection.task_card_id),
                )?;
                let worktree = selection.target_worktree_id.as_deref();
                let dest = if let Some(id) = worktree {
                    let owner: Option<String> = tx
                        .query_row(
                            "SELECT r.project_id FROM project_worktrees pw
                     JOIN orchestration_runs r ON r.id=pw.run_id WHERE pw.run_id=?1",
                            [id],
                            |r| r.get(0),
                        )
                        .optional()
                        .map_err(db_error)?;
                    if owner.as_ref() != Some(&project)
                        || !uuid::Uuid::parse_str(id).is_ok_and(|v| v.to_string() == id)
                    {
                        return Err(outside());
                    }
                    data.join("worktrees").join(id)
                } else {
                    root
                };
                authorize_applying(&tx, &project, worktree, &dest)?;
                Ok(project)
            })
            .await?;

        self.previews += 1;
        let preview = self.sandbox.clone().merge_preview(db, request).await?;
        if let Some(merge) = preview.interrupted_merge_id {
            db.read(move |conn| {
                let owner: Option<String> = conn
                    .query_row(
                        "SELECT r.project_id FROM sandbox_merges sm
                     JOIN orchestration_runs r ON r.id=sm.run_id WHERE sm.id=?1",
                        [merge],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(db_error)?;
                if owner.as_ref() != Some(&project) {
                    return Err(outside());
                }
                Ok(())
            })
            .await?;
        }
        let offset = params
            .cursor
            .as_deref()
            .map(str::parse::<usize>)
            .transpose()
            .map_err(|_| invalid())?
            .unwrap_or(0);
        let mut page = MergePreviewResult {
            outputs_digest: preview.outputs_digest,
            target_head: preview.target_head,
            target_state: preview.target_state,
            files: Vec::new(),
            next_cursor: None,
        };
        // Reserve space for the RPC envelope, escaped 64-character ID and cursor.
        let mut bytes = serde_json::to_vec(&page).map_err(|_| invalid())?.len() + 512;
        for file in preview.files.into_iter().skip(offset) {
            let item = PreviewFile {
                path: file.rel_path,
                in_scope: file.in_scope,
            };
            bytes += serde_json::to_vec(&item).map_err(|_| invalid())?.len() + 1;
            if bytes > MAX_RESPONSE_BYTES {
                if page.files.is_empty() {
                    return Err(invalid());
                }
                page.next_cursor = Some((offset + page.files.len()).to_string());
                break;
            }
            page.files.push(item);
        }
        Ok(page)
    }
}

// Keep the CCP projection typed without exporting desktop-only DTOs.
fn wire_view<T: serde::de::DeserializeOwned>(view: impl serde::Serialize) -> Result<T, AppError> {
    serde_json::to_value(view)
        .and_then(serde_json::from_value)
        .map_err(|_| invalid())
}

struct BatchSelection {
    id: String,
    project: String,
    worktree: Option<String>,
}

async fn authorized_batch(
    db: &Storage,
    scope: Vec<String>,
    p: EvidenceGetParams,
) -> Result<Option<BatchSelection>, AppError> {
    db.read(move |conn| {
        let tx = conn.unchecked_transaction().map_err(db_error)?;
        let (project, _) = authorize_run(&tx, &scope, &p.run_id, Some(&p.task_card_id))?;
        let batch = tx
            .query_row(
                "SELECT b.id,q.target_worktree_id FROM merge_queue_entries e
             JOIN merge_queue_batches b ON b.id=e.batch_id AND b.queue_id=e.queue_id
             JOIN merge_queues q ON q.id=e.queue_id
             WHERE q.project_id=?1 AND e.run_id=?2 AND e.task_card_id=?3
             AND (?4 IS NULL OR e.attempt=?4) AND (?5 IS NULL OR b.id=?5)
             ORDER BY e.attempt DESC,b.created_at DESC,b.id DESC LIMIT 1",
                params![project, p.run_id, p.task_card_id, p.attempt, p.batch_id],
                |r| {
                    Ok(BatchSelection {
                        id: r.get(0)?,
                        project: project.clone(),
                        worktree: r.get(1)?,
                    })
                },
            )
            .optional()
            .map_err(db_error)?;
        if p.batch_id.is_some() && batch.is_none() {
            return Err(outside());
        }
        Ok(batch)
    })
    .await
}

async fn authorize_project(
    db: &Storage,
    scopes: Vec<String>,
    project: String,
) -> Result<PathBuf, AppError> {
    db.read(move |conn| {
        let root: Option<String> = conn
            .query_row(
                "SELECT root_path FROM projects WHERE id=?1 AND archived_at IS NULL",
                [&project],
                |r| r.get(0),
            )
            .optional()
            .map_err(db_error)?;
        root.filter(|_| scopes.contains(&project))
            .map(PathBuf::from)
            .ok_or_else(outside)
    })
    .await
}

fn authorize_run(
    conn: &Connection,
    scopes: &[String],
    run: &str,
    card: Option<&str>,
) -> Result<(String, PathBuf), AppError> {
    conn.query_row(
        "SELECT p.id,p.root_path FROM orchestration_runs r
         JOIN projects p ON p.id=r.project_id AND p.archived_at IS NULL
         WHERE r.id=?1 AND (?2 IS NULL OR EXISTS (
            SELECT 1 FROM task_cards c WHERE c.run_id=r.id AND c.id=?2))",
        params![run, card],
        |r| {
            Ok((
                r.get::<_, String>(0)?,
                PathBuf::from(r.get::<_, String>(1)?),
            ))
        },
    )
    .optional()
    .map_err(db_error)?
    .filter(|(id, _)| scopes.contains(id))
    .ok_or_else(outside)
}

fn authorize_applying(
    conn: &Connection,
    project: &str,
    worktree: Option<&str>,
    dest: &Path,
) -> Result<(), AppError> {
    // Match sandbox_merges::applying_to, but a local first row cannot vouch for later rows.
    let path = dunce::simplified(dest).to_str().ok_or_else(outside)?;
    let (stored_path, collation, path) = if cfg!(windows) {
        (
            "replace(target_path, char(92), '/')",
            "NOCASE",
            path.replace('\\', "/"),
        )
    } else {
        ("target_path", "BINARY", path.to_owned())
    };
    let mut stmt = conn
        .prepare(&format!(
            "SELECT sm.id,r.project_id FROM sandbox_merges sm
         JOIN orchestration_runs r ON r.id=sm.run_id
         WHERE sm.state='applying' AND
         (sm.target_worktree_id=?1 OR {stored_path}=?2 COLLATE {collation})"
        ))
        .map_err(db_error)?;
    let mut rows = stmt.query(params![worktree, path]).map_err(db_error)?;
    while let Some(row) = rows.next().map_err(db_error)? {
        if row.get::<_, String>(1).map_err(db_error)? != project {
            return Err(outside());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::repo::sandbox_merges::applying_to;

    #[test]
    fn applying_path_matches_repository() -> Result<(), Box<dyn std::error::Error>> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(
            "CREATE TABLE sandbox_merges(id,run_id,state,target_worktree_id,target_path,created_at);
             CREATE TABLE orchestration_runs(id,project_id);
             INSERT INTO orchestration_runs VALUES('r','p2');
             INSERT INTO sandbox_merges VALUES('m','r','applying','w','project/src',1);",
        )?;
        for (target, path) in [
            (None, "project/src"),
            (None, "PROJECT/SRC"),
            (None, r"project\src"),
            (None, "other"),
            (Some("w"), "other"),
        ] {
            assert_eq!(
                applying_to(&db, target, path)?.is_some(),
                authorize_applying(&db, "p1", target, Path::new(path)).is_err(),
            );
        }
        Ok(())
    }
}
