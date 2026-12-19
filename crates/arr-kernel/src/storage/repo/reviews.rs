use rusqlite::{params, Connection};

use crate::{error::AppError, ipc::dto::ReviewRoundView, storage::db::db_error};

use super::{encode_json, encode_tag, read_json, read_optional_tag, read_tag, require_changed};

/// Upsert a review by stable ID, e.g. to attach its verdict when the reviewer finishes.
pub type ReviewWrite = ReviewRoundView;

pub(super) fn write(
    conn: &Connection,
    run_id: &str,
    reviews: Vec<ReviewWrite>,
) -> Result<(), AppError> {
    let mut stmt = conn.prepare_cached(
        "INSERT INTO review_rounds (id, run_id, gate, round, reviewer_role, reviewer_step_id,
             subject_step_id, task_card_id, verdict, points_json, authorized_by_decision_id,
             created_at, decided_at, reviewer_slot)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, COALESCE(?14, 'reviewer'))
         ON CONFLICT (id) DO UPDATE SET verdict = excluded.verdict, points_json = excluded.points_json,
             decided_at = excluded.decided_at, reviewer_slot = COALESCE(?14, review_rounds.reviewer_slot)
         WHERE review_rounds.run_id = excluded.run_id
           AND review_rounds.reviewer_step_id = excluded.reviewer_step_id
           AND review_rounds.task_card_id IS excluded.task_card_id",
    ).map_err(db_error)?;
    for review in reviews {
        let changed = stmt
            .execute(params![
                review.id,
                run_id,
                encode_tag(review.gate)?,
                review.round,
                encode_tag(review.reviewer_role)?,
                review.reviewer_step_id,
                review.subject_step_id,
                review.task_card_id,
                review.verdict.map(encode_tag).transpose()?,
                encode_json(&review.points)?,
                review.authorized_by_decision_id,
                review.created_at,
                review.decided_at,
                review.reviewer_slot.map(encode_tag).transpose()?,
            ])
            .map_err(db_error)?;
        require_changed(changed, "Review in this run")?;
    }
    Ok(())
}

pub(super) fn for_run(conn: &Connection, run_id: &str) -> rusqlite::Result<Vec<ReviewRoundView>> {
    let mut stmt = conn.prepare(
        "SELECT id, gate, round, reviewer_role, reviewer_step_id, subject_step_id, task_card_id,
                verdict, points_json, authorized_by_decision_id, created_at, decided_at, reviewer_slot
         FROM review_rounds WHERE run_id = ?1 ORDER BY gate, round, created_at, id",
    )?;
    let rows = stmt.query_map([run_id], |row| {
        Ok(ReviewRoundView {
            id: row.get(0)?,
            gate: read_tag(row, 1)?,
            round: row.get(2)?,
            reviewer_role: read_tag(row, 3)?,
            reviewer_step_id: row.get(4)?,
            subject_step_id: row.get(5)?,
            task_card_id: row.get(6)?,
            verdict: read_optional_tag(row, 7)?,
            points: read_json(row, 8)?,
            authorized_by_decision_id: row.get(9)?,
            created_at: row.get(10)?,
            decided_at: row.get(11)?,
            reviewer_slot: read_optional_tag(row, 12)?,
        })
    })?;
    rows.collect()
}
