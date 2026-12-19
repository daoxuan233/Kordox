use std::{path::Path, time::Duration};

use rusqlite::{params, Connection, OpenFlags, OptionalExtension, Row};

use crate::{
    clock::now_utc_ms,
    error::AppError,
    ipc::dto::{SandboxChangeKind, SandboxOutputView},
    sandbox::{violation, DiffArchiveRef, HarvestReport},
    storage::{db::db_error, Storage},
};

use super::{bind_count, read_optional_count, read_tag};

const VIEW_COLUMNS: &str = "o.rel_path, o.change_kind, o.in_scope, o.sha256, o.bytes, o.attempt";

pub struct StoredSandboxOutput {
    pub view: SandboxOutputView,
    pub project_id: String,
    pub card_key: String,
    pub stored_rel: Option<String>,
}

impl Storage {
    pub async fn record_outputs(&self, report: &HarvestReport) -> Result<(), AppError> {
        use crate::orchestrator::events::{self, Kind};
        use rusqlite::TransactionBehavior;
        use serde_json::json;

        let run = report.run_id.clone();
        let card = report.task_card_id.clone();
        let key = report.card_key.clone();
        let step = report.step_id.clone();
        let attempt = report.attempt;
        let diff = report.diff.clone();
        let archive = serde_json::to_string(&report.diff_archive)
            .map_err(|_| violation("Could not encode diff archive reference"))?;
        let seed_manifest_sha256 = report.seed_manifest_sha256.clone();
        let rows: Vec<_> = report
            .outputs
            .iter()
            .map(|output| (output.view.clone(), output.stored_rel.clone()))
            .collect();
        self.write(move |conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(db_error)?;
            let belongs = tx
                .query_row(
                    "SELECT EXISTS (
                    SELECT 1 FROM orchestration_steps s JOIN task_cards c ON c.id = s.task_card_id
                    WHERE s.id = ?1 AND s.run_id = ?2 AND c.run_id = ?2
                      AND c.id = ?3 AND c.card_key = ?4 AND s.attempt = ?5 AND s.kind = 'execution'
                )",
                    params![step, run, card, key, attempt],
                    |row| row.get::<_, bool>(0),
                )
                .map_err(db_error)?;
            if !belongs {
                return Err(violation(
                    "Sandbox output does not match its execution step",
                ));
            }
            let now = now_utc_ms();
            let output_count = rows.len();
            {
                let mut insert = tx
                    .prepare_cached(
                        "INSERT INTO sandbox_outputs
                       (id, run_id, task_card_id, step_id, attempt, rel_path, change_kind,
                        in_scope, sha256, bytes, stored_rel, created_at, seed_manifest_sha256)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
                    )
                    .map_err(db_error)?;
                for (view, stored) in rows {
                    let (kind, valid) = match view.change_kind {
                        SandboxChangeKind::Deleted => (
                            "deleted",
                            view.sha256.is_none() && view.bytes.is_none() && stored.is_none(),
                        ),
                        kind @ (SandboxChangeKind::Added | SandboxChangeKind::Modified) => (
                            if kind == SandboxChangeKind::Added {
                                "added"
                            } else {
                                "modified"
                            },
                            view.sha256.is_some()
                                && view.bytes.is_some()
                                && stored.as_deref()
                                    == Some(&format!(
                                        "{run}/{key}/a{attempt}/files/{}",
                                        view.rel_path
                                    )),
                        ),
                    };
                    if view.attempt != attempt || !valid {
                        return Err(violation("Inconsistent sandbox output manifest"));
                    }
                    insert
                        .execute(params![
                            crate::ids::new_id(),
                            run,
                            card,
                            step,
                            attempt,
                            view.rel_path,
                            kind,
                            view.in_scope,
                            view.sha256,
                            view.bytes.map(bind_count).transpose()?,
                            stored,
                            now,
                            seed_manifest_sha256
                        ])
                        .map_err(db_error)?;
                }
            }
            // Keep workflow input diffs with their output manifest even if the app
            // closes between the span finishing and the scheduler seeing the result.
            tx.execute(
                "UPDATE orchestration_steps SET output_json =
                   CASE WHEN json_type(output_json, '$.workflowNodeId') = 'text'
                     THEN json_set(output_json, '$.diff', ?2, '$.diffArchive', json(?3))
                     WHEN ?3 != 'null'
                     THEN json_set(COALESCE(output_json, '{}'), '$.diffArchive', json(?3))
                     ELSE output_json END
                 WHERE id = ?1",
                params![step, diff, archive],
            )
            .map_err(db_error)?;
            if let Some(writer) = events::Writer::new(&tx, &run, now)? {
                writer.append(
                    Kind::HarvestRecorded,
                    json!({
                        "taskCardId": card,
                        "cardKey": key,
                        "stepId": step,
                        "attempt": attempt,
                        "outputCount": output_count,
                    }),
                    None,
                )?;
                writer.checkpoint(false)?;
            }
            tx.commit().map_err(db_error)
        })
        .await
    }

    pub(crate) async fn execution_archive(
        &self,
        run: &str,
        card: &str,
        attempt: u32,
    ) -> Result<DiffArchiveRef, AppError> {
        let (run, card) = (run.to_owned(), card.to_owned());
        self.read(move |conn| {
            // Classic (non-workflow) checkpoints replace the entire output
            // object. Their independently persisted receipt carries the same
            // reference. A missing workflow reference must still fail closed.
            let raw: String = conn
                .query_row(
                    "SELECT CASE
                       WHEN json_type(s.output_json, '$.diffArchive') IS NULL
                         AND json_type(s.output_json, '$.workflowNodeId') IS NULL
                       THEN json_extract(w.integrity_json, '$.diffArchive')
                       ELSE json_extract(s.output_json, '$.diffArchive') END
                     FROM orchestration_steps s JOIN task_cards c ON c.id=s.task_card_id
                     JOIN card_worktrees w ON w.task_card_id=c.id AND w.run_id=c.run_id
                       AND w.attempt=s.attempt AND w.harvest_sha IS NOT NULL
                     WHERE s.run_id=?1 AND c.run_id=?1 AND c.card_key=?2 AND s.attempt=?3
                       AND s.kind='execution'",
                    params![run, card, attempt],
                    |row| row.get::<_, Option<String>>(0),
                )
                .optional()
                .map_err(db_error)?
                .flatten()
                .ok_or_else(arr_kernel_api::context::incomplete)?;
            serde_json::from_str(&raw).map_err(|_| violation("Invalid diff archive reference"))
        })
        .await
    }

    pub(crate) async fn seed_review_outputs(
        &self,
        run: &str,
        card: &str,
        attempt: u32,
    ) -> Result<Vec<(SandboxOutputView, Option<String>)>, AppError> {
        let (run, card) = (run.to_owned(), card.to_owned());
        self.read(move |conn| {
            let sql = format!(
                "SELECT {VIEW_COLUMNS}, o.seed_manifest_sha256
                 FROM sandbox_outputs o JOIN task_cards c
                   ON c.id = o.task_card_id AND c.run_id = o.run_id
                 WHERE o.run_id = ?1 AND c.card_key = ?2 AND o.attempt = ?3
                 ORDER BY o.rel_path"
            );
            let mut stmt = conn.prepare_cached(&sql).map_err(db_error)?;
            let rows = stmt
                .query_map(params![run, card, attempt], |row| {
                    Ok((view_from_row(row)?, row.get(6)?))
                })
                .map_err(db_error)?;
            rows.collect::<rusqlite::Result<_>>().map_err(db_error)
        })
        .await
    }

    pub async fn outputs_for_card(
        &self,
        task_card_id: &str,
    ) -> Result<Vec<SandboxOutputView>, AppError> {
        let card = task_card_id.to_owned();
        self.read(move |conn| {
            let sql = format!(
                "SELECT {VIEW_COLUMNS} FROM sandbox_outputs o
                 WHERE o.task_card_id = ?1 ORDER BY o.attempt, o.rel_path, o.step_id"
            );
            let mut statement = conn.prepare_cached(&sql).map_err(db_error)?;
            let rows = statement
                .query_map([card], view_from_row)
                .map_err(db_error)?;
            rows.collect::<rusqlite::Result<_>>().map_err(db_error)
        })
        .await
    }

    pub async fn find_output(
        &self,
        run_id: &str,
        task_card_id: &str,
        rel_path: &str,
        attempt: Option<u32>,
    ) -> Result<Option<StoredSandboxOutput>, AppError> {
        let (run, card, rel) = (
            run_id.to_owned(),
            task_card_id.to_owned(),
            rel_path.to_owned(),
        );
        self.read(move |conn| find(conn, &run, &card, &rel, attempt))
            .await
    }

    pub(crate) async fn sandbox_cleanup_candidates(
        &self,
        cutoff: i64,
    ) -> Result<(Vec<String>, Vec<String>), AppError> {
        self.read(move |conn| {
            let mut runs = conn.prepare_cached(
                "SELECT id FROM orchestration_runs
                 WHERE state IN ('completed', 'failed', 'cancelled') AND ended_at <= ?1 ORDER BY id"
            ).map_err(db_error)?;
            let runs = runs
                .query_map([cutoff], |row| row.get(0))
                .map_err(db_error)?
                .collect::<rusqlite::Result<_>>()
                .map_err(db_error)?;
            let mut projects = conn
                .prepare_cached("SELECT root_path FROM projects")
                .map_err(db_error)?;
            let projects = projects
                .query_map([], |row| row.get(0))
                .map_err(db_error)?
                .collect::<rusqlite::Result<_>>()
                .map_err(db_error)?;
            Ok((runs, projects))
        })
        .await
    }
}

