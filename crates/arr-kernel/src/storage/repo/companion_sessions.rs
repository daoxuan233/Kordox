#![allow(dead_code, reason = "Wired into Companion by M2-B05")]

use rusqlite::{params, Connection};

use super::require_changed;
use crate::{error::AppError, storage::db::db_error};

const TOUCH_INTERVAL_MS: i64 = 60_000;

pub(crate) struct OpenSession {
    pub id: String,
    pub device_id: String,
    pub path: String,
    pub created_at: i64,
    pub last_request_at: i64,
}

#[derive(Clone, Copy)]
pub(crate) enum CloseReason {
    Idle,
    MaxAge,
    Revoked,
    SelfRevoked,
    AppExit,
    PathSwitch,
    ClientClose,
    ProtocolError,
    Rekey,
}

impl CloseReason {
    fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::MaxAge => "max_age",
            Self::Revoked => "revoked",
            Self::SelfRevoked => "self_revoked",
            Self::AppExit => "app_exit",
            Self::PathSwitch => "path_switch",
            Self::ClientClose => "client_close",
            Self::ProtocolError => "protocol_error",
            Self::Rekey => "rekey",
        }
    }
}

pub(crate) fn open(
    conn: &Connection,
    id: &[u8; 16],
    device_id: &str,
    path: &str,
    now: i64,
) -> Result<(), AppError> {
    require_changed(
        conn.execute(
            "INSERT INTO companion_sessions (id, device_id, path, created_at, last_request_at)
             SELECT ?1, id, ?3, ?4, ?4 FROM companion_devices WHERE id = ?2 AND revoked_at IS NULL",
            params![hex::encode(id), device_id, path, now],
        )
        .map_err(db_error)?,
        "Active companion device",
    )
}

pub(crate) fn touch(conn: &Connection, id: &[u8; 16], now: i64) -> Result<bool, AppError> {
    let Some(latest_due) = now.checked_sub(TOUCH_INTERVAL_MS) else {
        return Ok(false);
    };
    conn.execute(
        "UPDATE companion_sessions SET last_request_at = ?2
         WHERE id = ?1 AND closed_at IS NULL AND last_request_at <= ?3",
        params![hex::encode(id), now, latest_due],
    )
    .map(|changed| changed != 0)
    .map_err(db_error)
}

pub(crate) fn close(
    conn: &Connection,
    id: &[u8; 16],
    reason: CloseReason,
    now: i64,
) -> Result<bool, AppError> {
    conn.execute(
        "UPDATE companion_sessions SET closed_at = ?2, close_reason = ?3
         WHERE id = ?1 AND closed_at IS NULL",
        params![hex::encode(id), now, reason.as_str()],
    )
    .map(|changed| changed != 0)
    .map_err(db_error)
}

pub(crate) fn close_all_for_device(
    conn: &Connection,
    device_id: &str,
    reason: CloseReason,
    now: i64,
) -> Result<usize, AppError> {
    conn.execute(
        "UPDATE companion_sessions SET closed_at = ?2, close_reason = ?3
         WHERE device_id = ?1 AND closed_at IS NULL",
        params![device_id, now, reason.as_str()],
    )
    .map_err(db_error)
}

pub(crate) fn list_open(
    conn: &Connection,
    device_id: Option<&str>,
) -> Result<Vec<OpenSession>, AppError> {
    let mut stmt = conn
        .prepare(
            "SELECT id, device_id, path, created_at, last_request_at FROM companion_sessions
             WHERE closed_at IS NULL AND (?1 IS NULL OR device_id = ?1) ORDER BY created_at, id",
        )
        .map_err(db_error)?;
    let rows = stmt
        .query_map([device_id], |row| {
            Ok(OpenSession {
                id: row.get(0)?,
                device_id: row.get(1)?,
                path: row.get(2)?,
                created_at: row.get(3)?,
                last_request_at: row.get(4)?,
            })
        })
        .map_err(db_error)?;
    rows.collect::<rusqlite::Result<_>>().map_err(db_error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::repo::companion_settings::test_db::{fixture, seed_device, TestResult};

    #[test]
    fn touch_is_throttled_even_after_clock_rollback() -> TestResult {
        let (_dir, conn) = fixture()?;
        let device = "demo-phone-1";
        let id = &[0xab; 16];
        seed_device(&conn, device, 1)?;
        open(&conn, id, device, "lan", 100_000)?;
        assert!(!touch(&conn, id, 90_000)?);
        assert!(!touch(&conn, id, 159_999)?);
        assert!(touch(&conn, id, 160_000)?);
        assert!(!touch(&conn, id, 100_000)?);
        let sessions = list_open(&conn, Some(device))?;
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].id, "ab".repeat(16));
        assert_eq!(sessions[0].last_request_at, 160_000);

        assert!(close(&conn, id, CloseReason::ClientClose, 161_000)?);
        assert!(!touch(&conn, id, 220_000)?);
        assert!(list_open(&conn, None)?.is_empty());
        Ok(())
    }
}
