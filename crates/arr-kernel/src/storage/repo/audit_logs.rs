use rusqlite::{params, Connection, Row};
use serde_json::{json, Value};

use crate::{
    clock::now_utc_ms,
    error::AppError,
    ids::new_id,
    ipc::dto::{AuditLogQueryReq, AuditLogQueryRes, AuditLogView},
    storage::{db::db_error, Storage},
};

use super::{encode_json, read_count, read_optional_json};

const COLUMNS: &str = "id, at, actor, action, subject_type, subject_id, payload_json";
const SCOPED_RUNS: &str = "WITH scoped_runs AS (
    SELECT id, turn_id FROM orchestration_runs
    WHERE (?1 IS NULL OR project_id = ?1) AND (?2 IS NULL OR id = ?2)
)";
const FILTERS: &str = "
    WHERE (?3 IS NULL OR subject_id = ?3)
      AND (?4 IS NULL OR actor = ?4)
      AND (?5 IS NULL OR action = ?5)
      AND ((?1 IS NULL AND ?2 IS NULL) OR subject_id IN (
          SELECT id FROM scoped_runs
          UNION ALL SELECT turn_id FROM scoped_runs
          UNION ALL SELECT id FROM orchestration_steps WHERE run_id IN (SELECT id FROM scoped_runs)
          UNION ALL SELECT id FROM task_cards WHERE run_id IN (SELECT id FROM scoped_runs)
          UNION ALL SELECT id FROM decisions WHERE run_id IN (SELECT id FROM scoped_runs)
          UNION ALL SELECT id FROM execution_spans WHERE turn_id IN (SELECT turn_id FROM scoped_runs)
          UNION ALL SELECT id FROM sessions WHERE ?2 IS NULL AND project_id = ?1
          UNION ALL SELECT t.id FROM turns t JOIN sessions s ON s.id = t.session_id
            WHERE ?2 IS NULL AND s.project_id = ?1
          UNION ALL SELECT e.id FROM execution_spans e JOIN sessions s ON s.id = e.session_id
            WHERE ?2 IS NULL AND s.project_id = ?1
          UNION ALL SELECT ?1 WHERE ?2 IS NULL AND ?1 IS NOT NULL
          UNION ALL SELECT ?2 WHERE ?1 IS NULL AND ?2 IS NOT NULL
      ))";

#[derive(Clone)]
pub struct AuditEntry {
    pub actor: String,
    pub action: String,
    pub subject_type: Option<String>,
    pub subject_id: Option<String>,
    /// Caller-supplied audit metadata must not include prompts or environment values.
    pub payload: Option<Value>,
}

#[derive(Clone)]
pub struct AuditRecord {
    pub id: String,
    pub at: i64,
    pub entry: AuditEntry,
}

impl Storage {
    pub async fn query_audit_logs(
        &self,
        req: AuditLogQueryReq,
    ) -> Result<AuditLogQueryRes, AppError> {
        self.read(move |conn| {
            let tx = conn.unchecked_transaction().map_err(db_error)?;
            let total = tx
                .query_row(
                    &format!("{SCOPED_RUNS} SELECT count(*) FROM audit_logs {FILTERS}"),
                    params![
                        req.project_id,
                        req.run_id,
                        req.subject_id,
                        req.actor,
                        req.action
                    ],
                    |row| read_count(row, 0),
                )
                .map_err(db_error)?;
            let items = read_page(&tx, &req, i64::from(req.limit.unwrap_or(50).clamp(1, 200)))?;
            tx.commit().map_err(db_error)?;
            Ok(AuditLogQueryRes { items, total })
        })
        .await
    }

    pub async fn append_audit_log(&self, entry: AuditEntry) -> Result<AuditRecord, AppError> {
        self.write(move |conn| insert(conn, entry)).await
    }

    pub async fn list_audit_logs(
        &self,
        subject_id: Option<&str>,
        limit: u32,
    ) -> Result<Vec<AuditRecord>, AppError> {
        let subject_id = subject_id.map(str::to_owned);
        self.read(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT id, at, actor, action, subject_type, subject_id, payload_json FROM audit_logs
                 WHERE (?1 IS NULL OR subject_id = ?1) ORDER BY at DESC, id DESC LIMIT ?2"
            ).map_err(db_error)?;
            let rows = stmt.query_map(params![subject_id, limit], decode).map_err(db_error)?;
            rows.collect::<rusqlite::Result<_>>().map_err(db_error)
        })
        .await
    }
}