// The frozen SandboxStore trait is synchronous. Its direct caller uses a
// read-only connection; the async IPC path uses the normal Storage read pool.
pub(crate) fn find_sync(
    db: &Path,
    run_id: &str,
    task_card_id: &str,
    rel_path: &str,
    attempt: Option<u32>,
) -> Result<Option<StoredSandboxOutput>, AppError> {
    let conn =
        Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(db_error)?;
    conn.busy_timeout(Duration::from_secs(5))
        .map_err(db_error)?;
    find(&conn, run_id, task_card_id, rel_path, attempt)
}

fn find(
    conn: &Connection,
    run_id: &str,
    task_card_id: &str,
    rel_path: &str,
    attempt: Option<u32>,
) -> Result<Option<StoredSandboxOutput>, AppError> {
    let sql = format!(
        "SELECT {VIEW_COLUMNS}, r.project_id, c.card_key, o.stored_rel
           FROM sandbox_outputs o
           JOIN orchestration_runs r ON r.id = o.run_id
           JOIN task_cards c ON c.id = o.task_card_id AND c.run_id = r.id
          WHERE o.run_id = ?1 AND o.task_card_id = ?2 AND o.rel_path = ?3
            AND (?4 IS NULL OR o.attempt = ?4)
          ORDER BY o.attempt DESC, o.created_at DESC, o.id DESC LIMIT 1"
    );
    conn.prepare_cached(&sql)
        .map_err(db_error)?
        .query_row(params![run_id, task_card_id, rel_path, attempt], |row| {
            Ok(StoredSandboxOutput {
                view: view_from_row(row)?,
                project_id: row.get(6)?,
                card_key: row.get(7)?,
                stored_rel: row.get(8)?,
            })
        })
        .optional()
        .map_err(db_error)
}

pub(super) fn view_from_row(row: &Row<'_>) -> rusqlite::Result<SandboxOutputView> {
    Ok(SandboxOutputView {
        rel_path: row.get(0)?,
        change_kind: read_tag(row, 1)?,
        in_scope: row.get(2)?,
        sha256: row.get(3)?,
        bytes: read_optional_count(row, 4)?,
        attempt: row.get(5)?,
    })
}
