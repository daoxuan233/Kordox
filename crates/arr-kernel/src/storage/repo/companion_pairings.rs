#![allow(dead_code, reason = "Wired into Companion by M2-B05")]

use rusqlite::{params, Connection, Transaction, TransactionBehavior};

use super::companion_devices::{self, ConfirmedDevice};
use crate::{
    error::{AppError, ErrorCode},
    storage::db::db_error,
};

pub(crate) fn create_pending(
    conn: &Connection,
    id: &str,
    psk_sha256: &str,
    created_at: i64,
    expires_at: i64,
) -> Result<(), AppError> {
    if id.len() != 22
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        || psk_sha256.len() != 64
        || !psk_sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
        || expires_at <= created_at
    {
        return Err(invalid("Invalid companion pairing"));
    }
    let changed = conn
        .execute(
            "INSERT INTO companion_pairings (id, psk_sha256, state, created_at, expires_at)
             VALUES (?1, ?2, 'pending', ?3, ?4)
             ON CONFLICT(live_slot) WHERE state IN ('pending', 'handshaken') DO NOTHING
             ON CONFLICT(id) DO NOTHING",
            params![id, psk_sha256, created_at, expires_at],
        )
        .map_err(db_error)?;
    if changed == 0 {
        return Err(invalid("Companion pairing slot or ID is already in use"));
    }
    Ok(())
}

pub(crate) fn mark_handshaken(conn: &Connection, id: &str, now: i64) -> Result<(), AppError> {
    require_transition(
        conn.execute(
            "UPDATE companion_pairings SET state = 'handshaken', sas_shown_at = ?2
             WHERE id = ?1 AND state = 'pending' AND created_at <= ?2 AND expires_at > ?2",
            params![id, now],
        )
        .map_err(db_error)?,
    )
}

/// A caller may record an audit or stage per-device material before committing.
/// Failure at any step rolls back both the device and the pairing transition.
pub(crate) fn confirm(
    conn: &mut Connection,
    id: &str,
    device: &ConfirmedDevice<'_>,
    now: i64,
    before_commit: impl FnOnce(&Transaction<'_>) -> Result<(), AppError>,
) -> Result<(), AppError> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_error)?;
    companion_devices::insert_confirmed(&tx, device, now)?;
    require_transition(
        tx.execute(
            "UPDATE companion_pairings SET state = 'confirmed', device_id = ?2, confirmed_at = ?3
             WHERE id = ?1 AND state = 'handshaken' AND sas_shown_at <= ?3 AND expires_at > ?3",
            params![id, device.id, now],
        )
        .map_err(db_error)?,
    )?;
    before_commit(&tx)?;
    tx.commit().map_err(db_error)
}

pub(crate) fn reject(conn: &Connection, id: &str) -> Result<(), AppError> {
    require_transition(
        conn.execute(
            "UPDATE companion_pairings SET state = 'rejected'
             WHERE id = ?1 AND state IN ('pending', 'handshaken')",
            [id],
        )
        .map_err(db_error)?,
    )
}

pub(crate) fn expire_due(conn: &Connection, now: i64) -> Result<usize, AppError> {
    conn.execute(
        "UPDATE companion_pairings SET state = 'expired'
         WHERE state IN ('pending', 'handshaken') AND expires_at <= ?1",
        [now],
    )
    .map_err(db_error)
}

fn require_transition(changed: usize) -> Result<(), AppError> {
    if changed == 0 {
        Err(invalid(
            "Companion pairing is not in the required live state",
        ))
    } else {
        Ok(())
    }
}

fn invalid(message: &'static str) -> AppError {
    AppError::new(ErrorCode::InvalidArgument, message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::repo::companion_settings::test_db::{fixture, TestResult};

    #[test]
    fn confirmation_rolls_back_the_device_and_the_pairing_on_failure() -> TestResult {
        let (_dir, mut conn) = fixture()?;
        let id = "A".repeat(22);
        let digest = hex::encode([1_u8; 32]);
        let mut device = ConfirmedDevice {
            id: "demo-phone-1",
            display_name: "demo-phone-1",
            pubkey: &hex::encode([1_u8; 32]),
            fingerprint: "example",
            sign_pub_spki: &"A".repeat(64),
            scopes_json: "[]",
            tier_max: "t1",
            grants_json: "[]",
            allow_task_dispatch: false,
            max_task_budget_tokens: 200_000,
            require_webauthn_t2: false,
        };

        create_pending(&conn, &id, &digest, 1, 10)?;
        assert!(matches!(
            create_pending(&conn, &"B".repeat(22), &digest, 1, 10),
            Err(error) if error.code == ErrorCode::InvalidArgument
        ));
        assert!(confirm(&mut conn, &id, &device, 2, |_| Ok(())).is_err());
        device.require_webauthn_t2 = true;
        assert!(confirm(&mut conn, &id, &device, 2, |_| Ok(())).is_err());
        assert!(companion_devices::by_id(&conn, device.id)?.is_none());

        mark_handshaken(&conn, &id, 2)?;
        assert!(confirm(&mut conn, &id, &device, 3, |_| Err(invalid("example"))).is_err());
        assert!(companion_devices::by_id(&conn, device.id)?.is_none());
        confirm(&mut conn, &id, &device, 3, |_| Ok(()))?;
        let stored = companion_devices::by_pubkey(&conn, device.pubkey)?
            .ok_or("Missing confirmed device")?;
        assert!(stored.require_webauthn_t2);
        assert_eq!(stored.id, device.id);
        Ok(())
    }
}
