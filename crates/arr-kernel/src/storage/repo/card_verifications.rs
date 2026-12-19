use arr_kernel_api::verify::{VerifyCheckStatus, VerifyLevel, MAX_VERIFY_EXCERPT_BYTES};
use rusqlite::{params, Row, TransactionBehavior};
use serde_json::json;

use crate::{
    error::{AppError, ErrorCode},
    ids::new_id,
    orchestrator::events::{Kind, Writer},
    storage::{db::db_error, Storage},
    verification::valid_check_id,
};

use super::{bind_count, encode_tag, read_optional_count, read_optional_tag, read_tag};

const COLUMNS: &str = "id, task_card_id, attempt, verify_round, profile_id, check_id, level,
    state, exit_code, duration_ms, log_sha256, log_bytes, excerpt, full_artifact_id, started_at, ended_at, harvest_sha";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CardVerification {
    pub id: String,
    pub task_card_id: String,
    pub attempt: u32,
    pub round: u32,
    pub profile_id: String,
    /// Absent on legacy records that cannot be reused by the verifier.
    pub harvest_sha: Option<String>,
    pub check_id: String,
    /// Absent only on rows written before level was persisted.
    pub level: Option<VerifyLevel>,
    pub status: VerifyCheckStatus,
    pub exit_code: Option<i32>,
    pub duration_ms: Option<u64>,
    pub log_sha256: Option<String>,
    pub log_bytes: Option<u64>,
    pub excerpt: Option<String>,
    pub full_artifact_id: Option<String>,
    pub started_at: i64,
    pub ended_at: Option<i64>,
}

impl Storage {
    pub async fn card_verifications_list(
        &self,
        req: crate::ipc::dto::CardVerificationsListReq,
    ) -> Result<Vec<crate::ipc::dto::CardVerificationView>, AppError> {
        self.read(move |conn| list(conn, req)).await
    }

    pub async fn insert_card_verification(
        &self,
        mut result: CardVerification,
    ) -> Result<CardVerification, AppError> {
        let level = result
            .level
            .ok_or_else(|| invalid("A new verification result needs a level"))?;
        if result.attempt == 0 || !valid_check_id(&result.check_id) {
            return Err(invalid("Invalid verification attempt or check ID"));
        }
        if !valid_result(&result) {
            return Err(invalid(
                "Invalid verification state, exit code, timestamp or excerpt",
            ));
        }
        if result
            .log_sha256
            .as_deref()
            .is_some_and(|hash| !super::verify_profiles::valid_sha256(hash))
        {
            return Err(invalid("Invalid verification log SHA-256"));
        }
        result.id = new_id();
        self.write(move |conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db_error)?;
            let bound = super::verify_profiles::bound_to_card(
                &tx,
                &result.task_card_id,
                result.attempt,
                result.round,
            )?;
            if bound
                .as_ref()
                .is_none_or(|profile| profile.id != result.profile_id)
            {
                return Err(invalid(
                    "Result must match the trusted run snapshot and current attempt/round",
                ));
            }
            let changed = tx
                .execute(
                    &format!(
                        "INSERT INTO card_verifications ({COLUMNS})
                 SELECT ?1, c.id, ?3, ?4, p.id, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17
                 FROM task_cards c JOIN orchestration_runs r ON r.id=c.run_id
                 JOIN verify_profiles p ON p.project_id=r.project_id AND p.id=?5
                 WHERE c.id=?2 AND r.verify_profile_id=p.id
                   AND c.exec_state='running' AND c.verify_state='running'
                   AND ?17 IS (SELECT w.harvest_sha FROM card_worktrees w
                       WHERE w.task_card_id=c.id AND w.run_id=r.id AND w.attempt=?3)
                   AND (?14 IS NULL OR EXISTS (SELECT 1 FROM artifacts a
                       WHERE a.id=?14 AND a.project_id=r.project_id))
                 ON CONFLICT(task_card_id, attempt, verify_round, check_id) DO UPDATE SET
                    id=excluded.id, profile_id=excluded.profile_id, level=excluded.level,
                    state=excluded.state, exit_code=excluded.exit_code, duration_ms=excluded.duration_ms,
                    log_sha256=excluded.log_sha256, log_bytes=excluded.log_bytes, excerpt=excluded.excerpt,
                    full_artifact_id=excluded.full_artifact_id, started_at=excluded.started_at,
                    ended_at=excluded.ended_at, harvest_sha=excluded.harvest_sha
                 WHERE excluded.harvest_sha IS NOT NULL AND
                    (card_verifications.harvest_sha IS NOT excluded.harvest_sha
                     OR card_verifications.profile_id != excluded.profile_id)"
                    ),
                    params![
                        result.id,
                        result.task_card_id,
                        result.attempt,
                        result.round,
                        result.profile_id,
                        result.check_id,
                        encode_tag(level)?,
                        encode_tag(result.status)?,
                        result.exit_code,
                        result.duration_ms.map(bind_count).transpose()?,
                        result.log_sha256,
                        result.log_bytes.map(bind_count).transpose()?,
                        result.excerpt,
                        result.full_artifact_id,
                        result.started_at,
                        result.ended_at,
                        result.harvest_sha
                    ],
                )
                .map_err(db_error)?;
            super::require_changed(changed, "Matching card, profile and artifact")?;
            let run: String = tx.query_row(
                "SELECT run_id FROM task_cards WHERE id=?1", [&result.task_card_id], |r| r.get(0),
            ).map_err(db_error)?;
            if let Some(writer) = Writer::new(&tx, &run, result.ended_at.unwrap_or(result.started_at))? {
                let kind = if result.status == VerifyCheckStatus::Running { Kind::VerifyStarted } else { Kind::VerifyFinished };
                writer.append(kind, json!({
                    "card":result.task_card_id,"attempt":result.attempt,"round":result.round,
                    "check":result.check_id,"status":result.status,"level":level,
                }), None)?;
                writer.checkpoint(false)?;
            }
            tx.commit().map_err(db_error)?;
            Ok(result)
        })
        .await
    }

    pub async fn card_verifications_for_round(
        &self,
        task_card_id: &str,
        attempt: u32,
        round: u32,
    ) -> Result<Vec<CardVerification>, AppError> {
        let task_card_id = task_card_id.to_owned();
        self.read(move |conn| {
            let mut stmt = conn
                .prepare(&format!(
                    "SELECT {COLUMNS} FROM card_verifications cv WHERE cv.task_card_id=?1
                     AND cv.attempt=?2 AND cv.verify_round=?3 AND EXISTS (
                         SELECT 1 FROM task_cards c JOIN orchestration_runs r ON r.id=c.run_id
                         JOIN verify_profiles p ON p.id=r.verify_profile_id AND p.project_id=r.project_id
                         WHERE c.id=cv.task_card_id AND cv.attempt<=c.attempts AND cv.profile_id=p.id
                     ) ORDER BY started_at, id"
                ))
                .map_err(db_error)?;
            let rows = stmt
                .query_map(params![task_card_id, attempt, round], decode)
                .map_err(db_error)?;
            rows.collect::<rusqlite::Result<_>>().map_err(db_error)
        })
        .await
    }
}

