use arr_cnp::{
    node::DriverProbeResult,
    rpc::{
        negotiate_protocol, protocol_at_least, version_unsupported, LEGACY_PROTOCOL_VERSION,
        SUPPORTED_PROTOCOLS,
    },
};
use arr_types::valid_oid;
use rusqlite::{params, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use std::net::{IpAddr, SocketAddr};
use ts_rs::TS;

use super::{encode_json, read_json, require_changed};
use crate::{
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    storage::{db::db_error, Storage},
};

const COLUMNS: &str =
    "id, display_name, os, arch, transport_kind, endpoint_json, pubkey, enabled, last_seen_at";

fn read_protocol_floor(conn: &rusqlite::Connection, key: &str) -> Result<&'static str, AppError> {
    let value: Option<String> = conn
        .query_row(
            "SELECT value_json FROM app_settings WHERE key=?1",
            [key],
            |row| row.get(0),
        )
        .optional()
        .map_err(db_error)?;
    let Some(value) = value else {
        return Ok(LEGACY_PROTOCOL_VERSION);
    };
    let version: String = serde_json::from_str(&value).map_err(|_| version_unsupported())?;
    negotiate_protocol(SUPPORTED_PROTOCOLS, &[&version]).ok_or_else(version_unsupported)
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, TS, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SshMode {
    #[default]
    Asnode,
    Direct,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum DeviceEndpoint {
    Local,
    Ssh {
        target: String,
        port: Option<u16>,
        mode: SshMode,
    },
    Lan {
        address: String,
    },
}

impl DeviceEndpoint {
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Ssh { .. } => "ssh",
            Self::Lan { .. } => "lan",
        }
    }

    pub fn validate(&self) -> Result<(), AppError> {
        let valid = match self {
            Self::Ssh { target, port, .. } => valid_ssh_target(target) && *port != Some(0),
            Self::Lan { address } => address.parse::<SocketAddr>().is_ok_and(|addr| {
                addr.port() != 0 && !addr.ip().is_unspecified() && !addr.ip().is_multicast()
            }),
            _ => true,
        };
        if !valid {
            return Err(invalid_endpoint());
        }
        Ok(())
    }
}

fn valid_ssh_target(target: &str) -> bool {
    let host = if let Some((user, host)) = target.split_once('@') {
        if user.is_empty()
            || user.starts_with('-')
            || !user
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        {
            return false;
        }
        host
    } else {
        target
    };
    let ip = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host);
    target.len() <= 255
        && (ip.parse::<IpAddr>().is_ok()
            || (!host.is_empty()
                && !host.starts_with('-')
                && host
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))))
}

