#![allow(dead_code, reason = "Wired into Companion by M2-B04 and M2-B05")]

use rusqlite::{params, Connection, Transaction};

use super::require_changed;
use crate::{
    error::{AppError, ErrorCode},
    storage::db::db_error,
};

pub(crate) struct Settings {
    pub gateway_enabled: bool,
    pub relay_enabled: bool,
    pub relay_kind: Option<String>,
    pub relay_url: Option<String>,
    pub relay_consented_at: Option<i64>,
    pub tailnet_wss_enabled: bool,
    pub keep_awake_pinned: bool,
    pub listen_port: Option<u16>,
    pub gateway_static_pub: Option<String>,
    pub dtls_cert_fp: Option<String>,
    pub vapid_public_key: Option<String>,
    pub revocation_epoch: i64,
    pub updated_at: Option<i64>,
}

pub(crate) fn get(conn: &Connection) -> Result<Settings, AppError> {
    conn.query_row(
        "SELECT gateway_enabled, relay_enabled, relay_kind, relay_url, relay_consented_at,
            tailnet_wss_enabled, keep_awake_pinned, listen_port, gateway_static_pub, dtls_cert_fp,
            vapid_public_key, revocation_epoch, updated_at
         FROM companion_settings WHERE id = 1",
        [],
        |row| {
            Ok(Settings {
                gateway_enabled: row.get(0)?,
                relay_enabled: row.get(1)?,
                relay_kind: row.get(2)?,
                relay_url: row.get(3)?,
                relay_consented_at: row.get(4)?,
                tailnet_wss_enabled: row.get(5)?,
                keep_awake_pinned: row.get(6)?,
                listen_port: row.get(7)?,
                gateway_static_pub: row.get(8)?,
                dtls_cert_fp: row.get(9)?,
                vapid_public_key: row.get(10)?,
                revocation_epoch: row.get(11)?,
                updated_at: row.get(12)?,
            })
        },
    )
    .map_err(db_error)
}

pub(crate) fn set_gateway(
    conn: &Connection,
    enabled: bool,
    tailnet_wss_enabled: bool,
    keep_awake_pinned: bool,
    listen_port: Option<u16>,
    now: i64,
) -> Result<(), AppError> {
    if listen_port.is_some_and(|port| port < 1024) {
        return Err(invalid("Companion listen port must be at least 1024"));
    }
    require_changed(
        conn.execute(
            "UPDATE companion_settings SET gateway_enabled = ?1, tailnet_wss_enabled = ?2,
                keep_awake_pinned = ?3, listen_port = ?4, updated_at = ?5 WHERE id = 1",
            params![
                enabled,
                tailnet_wss_enabled,
                keep_awake_pinned,
                listen_port,
                now,
            ],
        )
        .map_err(db_error)?,
        "Companion settings",
    )
}

pub(crate) fn set_relay(
    conn: &Connection,
    enabled: bool,
    kind: Option<&str>,
    url: Option<&str>,
    consented_at: Option<i64>,
    now: i64,
) -> Result<(), AppError> {
    if enabled && (kind.is_none() || url.is_none() || consented_at.is_none()) {
        return Err(invalid("Enabling the relay requires informed consent"));
    }
    if kind.is_some_and(|kind| !matches!(kind, "official" | "self_hosted"))
        || url.is_some_and(|url| !url.starts_with("wss://") || url.len() <= 6 || url.len() > 512)
    {
        return Err(invalid("Invalid companion relay configuration"));
    }
    require_changed(
        conn.execute(
            "UPDATE companion_settings SET relay_enabled = ?1, relay_kind = ?2, relay_url = ?3,
                relay_consented_at = ?4, updated_at = ?5 WHERE id = 1",
            params![enabled, kind, url, consented_at, now],
        )
        .map_err(db_error)?,
        "Companion settings",
    )
}

pub(crate) fn bump_revocation_epoch(tx: &Transaction<'_>, now: i64) -> Result<i64, AppError> {
    tx.query_row(
        "UPDATE companion_settings SET revocation_epoch = revocation_epoch + 1, updated_at = ?1
         WHERE id = 1 AND revocation_epoch < ?2 RETURNING revocation_epoch",
        params![now, i64::MAX],
        |row| row.get(0),
    )
    .map_err(db_error)
}

pub(crate) fn set_public_material(
    conn: &Connection,
    gateway_static_pub: Option<&[u8; 32]>,
    dtls_cert_fp: Option<&[u8; 32]>,
    vapid_public_key: Option<&str>,
    now: i64,
) -> Result<(), AppError> {
    if vapid_public_key.is_some_and(|key| !(86..=88).contains(&key.len())) {
        return Err(invalid("Invalid VAPID public material"));
    }
    require_changed(
        conn.execute(
            "UPDATE companion_settings SET gateway_static_pub = ?1, dtls_cert_fp = ?2,
                vapid_public_key = ?3, updated_at = ?4 WHERE id = 1",
            params![
                gateway_static_pub.map(hex::encode),
                dtls_cert_fp.map(hex::encode),
                vapid_public_key,
                now,
            ],
        )
        .map_err(db_error)?,
        "Companion settings",
    )
}

fn invalid(message: &'static str) -> AppError {
    AppError::new(ErrorCode::InvalidArgument, message)
}

#[cfg(test)]
pub(super) mod test_db {
    use rusqlite::{params, Connection};
    use tempfile::TempDir;

    use crate::{paths::AppPaths, storage::Storage};

    pub(crate) type TestResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

    pub(crate) fn fixture() -> TestResult<(TempDir, Connection)> {
        let dir = tempfile::tempdir()?;
        let paths = AppPaths {
            data_dir: dir.path().into(),
            db_path: dir.path().join("db"),
            log_dir: dir.path().join("log"),
            config_dir: dir.path().join("config"),
            aliases_path: dir.path().join("aliases.json"),
            temp_dir: dir.path().join("temp"),
            sandbox_work_dir: dir.path().join("work"),
        };
        drop(Storage::init(&paths)?);
        let db = Connection::open(&paths.db_path)?;
        db.pragma_update(None, "foreign_keys", true)?;
        Ok((dir, db))
    }

    pub(crate) fn seed_device(db: &Connection, id: &str, byte: u8) -> TestResult {
        db.execute(
            "INSERT INTO companion_devices (id, display_name, pubkey, fingerprint, created_at)
             VALUES (?1, ?1, ?2, 'example', 1)",
            params![id, hex::encode([byte; 32])],
        )?;
        Ok(())
    }
}
