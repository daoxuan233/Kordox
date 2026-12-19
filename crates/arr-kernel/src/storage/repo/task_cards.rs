use std::collections::HashMap;

use rusqlite::{params, Connection, Row};

use crate::{
    error::AppError,
    ipc::dto::{CardExecState, R3Limit, SandboxOutputView, TaskCardView},
    storage::db::db_error,
};

use super::{
    encode_json, encode_tag, read_count, read_json, read_optional_count, read_optional_tag,
    read_tag, require_changed,
};

/// Upsert the card fields. The database owns timestamps, rev and sandbox outputs.
pub type CardWrite = TaskCardView;

pub(super) fn write(
    conn: &Connection,
    run_id: &str,
    cards: Vec<CardWrite>,
    now: i64,
) -> Result<(), AppError> {
    let mut stmt = conn.prepare_cached(
        "INSERT INTO task_cards (id, run_id, card_key, seq, revision, title, goal, write_scope_json,
             acceptance_json, depends_on_json, effort_hint, stage, r2_result, r2_note,
             exec_state, attempts, r3_limit, r3_extra_rounds, created_at, updated_at, risk_flags_json,
             verify_state, verify_round, verify_mode)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15,
                 ?16, ?17, ?18, ?19, ?19, ?20, ?21, COALESCE(?22, 0), ?23)
         ON CONFLICT (id) DO UPDATE SET revision = excluded.revision, title = excluded.title,
             goal = excluded.goal, write_scope_json = excluded.write_scope_json,
             acceptance_json = excluded.acceptance_json, depends_on_json = excluded.depends_on_json,
             effort_hint = excluded.effort_hint, stage = excluded.stage, r2_result = excluded.r2_result,
             r2_note = excluded.r2_note, exec_state = excluded.exec_state, attempts = excluded.attempts,
             r3_limit = excluded.r3_limit, r3_extra_rounds = excluded.r3_extra_rounds,
             risk_flags_json = excluded.risk_flags_json,
             verify_state = CASE WHEN ?22 IS NOT NULL THEN excluded.verify_state ELSE task_cards.verify_state END,
             verify_round = COALESCE(?22, task_cards.verify_round),
             verify_mode = CASE WHEN ?22 IS NOT NULL THEN excluded.verify_mode ELSE task_cards.verify_mode END,
             updated_at = excluded.updated_at, rev = task_cards.rev + 1
         WHERE task_cards.run_id = excluded.run_id AND task_cards.seq = excluded.seq
           AND task_cards.card_key = excluded.card_key",
    ).map_err(db_error)?;
    for card in cards {
        // Legacy projections omit verify_round; do not overwrite verifier-owned state.
        let count = stmt
            .execute(params![
                card.id,
                run_id,
                card.card_key,
                card.seq,
                card.revision,
                card.title,
                card.goal,
                encode_json(&card.write_scope)?,
                encode_json(&card.acceptance)?,
                encode_json(&card.depends_on)?,
                card.effort_hint.map(encode_tag).transpose()?,
                encode_tag(card.stage)?,
                card.r2_result.map(encode_tag).transpose()?,
                card.r2_note,
                encode_tag(card.exec_state.persisted())?,
                card.attempts,
                card.r3_limit as u8,
                card.r3_extra_rounds,
                now,
                encode_json(&card.risk_flags)?,
                card.verify_state.map(encode_tag).transpose()?,
                card.verify_round,
                card.verify_mode.map(encode_tag).transpose()?,
            ])
            .map_err(db_error)?;
        require_changed(count, "Task card in this run")?;
    }
    Ok(())
}

pub(super) fn for_run(conn: &Connection, run_id: &str) -> rusqlite::Result<Vec<TaskCardView>> {
    let mut outputs: HashMap<String, Vec<_>> = HashMap::new();
    let mut stmt = conn.prepare(
        "SELECT o.task_card_id, o.rel_path, o.change_kind, o.in_scope, o.sha256, o.bytes, o.attempt
         FROM task_cards c JOIN sandbox_outputs o ON o.task_card_id = c.id AND o.run_id = c.run_id
         WHERE c.run_id = ?1 ORDER BY o.attempt, o.rel_path, o.id",
    )?;
    for output in stmt.query_map([run_id], |row| {
        Ok((
            row.get(0)?,
            SandboxOutputView {
                rel_path: row.get(1)?,
                change_kind: read_tag(row, 2)?,
                in_scope: row.get(3)?,
                sha256: row.get(4)?,
                bytes: read_optional_count(row, 5)?,
                attempt: row.get(6)?,
            },
        ))
    })? {
        let (id, output) = output?;
        outputs.entry(id).or_default().push(output);
    }
    let mut stmt = conn.prepare(
        "SELECT id, card_key, seq, revision, title, goal, write_scope_json, acceptance_json,
                depends_on_json, effort_hint, stage, r2_result, r2_note, exec_state, attempts,
                r3_limit, r3_extra_rounds, updated_at, rev, risk_flags_json, verify_state, verify_round, verify_mode
         FROM task_cards WHERE run_id = ?1 ORDER BY seq",
    )?;
    let rows = stmt.query_map([run_id], |row| decode(row, &mut outputs))?;
    rows.collect()
}

fn decode(
    row: &Row<'_>,
    outputs: &mut HashMap<String, Vec<SandboxOutputView>>,
) -> rusqlite::Result<TaskCardView> {
    let id = row.get(0)?;
    let limit = row.get::<_, u8>(15)?;
    let r3_limit = R3Limit::try_from(limit)
        .map_err(|_| rusqlite::Error::IntegralValueOutOfRange(15, i64::from(limit)))?;
    let verify_state = read_optional_tag(row, 20)?;
    Ok(TaskCardView {
        outputs: outputs.remove(&id).unwrap_or_default(),
        id,
        card_key: row.get(1)?,
        seq: row.get(2)?,
        revision: row.get(3)?,
        title: row.get(4)?,
        goal: row.get(5)?,
        write_scope: read_json(row, 6)?,
        acceptance: read_json(row, 7)?,
        depends_on: read_json(row, 8)?,
        effort_hint: read_optional_tag(row, 9)?,
        stage: read_tag(row, 10)?,
        r2_result: read_optional_tag(row, 11)?,
        r2_note: row.get(12)?,
        exec_state: read_tag::<CardExecState>(row, 13)?.project(verify_state),
        attempts: row.get(14)?,
        r3_limit,
        r3_extra_rounds: row.get(16)?,
        updated_at: row.get(17)?,
        rev: read_count(row, 18)?,
        risk_flags: read_json(row, 19)?,
        verify_state,
        verify_round: Some(row.get(21)?),
        verify_mode: read_optional_tag(row, 22)?,
    })
}