fn invalid_endpoint() -> AppError {
    AppError::new(
        ErrorCode::InvalidArgument,
        "Invalid device address or SSH host alias",
    )
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DeviceRecord {
    pub id: String,
    pub display_name: String,
    pub os: String,
    pub arch: String,
    pub endpoint: DeviceEndpoint,
    pub pubkey: Option<String>,
    pub enabled: bool,
    pub last_seen_at: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DeviceExecutorRecord {
    pub device_id: String,
    #[serde(flatten)]
    pub probe: DriverProbeResult,
}

/// Opaque historical endpoints and probe data must not be decoded as active devices.
#[derive(Debug)]
pub struct ArchivedDevice {
    pub id: String,
    pub row: serde_json::Value,
    pub executors: Vec<serde_json::Value>,
    pub archived_at: i64,
    pub reason: String,
}

impl Storage {
    // Keep the endpoint ID stable for tasks, but never reuse its capability
    // ledger for a different peer after the first successful SSH handshake.
    pub(crate) async fn pin_ssh_peer(&self, id: &str, fingerprint: &str) -> Result<(), AppError> {
        let id = id.to_owned();
        let value = encode_json(&fingerprint)?;
        self.write(move |conn| {
            let changed = conn
                .execute(
                    "INSERT INTO app_settings(key, value_json, updated_at)
                 SELECT 'cnp.ssh-peer.' || id, ?2, ?3 FROM devices
                 WHERE id=?1 AND enabled AND transport_kind='ssh' AND pubkey IS NULL
                   AND json_extract(endpoint_json,'$.mode')='asnode'
                 ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json
                 WHERE app_settings.value_json=excluded.value_json",
                    params![id, value, now_utc_ms()],
                )
                .map_err(db_error)?;
            if changed != 1 {
                return Err(arr_cnp::crypto::auth_error());
            }
            Ok(())
        })
        .await
    }

    /// A fingerprint's protocol floor survives endpoint changes and device removal.
    pub async fn cnp_protocol_floor(&self, fingerprint: &str) -> Result<&'static str, AppError> {
        let key = format!("cnp.protocol-floor.{fingerprint}");
        self.read(move |conn| read_protocol_floor(conn, &key)).await
    }

    /// Record only an authenticated, successfully negotiated version.
    pub async fn record_cnp_protocol(
        &self,
        fingerprint: &str,
        version: &str,
    ) -> Result<(), AppError> {
        let version =
            negotiate_protocol(SUPPORTED_PROTOCOLS, &[version]).ok_or_else(version_unsupported)?;
        let key = format!("cnp.protocol-floor.{fingerprint}");
        self.write(move |conn| {
            let tx = conn
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .map_err(db_error)?;
            let floor = read_protocol_floor(&tx, &key)?;
            if !protocol_at_least(version, floor) {
                return Err(version_unsupported());
            }
            if version != floor {
                tx.execute(
                    "INSERT INTO app_settings (key,value_json,updated_at) VALUES (?1,?2,?3)
                     ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,
                         updated_at=excluded.updated_at",
                    params![key, encode_json(&version)?, now_utc_ms()],
                )
                .map_err(db_error)?;
            }
            tx.commit().map_err(db_error)
        })
        .await
    }

    pub async fn list_archived_devices(&self) -> Result<Vec<ArchivedDevice>, AppError> {
        self.read(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT id, row_json, executors_json, archived_at, reason
                FROM devices_legacy_archive ORDER BY id",
                )
                .map_err(db_error)?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(ArchivedDevice {
                        id: r.get(0)?,
                        row: read_json(r, 1)?,
                        executors: read_json(r, 2)?,
                        archived_at: r.get(3)?,
                        reason: r.get(4)?,
                    })
                })
                .map_err(db_error)?;
            rows.collect::<rusqlite::Result<_>>().map_err(db_error)
        })
        .await
    }

    pub async fn list_devices(&self) -> Result<Vec<DeviceRecord>, AppError> {
        self.read(|conn| {
            let mut statement = conn
                .prepare(&format!(
                    "SELECT {COLUMNS} FROM devices WHERE transport_kind IN ('local', 'ssh', 'lan') ORDER BY display_name COLLATE NOCASE, id"
                ))
                .map_err(db_error)?;
            let rows = statement.query_map([], device).map_err(db_error)?;
            rows.collect::<rusqlite::Result<_>>().map_err(db_error)
        })
        .await
    }

    pub async fn get_device(&self, id: &str) -> Result<Option<DeviceRecord>, AppError> {
        let id = id.to_owned();
        self.read(move |conn| {
            conn.query_row(
                &format!("SELECT {COLUMNS} FROM devices WHERE id=?1 AND transport_kind IN ('local', 'ssh', 'lan')"),
                [id],
                device,
            )
            .optional()
            .map_err(db_error)
        })
        .await
    }

    pub async fn upsert_device(
        &self,
        record: DeviceRecord,
        probes: Option<Vec<DriverProbeResult>>,
    ) -> Result<DeviceRecord, AppError> {
        record.endpoint.validate()?;
        let key_matches = match &record.pubkey {
            Some(key) => arr_cnp::crypto::fingerprint(key)? == record.id,
            None => !matches!(record.endpoint, DeviceEndpoint::Lan { .. }),
        };
        if !key_matches
            || record.display_name.trim().is_empty()
            || record.display_name.len() > 128
            || !matches!(record.os.as_str(), "windows" | "macos" | "linux")
            || record.arch.is_empty()
            || record.arch.len() > 32
            || !record
                .arch
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
            || !((record.id == "local" && matches!(record.endpoint, DeviceEndpoint::Local))
                || (record.id.len() == 64
                    && valid_oid(&record.id)
                    && !matches!(record.endpoint, DeviceEndpoint::Local)))
        {
            return Err(invalid_endpoint());
        }
        let json = encode_json(&record.endpoint)?;
        self.write(move |conn| {
            let tx = conn.transaction().map_err(db_error)?;
            let changed = tx.execute(
                "INSERT INTO devices(id, display_name, os, arch, transport_kind, endpoint_json, pubkey, enabled, last_seen_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                 ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name, os=excluded.os, arch=excluded.arch,
                 endpoint_json=excluded.endpoint_json, enabled=excluded.enabled,
                 last_seen_at=COALESCE(excluded.last_seen_at, devices.last_seen_at)
                 WHERE devices.transport_kind=excluded.transport_kind AND devices.pubkey IS excluded.pubkey",
                params![record.id, record.display_name, record.os, record.arch, record.endpoint.kind(),
                    json, record.pubkey, record.enabled, record.last_seen_at]).map_err(db_error)?;
            if changed == 0 {
                return Err(AppError::new(ErrorCode::RemoteAuthFailed, "Device ID already belongs to another transport or key"));
            }
            if let Some(probes) = probes {
                super::exe_caps::retain_declared(&tx, &record.id, &probes)?;
                for probe in probes {
                    write_probe(&tx, &record.id, probe)?;
                }
            }
            tx.commit().map_err(db_error)?;
            Ok(record)
        }).await
    }

    pub async fn set_device_enabled(&self, id: &str, enabled: bool) -> Result<(), AppError> {
        let id = id.to_owned();
        self.write(move |conn| {
            require_changed(
                conn.execute(
                    "UPDATE devices SET enabled=?2 WHERE id=?1",
                    params![id, enabled],
                )
                .map_err(db_error)?,
                "Device",
            )
        })
        .await
    }

    pub async fn touch_device(&self, id: &str) -> Result<(), AppError> {
        let id = id.to_owned();
        self.write(move |conn| {
            conn.execute(
                "UPDATE devices SET last_seen_at=MAX(COALESCE(last_seen_at,0),?2) WHERE id=?1",
                params![id, now_utc_ms()],
            )
            .map_err(db_error)?;
            Ok(())
        })
        .await
    }

    pub async fn remove_device(&self, id: &str) -> Result<(), AppError> {
        if id == "local" {
            return Err(invalid_endpoint());
        }
        let id = id.to_owned();
        self.write(move |conn| {
            let tx = conn.transaction().map_err(db_error)?;
            require_changed(
                tx.execute("DELETE FROM devices WHERE id=?1", [&id])
                    .map_err(db_error)?,
                "Device",
            )?;
            tx.execute(
                "DELETE FROM app_settings WHERE key='cnp.ssh-peer.' || ?1",
                [&id],
            )
            .map_err(db_error)?;
            tx.execute("DELETE FROM exe_caps WHERE device_id=?1", [&id])
                .map_err(db_error)?;
            tx.commit().map_err(db_error)
        })
        .await
    }

    pub async fn list_device_executors(
        &self,
        id: &str,
    ) -> Result<Vec<DeviceExecutorRecord>, AppError> {
        let id = id.to_owned();
        self.read(move |conn| {
            let mut statement = conn.prepare("SELECT device_id, driver_id, resolved_path, version, models_json, last_probed_at
                FROM device_executors WHERE device_id=?1 ORDER BY driver_id").map_err(db_error)?;
            let rows = statement.query_map([id], executor).map_err(db_error)?;
            rows.collect::<rusqlite::Result<_>>().map_err(db_error)
        }).await
    }

    pub async fn upsert_device_executor(&self, row: DeviceExecutorRecord) -> Result<(), AppError> {
        self.write(move |conn| {
            let tx = conn.transaction().map_err(db_error)?;
            write_probe(&tx, &row.device_id, row.probe)?;
            tx.commit().map_err(db_error)
        })
        .await
    }

    pub async fn remove_device_executor(&self, id: &str, driver: &str) -> Result<(), AppError> {
        let (id, driver) = (id.to_owned(), driver.to_owned());
        self.write(move |conn| {
            let tx = conn.transaction().map_err(db_error)?;
            require_changed(
                tx.execute(
                    "DELETE FROM device_executors WHERE device_id=?1 AND driver_id=?2",
                    params![id, driver],
                )
                .map_err(db_error)?,
                "Device executor",
            )?;
            tx.execute(
                "DELETE FROM exe_caps WHERE device_id=?1 AND executable_id=?2",
                params![id, driver],
            )
            .map_err(db_error)?;
            tx.commit().map_err(db_error)
        })
        .await
    }
}

