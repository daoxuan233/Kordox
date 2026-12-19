//! Run-local storage cleanup. No product deletion entry point is registered.

use rusqlite::{Connection, TransactionBehavior};

use super::require_changed;
use crate::{
    error::AppError,
    storage::db::{db_error, db_unavailable},
};

/// Delete only the run and its dependents, not the owning session or queue history.
/// A surviving external reference (e.g. a shared target worktree) aborts the transaction.
pub fn delete_run(conn: &mut Connection, run_id: &str) -> Result<(), AppError> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_error)?;
    if !tx
        .pragma_query_value(None, "foreign_keys", |row| row.get::<_, bool>(0))
        .map_err(db_error)?
    {
        return Err(db_unavailable("Run cleanup requires foreign keys"));
    }
    tx.pragma_update(None, "defer_foreign_keys", true)
        .map_err(db_error)?;

    // Remove pre-M4 NO ACTION dependents first. M4 references to these rows
    // remain deferred until deleting their owning run cascades through them.
    for sql in [
        "DELETE FROM bundle_transfers WHERE bundle_id IN
            (SELECT id FROM context_bundles WHERE run_id = ?1)",
        "DELETE FROM context_bundles WHERE run_id = ?1",
        "DELETE FROM harvest_findings WHERE card_worktree_id IN
            (SELECT id FROM card_worktrees WHERE run_id = ?1)",
        "DELETE FROM card_verifications WHERE task_card_id IN
            (SELECT id FROM task_cards WHERE run_id = ?1)",
        "DELETE FROM sandbox_merges WHERE run_id = ?1",
        "DELETE FROM sandbox_outputs WHERE run_id = ?1",
        "DELETE FROM review_rounds WHERE run_id = ?1",
        "DELETE FROM decisions WHERE run_id = ?1",
        "DELETE FROM orchestration_steps WHERE run_id = ?1",
        "DELETE FROM card_worktrees WHERE run_id = ?1",
        "DELETE FROM task_cards WHERE run_id = ?1",
        "DELETE FROM project_worktrees WHERE run_id = ?1",
    ] {
        tx.execute(sql, [run_id]).map_err(db_error)?;
    }

    // Only this cascade may remove sealed evidence, event blobs and events.
    // The batch has no run owner; other runs' entries and evidence survive.
    let deleted = tx
        .execute("DELETE FROM orchestration_runs WHERE id = ?1", [run_id])
        .map_err(db_error)?;
    require_changed(deleted, "Run")?;
    if tx
        .prepare("PRAGMA foreign_key_check")
        .map_err(db_error)?
        .exists([])
        .map_err(db_error)?
    {
        return Err(db_unavailable("Run cleanup left foreign key references"));
    }
    tx.commit().map_err(db_error)
}
