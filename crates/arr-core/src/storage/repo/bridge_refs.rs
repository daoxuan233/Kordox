use rusqlite::{params, Row};

use crate::{
    aliases::resolve::bridge_id_ok,
    clock::now_utc_ms,
    error::AppError,
    ipc::dto::{IsoRefOrigin, IsoRefState, RunnerKind, SpanState},
    storage::{db::db_error, Storage},
};

use super::{encode_tag, read_tag, require_changed};

pub struct NewBridgeRef {
    pub project_id: String,
    pub ref_name: String,
    pub span_id: Option<String>,
    pub base_sha: String,
    pub origin: IsoRefOrigin,
}

pub struct BridgeRef {
    pub project_id: String,
    pub ref_name: String,
    pub span_id: Option<String>,
    pub base_sha: String,
    pub origin: IsoRefOrigin,
    pub state: IsoRefState,
    pub remote_task_id: Option<String>,
    pub remote_state: Option<String>,
    pub release_reason: Option<String>,
    pub span_state: Option<SpanState>,
    pub span_runner: Option<RunnerKind>,
    pub span_task_id: Option<String>,
}

impl Storage {
    pub async fn record_ref(&self, record: NewBridgeRef) -> Result<bool, AppError> {
        self.write(move |conn| {
            let state = match record.origin {
                IsoRefOrigin::Recorded => IsoRefState::Held,
                IsoRefOrigin::LegacyInventory => IsoRefState::KeptUnknown,
            };
            let count = conn
                .execute(
                    "INSERT INTO bridge_isolation_refs
                  (project_id, ref_name, span_id, base_sha, origin, state,
                   remote_task_id, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6,
                   (SELECT remote_task_id FROM execution_spans WHERE id = ?3), ?7, ?7)
                 ON CONFLICT(project_id, ref_name) DO NOTHING",
                    params![
                        record.project_id,
                        record.ref_name,
                        record.span_id,
                        record.base_sha,
                        encode_tag(record.origin)?,
                        encode_tag(state)?,
                        now_utc_ms()
                    ],
                )
                .map_err(db_error)?;
            Ok(count == 1)
        })
        .await
    }

    pub async fn mark_ref(
        &self,
        project: &str,
        reference: &str,
        state: IsoRefState,
        reason: &str,
    ) -> Result<(), AppError> {
        let (project, reference, reason) =
            (project.to_owned(), reference.to_owned(), reason.to_owned());
        self.write(move |conn| {
            conn.execute(
                "UPDATE bridge_isolation_refs SET state = ?3, release_reason = ?4, updated_at = ?5,
                   released_at = CASE WHEN ?3 IN ('released', 'gc_deleted') THEN ?5 ELSE NULL END
                 WHERE project_id = ?1 AND ref_name = ?2 AND state NOT IN ('released', 'gc_deleted')",
                params![project, reference, encode_tag(state)?, reason, now_utc_ms()],
            ).map_err(db_error)?;
            Ok(())
        }).await
    }

    pub async fn list_refs(&self, state: Option<IsoRefState>) -> Result<Vec<BridgeRef>, AppError> {
        self.read_refs(None, state).await
    }

    pub async fn list_project_refs(&self, project_id: &str) -> Result<Vec<BridgeRef>, AppError> {
        self.read_refs(Some(project_id.to_owned()), None).await
    }

