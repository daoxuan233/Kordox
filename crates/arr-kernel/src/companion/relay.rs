use std::{
    collections::{BTreeMap, HashSet},
    fs,
    path::{Path, PathBuf},
};

use arr_ccp::kdf::{role_proof, Role};
use arr_kernel_api::companion::RelayMailbox;
use rusqlite::Connection;
use tokio::sync::watch;

use super::{devices::purge_mailbox_key, keys, Clock};
use crate::{
    error::AppError,
    storage::{
        repo::{approval_audit::db_error, companion_settings},
        Storage,
    },
};

pub type Mailboxes = BTreeMap<String, RelayMailbox>;

pub struct Relay {
    db: Storage,
    data: PathBuf,
    clock: Clock,
}

impl Relay {
    pub async fn start(db: Storage, data: &Path, clock: Clock) -> Result<Self, AppError> {
        let relay = Self {
            db,
            data: data.into(),
            clock,
        };
        let path = relay.data.clone();
        relay
            .db
            .write(move |conn| {
                keys::directory(&path)?;
                reconcile(conn, &path, None).map(|_| ())
            })
            .await?;
        Ok(relay)
    }

    /// Use for every connection attempt, including reconnects within a minute.
    pub async fn reconnect(&self) -> Result<Mailboxes, AppError> {
        let path = self.data.clone();
        let clock = self.clock.clone();
        // Serialize filesystem reconciliation with pairing's pre-commit install.
        self.db
            .write(move |conn| reconcile(conn, &path, Some(clock())))
            .await
    }

    /// A fresh snapshot at each minute boundary and whenever the host observes
    /// revocation / a settings change. Invalidate old credentials on read errors.
    pub async fn refresh(
        &self,
        mut changes: watch::Receiver<i64>,
        output: watch::Sender<Mailboxes>,
    ) {
        loop {
            let current = self.reconnect().await.unwrap_or_default();
            if output.send(current).is_err() {
                return;
            }
            let ms = 60_000 - (self.clock)().rem_euclid(60_000);
            tokio::select! {
                _ = tokio::time::sleep(std::time::Duration::from_millis(ms as u64)) => {}
                _ = output.closed() => return,
                changed = changes.changed() => if changed.is_err() { return; }
            }
        }
    }
}

pub(super) fn reconcile(
    conn: &Connection,
    data: &Path,
    now: Option<i64>,
) -> Result<Mailboxes, AppError> {
    let tx = conn.unchecked_transaction().map_err(db_error)?;
    let settings = companion_settings::get(&tx)?;
    let mut active = HashSet::new();
    let mut result = BTreeMap::new();
    let url = settings.relay_url.filter(|_| settings.relay_enabled);
    let mut stmt = tx
        .prepare(
            "SELECT d.id, p.id FROM companion_devices d
             LEFT JOIN companion_pairings p ON p.device_id=d.id AND p.state='confirmed'
             WHERE d.revoked_at IS NULL",
        )
        .map_err(db_error)?;
    let rows = stmt
        .query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
        })
        .map_err(db_error)?;
    for row in rows {
        let (id, mailbox) = row.map_err(db_error)?;
        active.insert(id.clone());
        // The random 16-byte pairing handle doubles as the shared mailbox address.
        if let (Some(url), Some(mailbox_id), Some(now)) = (&url, mailbox, now) {
            let Ok(key) = keys::mailbox(data, &id).and_then(|path| keys::load(&path)) else {
                continue;
            };
            let minute = now.max(0) as u64 / 60_000;
            result.insert(
                id,
                RelayMailbox {
                    url: url.clone(),
                    mailbox_id,
                    role_proof: role_proof(&key.0, Role::Gateway, minute),
                    registration: key.0,
                },
            );
        }
    }
    drop(stmt);
    tx.commit().map_err(db_error)?;
    if let Ok(entries) = fs::read_dir(data.join("companion")) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            if let Some(id) = name.to_str().and_then(|n| n.strip_suffix(".mailbox")) {
                if !active.contains(id) {
                    purge_mailbox_key(data, id);
                }
            }
        }
    }
    Ok(result)
}
