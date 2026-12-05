use rusqlite::Connection;
use serde::Serialize;
use serde_json::Value;

use crate::{
    clock::now_utc_ms,
    error::AppError,
    ipc::dto::{
        AuditLogView, BoardSnapshotReq, DecisionView, OrchestrationRunView, WorkBoardSnapshot,
    },
    telemetry::workboard,
};

use super::{
    db::db_error,
    repo::{audit_logs, board, decisions::DecisionActor, orchestration::run_view, read_count},
    Storage,
};

pub(crate) struct Replay<'a> {
    conn: &'a Connection,
    pub at: i64,
    pub run: OrchestrationRunView,
    pub workflow_diffs: std::collections::BTreeMap<String, String>,
    pub reply: Option<String>,
    pub project_root: String,
    pub decisions: Vec<ReplayDecision>,
    pub board: WorkBoardSnapshot,
    pub audit: Vec<AuditLogView>,
    pub spans: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReplayDecision {
    #[serde(flatten)]
    view: DecisionView,
    actor: Option<DecisionActor>,
    choice_data: Option<Value>,
}

#[derive(Serialize)]
pub(crate) struct ReplayLine {
    pub stream: String,
    pub seq: u64,
    pub ts: i64,
    pub line: String,
}

impl Replay<'_> {
    pub fn each_line(
        &self,
        span: &str,
        mut write: impl FnMut(ReplayLine) -> Result<(), AppError>,
    ) -> Result<(), AppError> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT stream, seq, received_at, line FROM agent_transcripts WHERE span_id = ?1 ORDER BY seq"
        ).map_err(db_error)?;
        let rows = stmt
            .query_map([span], |row| {
                Ok(ReplayLine {
                    stream: row.get(0)?,
                    seq: read_count(row, 1)?,
                    ts: row.get(2)?,
                    line: row.get(3)?,
                })
            })
            .map_err(db_error)?;
        for row in rows {
            write(row.map_err(db_error)?)?;
        }
        Ok(())
    }
}

impl Storage {
    /// Keep all replay entries on one SQLite read snapshot, including a live run.
    pub(crate) async fn with_replay<T: Send + 'static>(
        &self,
        run_id: String,
        consume: impl FnOnce(Replay<'_>) -> Result<T, AppError> + Send + 'static,
    ) -> Result<T, AppError> {
        self.read(move |conn| {
            let tx = conn.unchecked_transaction().map_err(db_error)?;
            let run = run_view(&tx, &run_id)?;
            let mut workflow_diffs = std::collections::BTreeMap::new();
            if run.workflow_template.is_some() {
                let mut stmt = tx.prepare(
                    "SELECT id, json_extract(output_json, '$.diff') FROM orchestration_steps
                     WHERE run_id = ?1 AND json_type(output_json, '$.diff') = 'text'",
                ).map_err(db_error)?;
                let rows = stmt.query_map([&run_id], |row| Ok((row.get(0)?, row.get(1)?))).map_err(db_error)?;
                for row in rows {
                    let (id, diff) = row.map_err(db_error)?;
                    workflow_diffs.insert(id, diff);
                }
            }
            let at = now_utc_ms();
            let (reply, project_root) = tx.query_row(
                "SELECT t.reply_text, p.root_path FROM orchestration_runs r
                 JOIN turns t ON t.id = r.turn_id JOIN projects p ON p.id = r.project_id WHERE r.id = ?1",
                [&run_id], |row| Ok((row.get(0)?, row.get(1)?)),
            ).map_err(db_error)?;
            let rows = board::read_rows(&tx, &BoardSnapshotReq {
                project_id: Some(run.project_id.clone()), session_id: Some(run.session_id.clone()),
                limit: 1, since: None, only_waiting: false,
            }, Some(&run_id))?;
            let decisions = rows.decisions.iter().map(|d| ReplayDecision {
                view: d.view.clone(), actor: d.actor, choice_data: d.choice_json.clone(),
            }).collect();
            let mut spans: Vec<_> = rows.spans.iter().map(|s| s.view.id.clone()).collect();
            spans.sort();
            let board = workboard::assemble(rows, [(run_id.clone(), run.clone())].into(), at);
            let audit = audit_logs::for_run(&tx, &run_id)?;
            let result = consume(Replay { conn: &tx, at, run, workflow_diffs, reply, project_root, decisions, board, audit, spans })?;
            tx.commit().map_err(db_error)?;
            Ok(result)
        }).await
    }
}