#[derive(Serialize, Deserialize)]
struct ModelEvidence {
    models: Vec<String>,
    providers: Vec<String>,
}

fn write_probe(
    conn: &rusqlite::Connection,
    id: &str,
    probe: DriverProbeResult,
) -> Result<(), AppError> {
    let same = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM device_executors
        WHERE device_id=?1 AND driver_id=?2 AND resolved_path=?3 AND version IS ?4)",
            params![id, probe.driver_id, probe.resolved_path, probe.version],
            |row| row.get::<_, bool>(0),
        )
        .map_err(db_error)?;
    let models = encode_json(&ModelEvidence {
        models: probe.models,
        providers: probe.providers,
    })?;
    let changed = conn.execute("INSERT INTO device_executors(device_id,driver_id,resolved_path,version,models_json,last_probed_at)
        VALUES (?1,?2,?3,?4,?5,?6) ON CONFLICT(device_id,driver_id) DO UPDATE SET resolved_path=excluded.resolved_path,
        version=excluded.version, models_json=excluded.models_json, last_probed_at=excluded.last_probed_at
        WHERE COALESCE(device_executors.last_probed_at,0)<=excluded.last_probed_at",
        params![id, probe.driver_id, probe.resolved_path, probe.version, models, probe.last_probed_at]).map_err(db_error)?;
    if changed != 0 && id != "local" {
        super::exe_caps::declare(conn, id, &probe.driver_id, same)?;
    }
    Ok(())
}

fn device(row: &Row<'_>) -> rusqlite::Result<DeviceRecord> {
    Ok(DeviceRecord {
        id: row.get(0)?,
        display_name: row.get(1)?,
        os: row.get(2)?,
        arch: row.get(3)?,
        endpoint: read_json(row, 5)?,
        pubkey: row.get(6)?,
        enabled: row.get(7)?,
        last_seen_at: row.get(8)?,
    })
}

fn executor(row: &Row<'_>) -> rusqlite::Result<DeviceExecutorRecord> {
    let evidence: ModelEvidence = read_json(row, 4)?;
    Ok(DeviceExecutorRecord {
        device_id: row.get(0)?,
        probe: DriverProbeResult {
            driver_id: row.get(1)?,
            resolved_path: row.get::<_, Option<String>>(2)?.unwrap_or_default(),
            version: row.get(3)?,
            models: evidence.models,
            providers: evidence.providers,
            last_probed_at: row.get::<_, Option<i64>>(5)?.unwrap_or_default(),
        },
    })
}
