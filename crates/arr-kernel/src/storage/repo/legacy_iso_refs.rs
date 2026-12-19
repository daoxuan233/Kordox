use arr_kernel_api::AuditOutcome;
use rusqlite::{params, Row, TransactionBehavior};
use serde_json::Value;

use crate::{
    approval::guard::Guard,
    clock::now_utc_ms,
    error::AppError,
    ipc::dto::{IsoRefOrigin, IsoRefState, RunnerKind, SpanState},
    storage::{db::db_error, Storage},
};

use super::{
    approval_audit::append_log, audit_logs::AuditEntry, encode_tag, read_optional_tag, read_tag,
};

pub struct LegacyIsoRef {
    pub project_id: String,
    pub ref_name: String,
    pub span_id: Option<String>,
    pub base_sha: String,
    pub origin: IsoRefOrigin,
    pub state: IsoRefState,
    pub remote_job_id: Option<String>,
    pub remote_state: Option<String>,
    pub release_reason: Option<String>,
    pub span_state: Option<SpanState>,
    pub span_runner: Option<RunnerKind>,
    pub span_job_id: Option<String>,
    pub created_at: i64,
}

impl Storage {
    /// Post-Git persistence is not an authorization attempt and must never audit a rejection.
    pub(crate) async fn record_legacy_ref_cleanup(
        &self,
        guard: Guard,
        project_id: String,
        deleted: Vec<String>,
        detail: Value,
    ) -> Result<(), AppError> {
        self.write(move |conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(db_error)?;
            let now = now_utc_ms();
            for id in deleted {
                tx.execute(
                    "UPDATE legacy_isolation_refs
                     SET state = 'gc_deleted', updated_at = ?3, released_at = ?3,
                         release_reason = 'confirmed_legacy_cleanup'
                     WHERE project_id = ?1 AND ref_name = ?2",
                    params![project_id, id, now],
                )
                .map_err(db_error)?;
            }
            let seq = guard.append(&tx, AuditOutcome::Succeeded, detail.clone())?;
            append_log(
                &tx,
                seq,
                AuditEntry {
                    actor: "user".into(),
                    action: "legacy_refs.cleanup".into(),
                    subject_type: Some("project".into()),
                    subject_id: Some(project_id),
                    payload: Some(detail),
                },
            )?;
            tx.commit().map_err(db_error)
        })
        .await
    }

    pub async fn list_refs(
        &self,
        state: Option<IsoRefState>,
    ) -> Result<Vec<LegacyIsoRef>, AppError> {
        self.read_refs(None, state).await
    }

    pub async fn list_project_refs(&self, project_id: &str) -> Result<Vec<LegacyIsoRef>, AppError> {
        self.read_refs(Some(project_id.to_owned()), None).await
    }

    async fn read_refs(
        &self,
        project_id: Option<String>,
        state: Option<IsoRefState>,
    ) -> Result<Vec<LegacyIsoRef>, AppError> {
        self.read(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT r.project_id, r.ref_name, r.span_id, r.base_sha, r.origin, r.state,
                        r.remote_job_id, r.release_reason, s.state, s.runner,
                        s.remote_job_id, s.remote_state, r.created_at
                 FROM legacy_isolation_refs r
                 LEFT JOIN execution_spans s ON s.id = r.span_id AND EXISTS
                     (SELECT 1 FROM sessions x WHERE x.project_id = r.project_id AND x.id = s.session_id)
                 WHERE (?1 IS NULL OR r.state = ?1) AND (?2 IS NULL OR r.project_id = ?2)
                 ORDER BY r.project_id, r.ref_name",
            ).map_err(db_error)?;
            let rows = stmt.query_map(params![state.map(encode_tag).transpose()?, project_id], decode).map_err(db_error)?;
            rows.collect::<rusqlite::Result<_>>().map_err(db_error)
        }).await
    }
}

fn decode(row: &Row<'_>) -> rusqlite::Result<LegacyIsoRef> {
    Ok(LegacyIsoRef {
        project_id: row.get(0)?,
        ref_name: row.get(1)?,
        span_id: row.get(2)?,
        base_sha: row.get(3)?,
        origin: read_tag(row, 4)?,
        state: read_tag(row, 5)?,
        remote_job_id: row.get(6)?,
        release_reason: row.get(7)?,
        span_state: read_optional_tag(row, 8)?,
        span_runner: read_optional_tag(row, 9)?,
        span_job_id: row.get(10)?,
        remote_state: row.get(11)?,
        created_at: row.get(12)?,
    })
}