fn list(
    conn: &rusqlite::Connection,
    req: crate::ipc::dto::CardVerificationsListReq,
) -> Result<Vec<crate::ipc::dto::CardVerificationView>, AppError> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {COLUMNS} FROM card_verifications v WHERE task_card_id=?1
         AND (?2 IS NULL OR attempt=?2) AND (?3 IS NULL OR verify_round=?3)
         AND EXISTS (SELECT 1 FROM task_cards c JOIN orchestration_runs r ON r.id=c.run_id
           JOIN verify_profiles p ON p.id=r.verify_profile_id AND p.project_id=r.project_id
           WHERE c.id=v.task_card_id AND v.profile_id=p.id AND v.attempt<=c.attempts)
         ORDER BY attempt,verify_round,started_at,id"
        ))
        .map_err(db_error)?;
    let rows = stmt
        .query_map(params![req.task_card_id, req.attempt, req.round], decode)
        .map_err(db_error)?;
    rows.map(|row| {
        let v = row.map_err(db_error)?;
        Ok(crate::ipc::dto::CardVerificationView {
            id: v.id,
            task_card_id: v.task_card_id,
            attempt: v.attempt,
            round: v.round,
            profile_id: v.profile_id,
            harvest_sha: v.harvest_sha,
            check_id: v.check_id,
            level: v.level.map(encode_tag).transpose()?,
            status: encode_tag(v.status)?,
            exit_code: v.exit_code,
            duration_ms: v.duration_ms,
            excerpt: v.excerpt,
            full_artifact_id: v.full_artifact_id,
            started_at: v.started_at,
            ended_at: v.ended_at,
        })
    })
    .collect()
}

fn decode(row: &Row<'_>) -> rusqlite::Result<CardVerification> {
    let result = CardVerification {
        id: row.get(0)?,
        task_card_id: row.get(1)?,
        attempt: row.get(2)?,
        round: row.get(3)?,
        profile_id: row.get(4)?,
        check_id: row.get(5)?,
        level: read_optional_tag(row, 6)?,
        status: read_tag(row, 7)?,
        exit_code: row.get(8)?,
        duration_ms: read_optional_count(row, 9)?,
        log_sha256: row.get(10)?,
        log_bytes: read_optional_count(row, 11)?,
        excerpt: row.get(12)?,
        full_artifact_id: row.get(13)?,
        started_at: row.get(14)?,
        ended_at: row.get(15)?,
        harvest_sha: row.get(16)?,
    };
    if !valid_result(&result) {
        return Err(rusqlite::Error::InvalidQuery);
    }
    Ok(result)
}

fn valid_result(result: &CardVerification) -> bool {
    use VerifyCheckStatus::*;
    let status_matches = match result.status {
        Passed => result.exit_code == Some(0),
        Failed => result.exit_code.is_some_and(|code| code != 0),
        Running | TimedOut | Skipped | Errored => result.exit_code.is_none(),
    };
    status_matches
        && if result.status == Running {
            result.ended_at.is_none()
        } else {
            result.ended_at.is_some_and(|end| end >= result.started_at)
        }
        && result
            .excerpt
            .as_ref()
            .is_none_or(|text| text.len() <= MAX_VERIFY_EXCERPT_BYTES && !text.contains('\0'))
}

fn invalid(message: &'static str) -> AppError {
    AppError::new(ErrorCode::InvalidArgument, message)
}
