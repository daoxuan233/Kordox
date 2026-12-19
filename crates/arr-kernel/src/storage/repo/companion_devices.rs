#![allow(dead_code, reason = "Wired into Companion by M2-B04 and M2-B05")]

use rusqlite::{ffi, params, Connection, OptionalExtension, Row, Transaction};

use super::{bind_count, companion_settings, read_count, require_changed};
use crate::{
    error::{AppError, ErrorCode},
    storage::db::db_error,
};

const COLUMNS: &str = "id, display_name, pubkey, fingerprint, scopes_json, tier_max, grants_json,
    allow_task_dispatch, max_task_budget_tokens, require_webauthn_t2, webauthn_cred, created_at,
    last_seen_at, revoked_at, sign_pub_spki, webauthn_pub_spki, webauthn_alg, webauthn_sign_count,
    webauthn_registered_at, revoke_reason, last_path, last_acked_seq";

pub(crate) struct Device {
    pub id: String,
    pub display_name: String,
    pub pubkey: String,
    pub fingerprint: String,
    pub scopes_json: String,
    pub tier_max: String,
    pub grants_json: String,
    pub allow_task_dispatch: bool,
    pub max_task_budget_tokens: u64,
    pub require_webauthn_t2: bool,
    pub webauthn_cred: Option<String>,
    pub created_at: i64,
    pub last_seen_at: Option<i64>,
    pub revoked_at: Option<i64>,
    pub sign_pub_spki: Option<String>,
    pub webauthn_pub_spki: Option<String>,
    pub webauthn_alg: Option<i32>,
    pub webauthn_sign_count: u32,
    pub webauthn_registered_at: Option<i64>,
    pub revoke_reason: Option<String>,
    pub last_path: Option<String>,
    pub last_acked_seq: i64,
}

pub(crate) struct ConfirmedDevice<'a> {
    pub id: &'a str,
    pub display_name: &'a str,
    pub pubkey: &'a str,
    pub fingerprint: &'a str,
    pub sign_pub_spki: &'a str,
    pub scopes_json: &'a str,
    pub tier_max: &'a str,
    pub grants_json: &'a str,
    pub allow_task_dispatch: bool,
    pub max_task_budget_tokens: u64,
    pub require_webauthn_t2: bool,
}

pub(crate) fn by_id(conn: &Connection, id: &str) -> Result<Option<Device>, AppError> {
    conn.query_row(
        &format!("SELECT {COLUMNS} FROM companion_devices WHERE id = ?1"),
        [id],
        decode,
    )
    .optional()
    .map_err(db_error)
}

pub(crate) fn by_pubkey(conn: &Connection, pubkey: &str) -> Result<Option<Device>, AppError> {
    conn.query_row(
        &format!("SELECT {COLUMNS} FROM companion_devices WHERE pubkey = ?1"),
        [pubkey],
        decode,
    )
    .optional()
    .map_err(db_error)
}

/// Only called by pairing confirmation, before the pairing links to the new device.
pub(crate) fn insert_confirmed(
    tx: &Transaction<'_>,
    device: &ConfirmedDevice<'_>,
    now: i64,
) -> Result<(), AppError> {
    if !device.require_webauthn_t2 {
        return Err(invalid("WebAuthn is required for T2"));
    }
    if device.display_name.trim().is_empty()
        || device.display_name.len() > 64
        || device.pubkey.len() != 64
        || !device
            .pubkey
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
        || !(64..=256).contains(&device.sign_pub_spki.len())
    {
        return Err(invalid("Invalid companion device name or public material"));
    }
    let changed = tx
        .execute(
            "INSERT INTO companion_devices (id, display_name, pubkey, fingerprint, sign_pub_spki,
                scopes_json, tier_max, grants_json, allow_task_dispatch, max_task_budget_tokens,
                require_webauthn_t2, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 1, ?11)
             ON CONFLICT DO NOTHING",
            params![
                device.id,
                device.display_name,
                device.pubkey,
                device.fingerprint,
                device.sign_pub_spki,
                device.scopes_json,
                device.tier_max,
                device.grants_json,
                device.allow_task_dispatch,
                bind_count(device.max_task_budget_tokens)?,
                now,
            ],
        )
        .map_err(db_error)?;
    if changed == 0 {
        return Err(invalid("Companion device identity already exists"));
    }
    Ok(())
}