    async fn read_refs(
        &self,
        project_id: Option<String>,
        state: Option<IsoRefState>,
    ) -> Result<Vec<BridgeRef>, AppError> {
        self.read(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT r.project_id, r.ref_name, r.span_id, r.base_sha, r.origin, r.state,
                        r.remote_task_id, r.release_reason, s.state, s.runner,
                        s.remote_task_id, s.remote_state
                 FROM bridge_isolation_refs r
                 LEFT JOIN execution_spans s ON s.id = r.span_id AND EXISTS
                     (SELECT 1 FROM sessions x WHERE x.project_id = r.project_id AND x.id = s.session_id)
                 WHERE (?1 IS NULL OR r.state = ?1) AND (?2 IS NULL OR r.project_id = ?2)
                 ORDER BY r.project_id, r.ref_name",
            ).map_err(db_error)?;
            let rows = stmt.query_map(params![state.map(encode_tag).transpose()?, project_id], decode).map_err(db_error)?;
            rows.collect::<rusqlite::Result<_>>().map_err(db_error)
        }).await
    }

    pub async fn remember_ref_task(&self, span_id: &str, task_id: &str) -> Result<(), AppError> {
        let (span, task) = (span_id.to_owned(), task_id.to_owned());
        self.write(move |conn| {
            conn.execute(
                "UPDATE bridge_isolation_refs SET remote_task_id = ?2, updated_at = ?3
                 WHERE span_id = ?1 AND remote_task_id IS NULL",
                params![span, task, now_utc_ms()],
            )
            .map_err(db_error)?;
            Ok(())
        })
        .await
    }

    /// Update a persisted, already identified task, without overwriting a different task's receipt.
    pub async fn update_remote_state(
        &self,
        span_id: &str,
        task_id: &str,
        state: &str,
    ) -> Result<(), AppError> {
        let (span, task, state) = (span_id.to_owned(), task_id.to_owned(), state.to_owned());
        self.write(move |conn| {
            let tx = conn.transaction().map_err(db_error)?;
            let count = tx
                .execute(
                    "UPDATE execution_spans SET remote_state = ?3, rev = rev + 1
                 WHERE id = ?1 AND runner = 'mac-bridge' AND remote_task_id = ?2",
                    params![span, task, state],
                )
                .map_err(db_error)?;
            require_changed(count, "Bridge task")?;
            tx.execute(
                "UPDATE bridge_isolation_refs SET remote_task_id = ?2, updated_at = ?3
                 WHERE span_id = ?1 AND (remote_task_id IS NULL OR remote_task_id = ?2)",
                params![span, task, now_utc_ms()],
            )
            .map_err(db_error)?;
            tx.commit().map_err(db_error)
        })
        .await
    }
}

impl BridgeRef {
    pub fn released(&self) -> bool {
        matches!(self.state, IsoRefState::Released | IsoRefState::GcDeleted)
    }

    pub fn terminal(&self) -> bool {
        self.span_runner == Some(RunnerKind::MacBridge)
            && matches!(
                self.span_state,
                Some(SpanState::Done | SpanState::Failed | SpanState::Interrupted)
            )
            && self.span_id.as_ref().is_some_and(|id| {
                self.ref_name.strip_prefix("refs/heads/bridge-iso/") == Some(id.as_str())
            })
    }

    pub fn remote_terminal(&self) -> bool {
        self.remote_state.as_deref().is_some_and(remote_terminal)
            && self.span_task_id.as_deref().is_some_and(bridge_id_ok)
            && self
                .remote_task_id
                .as_ref()
                .is_none_or(|id| Some(id) == self.span_task_id.as_ref())
    }
}

pub fn remote_terminal(state: &str) -> bool {
    matches!(
        state,
        "done" | "failed" | "cancelled" | "merge_blocked" | "discarded"
    )
}

fn decode(row: &Row<'_>) -> rusqlite::Result<BridgeRef> {
    Ok(BridgeRef {
        project_id: row.get(0)?,
        ref_name: row.get(1)?,
        span_id: row.get(2)?,
        base_sha: row.get(3)?,
        origin: read_tag(row, 4)?,
        state: read_tag(row, 5)?,
        remote_task_id: row.get(6)?,
        release_reason: row.get(7)?,
        span_state: row
            .get::<_, Option<String>>(8)?
            .map(|_| read_tag(row, 8))
            .transpose()?,
        span_runner: row
            .get::<_, Option<String>>(9)?
            .map(|_| read_tag(row, 9))
            .transpose()?,
        span_task_id: row.get(10)?,
        remote_state: row.get(11)?,
    })
}