pub(super) fn insert(conn: &Connection, entry: AuditEntry) -> Result<AuditRecord, AppError> {
    let id = new_id();
    let at = now_utc_ms();
    let payload = entry.payload.as_ref().map(encode_json).transpose()?;
    conn.execute(
        "INSERT INTO audit_logs (id, at, actor, action, subject_type, subject_id, payload_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            id,
            at,
            entry.actor,
            entry.action,
            entry.subject_type,
            entry.subject_id,
            payload
        ],
    )
    .map_err(db_error)?;
    Ok(AuditRecord { id, at, entry })
}

pub(crate) fn for_run(conn: &Connection, run_id: &str) -> Result<Vec<AuditLogView>, AppError> {
    read_page(
        conn,
        &AuditLogQueryReq {
            run_id: Some(run_id.into()),
            ..Default::default()
        },
        -1,
    )
}

fn read_page(
    conn: &Connection,
    req: &AuditLogQueryReq,
    limit: i64,
) -> Result<Vec<AuditLogView>, AppError> {
    let offset = i64::try_from(req.offset.unwrap_or(0)).unwrap_or(i64::MAX);
    let mut stmt = conn
        .prepare(&format!(
        "{SCOPED_RUNS} SELECT {COLUMNS} FROM audit_logs {FILTERS} ORDER BY at DESC, id DESC LIMIT ?6 OFFSET ?7"
    ))
        .map_err(db_error)?;
    let rows = stmt
        .query_map(
            params![
                req.project_id,
                req.run_id,
                req.subject_id,
                req.actor,
                req.action,
                limit,
                offset
            ],
            decode,
        )
        .map_err(db_error)?;
    rows.map(|row| row.map(redacted))
        .collect::<rusqlite::Result<_>>()
        .map_err(db_error)
}

fn redacted(record: AuditRecord) -> AuditLogView {
    let AuditEntry {
        actor,
        action,
        subject_type,
        subject_id,
        payload,
    } = record.entry;
    let payload = payload.map(|value| match action.as_str() {
        "interrupt_guard_triggered" => {
            value["rule"]
                .as_str()
                .and_then(|rule| {
                    crate::guard::rule_summary(rule).map(|summary| json!({
                "rule": rule, "summary": summary, "sourceSeq": value["sourceSeq"].as_u64(),
            }))
                })
                .unwrap_or_else(|| json!({"redacted": true}))
        }
        "interrupt_subordinates" => json!({"spanCount": value["spanCount"].as_u64()}),
        "interrupt_whole_run" => json!({"scope": value["scope"].as_str().unwrap_or("whole_run")}),
        "orch_export_bundle" => {
            json!({"filesCount": value["filesCount"].as_u64(), "bytes": value["bytes"].as_u64()})
        }
        "policy_updated" => json!({
            "previousPreset": match value["previousPreset"].as_str() {
                Some("strict") => Some("strict"),
                Some("standard") => Some("standard"),
                Some("custom") => Some("custom"),
                _ => None,
            },
            "placementRulesChanged": value["placementRulesChanged"].as_bool(),
            "passthroughChanged": value["passthroughChanged"].as_bool(),
        }),
        // Audit payloads are extensible. Do not forward arbitrary legacy or future fields.
        _ => json!({"redacted": true}),
    });
    AuditLogView {
        id: record.id,
        at: record.at,
        actor,
        action,
        subject_type,
        subject_id,
        payload,
    }
}

fn decode(row: &Row<'_>) -> rusqlite::Result<AuditRecord> {
    Ok(AuditRecord {
        id: row.get(0)?,
        at: row.get(1)?,
        entry: AuditEntry {
            actor: row.get(2)?,
            action: row.get(3)?,
            subject_type: row.get(4)?,
            subject_id: row.get(5)?,
            payload: read_optional_json(row, 6)?,
        },
    })
}