/// Registration is one-time. Only the approval guard advances the assertion counter.
pub(crate) fn set_webauthn(
    conn: &Connection,
    id: &str,
    credential: &str,
    public_spki: &str,
    alg: i32,
    now: i64,
) -> Result<(), AppError> {
    if credential.is_empty() || !(64..=256).contains(&public_spki.len()) || alg != -7 {
        return Err(invalid("Invalid companion WebAuthn registration"));
    }
    let changed = conn
        .execute(
            "UPDATE companion_devices SET webauthn_cred = ?2, webauthn_pub_spki = ?3,
                webauthn_alg = ?4, webauthn_registered_at = ?5
             WHERE id = ?1 AND revoked_at IS NULL AND sign_pub_spki IS NOT NULL
                AND webauthn_cred IS NULL AND webauthn_pub_spki IS NULL AND webauthn_registered_at IS NULL",
            params![id, credential, public_spki, alg, now],
        )
        .map_err(|error| {
            if error
                .sqlite_error()
                .is_some_and(|e| e.extended_code == ffi::SQLITE_CONSTRAINT_UNIQUE)
            {
                invalid("Companion credential already registered")
            } else {
                db_error(error)
            }
        })?;
    if changed == 0 {
        return Err(invalid("Companion device is not eligible for registration"));
    }
    Ok(())
}

/// Run in the caller's IMMEDIATE transaction, before its audit write and commit.
/// Returns whether a new revocation was recorded. An error must abort the transaction.
pub(crate) fn revoke(
    tx: &Transaction<'_>,
    id: &str,
    reason: &str,
    now: i64,
) -> Result<bool, AppError> {
    if !matches!(
        reason,
        "desktop" | "desktop_all" | "self" | "counter_regressed"
    ) {
        return Err(invalid("Invalid companion revocation reason"));
    }
    let changed = tx
        .execute(
            "UPDATE companion_devices SET revoked_at = ?2, revoke_reason = ?3
             WHERE id = ?1 AND revoked_at IS NULL",
            params![id, now, reason],
        )
        .map_err(db_error)?;
    if changed != 0 {
        companion_settings::bump_revocation_epoch(tx, now)?;
    }
    Ok(changed != 0)
}

pub(crate) fn ack_seq(conn: &Connection, id: &str, seq: i64) -> Result<(), AppError> {
    if seq < 0 {
        return Err(invalid("Companion cursor must be nonnegative"));
    }
    require_changed(
        conn.execute(
            "UPDATE companion_devices SET last_acked_seq = max(last_acked_seq, ?2)
             WHERE id = ?1 AND revoked_at IS NULL",
            params![id, seq],
        )
        .map_err(db_error)?,
        "Active companion device",
    )
}

fn decode(row: &Row<'_>) -> rusqlite::Result<Device> {
    Ok(Device {
        id: row.get(0)?,
        display_name: row.get(1)?,
        pubkey: row.get(2)?,
        fingerprint: row.get(3)?,
        scopes_json: row.get(4)?,
        tier_max: row.get(5)?,
        grants_json: row.get(6)?,
        allow_task_dispatch: row.get(7)?,
        max_task_budget_tokens: read_count(row, 8)?,
        require_webauthn_t2: row.get(9)?,
        webauthn_cred: row.get(10)?,
        created_at: row.get(11)?,
        last_seen_at: row.get(12)?,
        revoked_at: row.get(13)?,
        sign_pub_spki: row.get(14)?,
        webauthn_pub_spki: row.get(15)?,
        webauthn_alg: row.get(16)?,
        webauthn_sign_count: row.get(17)?,
        webauthn_registered_at: row.get(18)?,
        revoke_reason: row.get(19)?,
        last_path: row.get(20)?,
        last_acked_seq: row.get(21)?,
    })
}

fn invalid(message: &'static str) -> AppError {
    AppError::new(ErrorCode::InvalidArgument, message)
}

#[cfg(test)]
mod tests {
    use rusqlite::TransactionBehavior;

    use super::*;
    use crate::storage::repo::companion_settings::test_db::{fixture, seed_device, TestResult};

    #[test]
    fn cursor_does_not_regress_and_epoch_changes_only_with_a_new_revocation() -> TestResult {
        let (_dir, mut conn) = fixture()?;
        let id = "demo-phone-1";
        seed_device(&conn, id, 1)?;
        ack_seq(&conn, id, 10)?;
        ack_seq(&conn, id, 2)?;
        assert_eq!(
            by_id(&conn, id)?
                .ok_or("Missing companion device")?
                .last_acked_seq,
            10
        );

        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        assert!(revoke(&tx, id, "desktop", 2)?);
        assert_eq!(companion_settings::get(&tx)?.revocation_epoch, 1);
        tx.rollback()?;
        assert_eq!(companion_settings::get(&conn)?.revocation_epoch, 0);
        assert!(by_id(&conn, id)?
            .ok_or("Missing companion device")?
            .revoked_at
            .is_none());

        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        assert!(revoke(&tx, id, "counter_regressed", 3)?);
        assert!(!revoke(&tx, id, "desktop", 4)?);
        tx.commit()?;
        let device = by_id(&conn, id)?.ok_or("Missing companion device")?;
        assert_eq!(device.revoked_at, Some(3));
        assert_eq!(device.revoke_reason.as_deref(), Some("counter_regressed"));
        assert_eq!(companion_settings::get(&conn)?.revocation_epoch, 1);
        Ok(())
    }
}
