use std::{path::Path, time::Duration};

use rusqlite::{params, Connection, OpenFlags, OptionalExtension, Row};

use crate::{
    clock::now_utc_ms,
    error::AppError,
    ipc::dto::{SandboxChangeKind, SandboxOutputView},
    sandbox::{violation, HarvestReport},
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
        let run = report.run_id.clone();
        let card = report.task_card_id.clone();
        let key = report.card_key.clone();
        let step = report.step_id.clone();
        let attempt = report.attempt;
        let diff = report.diff.clone();
        let seed_manifest_sha256 = report.seed_manifest_sha256.clone();
        let rows: Vec<_> = report
            .outputs
            .iter()
            .map(|output| (output.view.clone(), output.stored_rel.clone()))
            .collect();
        self.write(move |conn| {
            let tx = conn.transaction().map_err(db_error)?;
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
                "UPDATE orchestration_steps SET output_json = json_set(output_json, '$.diff', ?2)
                 WHERE id = ?1 AND json_type(output_json, '$.workflowNodeId') = 'text'",
                params![step, diff],
            )
            .map_err(db_error)?;
            tx.commit().map_err(db_error)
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
