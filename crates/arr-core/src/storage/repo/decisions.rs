use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ipc::dto::{DecisionChoiceKind, DecisionKind, DecisionOption, DecisionView},
    storage::{db::db_error, Storage},
};

use super::{
    encode_json, encode_tag, read_count, read_json, read_optional_json, read_optional_tag, read_tag,
};

pub(super) const COLUMNS: &str =
    "id, run_id, kind, state, task_card_id, step_id, anchor_span_id, title, context_json,
     options_json, choice, note, created_at, resolved_at, rev, choice_json, actor";

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DecisionActor {
    User,
    System,
}

pub struct NewDecision {
    pub id: String,
    pub kind: DecisionKind,
    pub task_card_id: Option<String>,
    pub step_id: Option<String>,
    pub anchor_span_id: Option<String>,
    pub title: String,
    pub context: String,
    pub options: Vec<DecisionOption>,
}

pub struct DecisionResolution {
    pub choice: DecisionChoiceKind,
    pub choice_json: Option<Value>,
    pub note: Option<String>,
    pub actor: DecisionActor,
}

pub enum DecisionWrite {
    Insert(NewDecision),
    Resolve {
        id: String,
        expected_rev: u64,
        resolution: DecisionResolution,
    },
    Supersede {
        id: String,
        expected_rev: u64,
    },
}

#[derive(Clone)]
pub struct DecisionRecord {
    pub run_id: String,
    pub view: DecisionView,
    pub choice_json: Option<Value>,
    pub actor: Option<DecisionActor>,
}

impl Storage {
    pub async fn resolve_decision(
        &self,
        id: &str,
        expected_rev: u64,
        choice: DecisionChoiceKind,
        choice_json: Option<Value>,
        note: Option<String>,
        actor: DecisionActor,
    ) -> Result<DecisionRecord, AppError> {
        let id = id.to_owned();
        let resolution = DecisionResolution {
            choice,
            choice_json,
            note,
            actor,
        };
        self.write(move |conn| {
            let tx = conn.transaction().map_err(db_error)?;
            let record = resolve(&tx, None, &id, expected_rev, &resolution, now_utc_ms())?;
            tx.commit().map_err(db_error)?;
            Ok(record)
        })
        .await
    }
}

pub(super) fn write(
    conn: &Connection,
    run_id: &str,
    decisions: Vec<DecisionWrite>,
    now: i64,
) -> Result<(), AppError> {
    for decision in decisions {
        match decision {
            DecisionWrite::Insert(decision) => {
                conn.execute(
                    "INSERT INTO decisions
                         (id, run_id, kind, state, task_card_id, step_id, anchor_span_id,
                          title, context_json, options_json, created_at)
                     VALUES (?1, ?2, ?3, 'pending', ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                    params![
                        decision.id,
                        run_id,
                        encode_tag(decision.kind)?,
                        decision.task_card_id,
                        decision.step_id,
                        decision.anchor_span_id,
                        decision.title,
                        encode_json(&decision.context)?,
                        encode_json(&decision.options)?,
                        now
                    ],
                )
                .map_err(|err| {
                    if err.sqlite_error().is_some_and(|err| {
                        err.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE
                    }) {
                        stale("A decision is already pending for this run")
                    } else {
                        db_error(err)
                    }
                })?;
            }
            DecisionWrite::Resolve {
                id,
                expected_rev,
                resolution,
            } => {
                resolve(conn, Some(run_id), &id, expected_rev, &resolution, now)?;
            }
            DecisionWrite::Supersede { id, expected_rev } => {
                let changed = conn
                    .execute(
                        "UPDATE decisions SET state = 'superseded', rev = rev + 1
                     WHERE id = ?1 AND rev = ?2 AND run_id = ?3 AND state = 'pending'",
                        params![id, i64::try_from(expected_rev).ok(), run_id],
                    )
                    .map_err(db_error)?;
                if changed == 0 {
                    return Err(stale("The pending decision has changed"));
                }
            }
        }
    }
    Ok(())
}

fn resolve(
    conn: &Connection,
    run_id: Option<&str>,
    id: &str,
    expected_rev: u64,
    resolution: &DecisionResolution,
    now: i64,
) -> Result<DecisionRecord, AppError> {
    conn.query_row(
        &format!(
            "UPDATE decisions SET state = 'resolved', choice = ?4, choice_json = ?5,
                    note = ?6, actor = ?7, resolved_at = ?8, rev = rev + 1
             WHERE id = ?1 AND rev = ?2 AND (?3 IS NULL OR run_id = ?3) AND state = 'pending'
             RETURNING {COLUMNS}"
        ),
        params![
            id,
            i64::try_from(expected_rev).ok(),
            run_id,
            encode_tag(resolution.choice)?,
            resolution
                .choice_json
                .as_ref()
                .map(encode_json)
                .transpose()?,
            resolution.note,
            encode_tag(resolution.actor)?,
            now
        ],
        decode,
    )
    .optional()
    .map_err(db_error)?
    .ok_or_else(|| stale("The pending decision has changed"))
}

fn stale(message: &'static str) -> AppError {
    AppError::new(ErrorCode::DecisionStale, message)
}

pub(super) fn for_run(conn: &Connection, run_id: &str) -> rusqlite::Result<Vec<DecisionView>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {COLUMNS} FROM decisions WHERE run_id = ?1 ORDER BY created_at, id",
    ))?;
    let rows = stmt.query_map([run_id], |row| Ok(decode(row)?.view))?;
    rows.collect()
}

pub(super) fn decode(row: &Row<'_>) -> rusqlite::Result<DecisionRecord> {
    Ok(DecisionRecord {
        run_id: row.get(1)?,
        view: DecisionView {
            id: row.get(0)?,
            kind: read_tag(row, 2)?,
            state: read_tag(row, 3)?,
            task_card_id: row.get(4)?,
            step_id: row.get(5)?,
            anchor_span_id: row.get(6)?,
            title: row.get(7)?,
            context: read_json(row, 8)?,
            options: read_json(row, 9)?,
            choice: read_optional_tag(row, 10)?,
            note: row.get(11)?,
            created_at: row.get(12)?,
            resolved_at: row.get(13)?,
            rev: read_count(row, 14)?,
        },
        choice_json: read_optional_json(row, 15)?,
        actor: read_optional_tag(row, 16)?,
    })
}
