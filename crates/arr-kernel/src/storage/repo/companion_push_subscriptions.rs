#![allow(dead_code, reason = "Web Push wiring lands in M2-B02 and M2-B06")]

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};

use super::{not_found, require_changed};
use crate::{
    error::{AppError, ErrorCode},
    storage::db::db_error,
};

const MAX_SUBSCRIPTIONS_PER_DEVICE: u32 = 2;

pub(crate) struct Subscription<'a> {
    pub id: &'a str,
    pub device_id: &'a str,
    pub endpoint: &'a str,
    pub p256dh: &'a str,
    pub auth_secret: &'a str,
}

/// Refreshing an endpoint preserves its ID and never transfers it to another device.
pub(crate) fn upsert(
    conn: &mut Connection,
    sub: &Subscription<'_>,
    now: i64,
) -> Result<String, AppError> {
    if !sub.endpoint.starts_with("https://")
        || sub.endpoint.len() <= 8
        || sub.endpoint.len() > 2_048
        || !(86..=88).contains(&sub.p256dh.len())
        || !(22..=24).contains(&sub.auth_secret.len())
    {
        return Err(invalid("Invalid companion push subscription"));
    }

    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_error)?;
    let active = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM companion_devices WHERE id = ?1 AND revoked_at IS NULL)",
            [sub.device_id],
            |row| row.get::<_, bool>(0),
        )
        .map_err(db_error)?;
    if !active {
        return Err(not_found("Active companion device"));
    }
    let owner: Option<String> = tx
        .query_row(
            "SELECT device_id FROM companion_push_subscriptions WHERE endpoint = ?1",
            [sub.endpoint],
            |row| row.get(0),
        )
        .optional()
        .map_err(db_error)?;
    if let Some(owner) = owner {
        if owner != sub.device_id {
            return Err(invalid("Companion push endpoint is already registered"));
        }
    } else {
        let count: u32 = tx
            .query_row(
                "SELECT count(*) FROM companion_push_subscriptions WHERE device_id = ?1",
                [sub.device_id],
                |row| row.get(0),
            )
            .map_err(db_error)?;
        if count >= MAX_SUBSCRIPTIONS_PER_DEVICE {
            return Err(invalid(
                "Companion device already has two push subscriptions",
            ));
        }
    }
    let id = tx
        .query_row(
            "INSERT INTO companion_push_subscriptions
                (id, device_id, endpoint, p256dh, auth_secret, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh,
                auth_secret = excluded.auth_secret, failures = 0
             WHERE companion_push_subscriptions.device_id = excluded.device_id
             RETURNING id",
            params![
                sub.id,
                sub.device_id,
                sub.endpoint,
                sub.p256dh,
                sub.auth_secret,
                now,
            ],
            |row| row.get(0),
        )
        .map_err(db_error)?;
    tx.commit().map_err(db_error)?;
    Ok(id)
}

pub(crate) fn remove(conn: &Connection, device_id: &str, id: &str) -> Result<bool, AppError> {
    conn.execute(
        "DELETE FROM companion_push_subscriptions WHERE device_id = ?1 AND id = ?2",
        params![device_id, id],
    )
    .map(|count| count != 0)
    .map_err(db_error)
}

pub(crate) fn mark_ok(conn: &Connection, id: &str, now: i64) -> Result<(), AppError> {
    require_changed(
        conn.execute(
            "UPDATE companion_push_subscriptions
             SET last_ok_at = max(coalesce(last_ok_at, ?2), ?2), failures = 0 WHERE id = ?1",
            params![id, now],
        )
        .map_err(db_error)?,
        "Companion push subscription",
    )
}

pub(crate) fn mark_failure(conn: &Connection, id: &str) -> Result<(), AppError> {
    require_changed(
        conn.execute(
            "UPDATE companion_push_subscriptions SET failures = min(failures, ?2) + 1 WHERE id = ?1",
            params![id, i64::MAX - 1],
        )
        .map_err(db_error)?,
        "Companion push subscription",
    )
}

fn invalid(message: &'static str) -> AppError {
    AppError::new(ErrorCode::InvalidArgument, message)
}

#[cfg(test)]
mod tests {
    use std::{sync::Barrier, thread, time::Duration};

    use super::*;
    use crate::storage::repo::companion_settings::test_db::{fixture, seed_device, TestResult};

    #[test]
    fn two_writers_cannot_both_claim_the_last_subscription_slot() -> TestResult {
        let (dir, mut conn) = fixture()?;
        let device = "demo-phone-1";
        seed_device(&conn, device, 1)?;
        let initial = Subscription {
            id: "push-1",
            device_id: device,
            endpoint: "https://push.example.com/1",
            p256dh: &"A".repeat(86),
            auth_secret: &"B".repeat(22),
        };
        assert_eq!(upsert(&mut conn, &initial, 1)?, "push-1");

        let barrier = Barrier::new(2);
        let writer = |n| {
            barrier.wait();
            let mut db = Connection::open(dir.path().join("db")).map_err(db_error)?;
            db.busy_timeout(Duration::from_secs(5)).map_err(db_error)?;
            upsert(
                &mut db,
                &Subscription {
                    id: &format!("push-{n}"),
                    device_id: device,
                    endpoint: &format!("https://push.example.com/{n}"),
                    p256dh: initial.p256dh,
                    auth_secret: initial.auth_secret,
                },
                2,
            )
        };
        let outcomes = thread::scope(|scope| {
            let left = scope.spawn(|| writer(2));
            let right = scope.spawn(|| writer(3));
            [left.join(), right.join()]
        });
        let mut accepted = 0;
        for outcome in outcomes {
            match outcome.map_err(|_| "Companion push writer panicked")? {
                Ok(_) => accepted += 1,
                Err(error) => assert_eq!(error.code, ErrorCode::InvalidArgument),
            }
        }
        assert_eq!(accepted, 1);
        assert_eq!(upsert(&mut conn, &initial, 3)?, "push-1");
        Ok(())
    }
}
