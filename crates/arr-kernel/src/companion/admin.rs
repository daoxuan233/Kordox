//! Desktop-only configuration and durable status. Live path availability and
//! sleep inhibition belong to the host, not to the stored enable flags.
use arr_ccp::wire::InboxSegment;
use arr_kernel_api::AuditOutcome;
use serde_json::json;

use super::{devices::admin, inbox, invalid};
use crate::{
    approval::guard::CompanionAdmin,
    error::AppError,
    storage::{
        repo::{approval_audit::db_error, companion_sessions, companion_settings as settings},
        Storage,
    },
};

pub struct Settings {
    pub tailnet_wss_enabled: bool,
    pub keep_awake_pinned: bool,
    pub listen_port: Option<u16>,
    pub relay_enabled: bool,
    pub relay_kind: Option<String>,
    pub relay_url: Option<String>,
    pub relay_consent: bool,
}

pub struct StatusSnapshot {
    pub gateway_enabled: bool,
    pub tailnet_wss_enabled: bool,
    pub keep_awake_pinned: bool,
    pub listen_port: Option<u16>,
    pub relay_enabled: bool,
    pub relay_kind: Option<String>,
    pub relay_url: Option<String>,
    pub relay_consented_at: Option<i64>,
    pub vapid_public_key: Option<String>,
    pub updated_at: Option<i64>,
    pub session_count: usize,
    pub pending_count: usize,
    pub paired_device_count: usize,
}

pub struct SessionInfo {
    pub id: String,
    pub device_id: String,
    pub path: String,
    pub created_at: i64,
    pub last_request_at: i64,
}

pub async fn gateway_set(
    db: &Storage,
    enabled: bool,
    tailnet_wss_enabled: bool,
    keep_awake_pinned: bool,
    listen_port: Option<u16>,
    now: i64,
) -> Result<(), AppError> {
    db.guarded(
        admin(CompanionAdmin::Gateway, "gateway"),
        move |guard, tx| {
            guard.authorize(tx, None)?;
            let old = settings::get(tx)?;
            if old.gateway_enabled != enabled
                || old.tailnet_wss_enabled != tailnet_wss_enabled
                || old.keep_awake_pinned != keep_awake_pinned
                || old.listen_port != listen_port
            {
                settings::set_gateway(
                    tx,
                    enabled,
                    tailnet_wss_enabled,
                    keep_awake_pinned,
                    listen_port,
                    now,
                )?;
            }
            guard.append(tx, AuditOutcome::Succeeded, json!({"enabled":enabled}))?;
            Ok(())
        },
    )
    .await
}

pub async fn settings_set(db: &Storage, input: Settings, now: i64) -> Result<(), AppError> {
    db.guarded(
        admin(CompanionAdmin::Gateway, "settings"),
        move |guard, tx| {
            guard.authorize(tx, None)?;
            let old = settings::get(tx)?;
            let kind = input.relay_kind.as_deref();
            let url = input.relay_url.as_deref();
            if kind.is_some() != url.is_some()
                || url.is_some_and(|url| {
                    url.contains(['@', '?', '#', '\\'])
                        || url.chars().any(|c| c.is_whitespace() || c.is_control())
                        || url.starts_with("wss:///")
                })
            {
                return Err(invalid());
            }
            // Consent is bound to the exact provider and endpoint. A disabled
            // configuration cannot pre-authorize a future first connection.
            let consented_at =
                if old.relay_kind == input.relay_kind && old.relay_url == input.relay_url {
                    old.relay_consented_at
                } else {
                    None
                }
                .or_else(|| (input.relay_enabled && input.relay_consent).then_some(now));
            settings::set_relay(tx, input.relay_enabled, kind, url, consented_at, now)?;
            settings::set_gateway(
                tx,
                old.gateway_enabled,
                input.tailnet_wss_enabled,
                input.keep_awake_pinned,
                input.listen_port,
                now,
            )?;
            guard.append(
                tx,
                AuditOutcome::Succeeded,
                json!({"relayEnabled":input.relay_enabled,"relayKind":kind}),
            )?;
            Ok(())
        },
    )
    .await
}

pub async fn status_snapshot(db: &Storage) -> Result<StatusSnapshot, AppError> {
    db.read(|conn| {
        let tx = conn.unchecked_transaction().map_err(db_error)?;
        let cfg = settings::get(&tx)?;
        let paired_device_count = tx
            .query_row(
                "SELECT COUNT(*) FROM companion_devices WHERE revoked_at IS NULL",
                [],
                |row| {
                    let count = row.get::<_, i64>(0)?;
                    usize::try_from(count)
                        .map_err(|_| rusqlite::Error::IntegralValueOutOfRange(0, count))
                },
            )
            .map_err(db_error)?;
        let session_count = companion_sessions::list_open(&tx, None)?.len();
        let mut pending_count = 0;
        let mut cursor = None;
        loop {
            let page = inbox::page(&tx, None, InboxSegment::All, cursor.as_deref(), None)?;
            pending_count += page.cards.len();
            cursor = page.next_cursor;
            if cursor.is_none() {
                break;
            }
        }
        Ok(StatusSnapshot {
            gateway_enabled: cfg.gateway_enabled,
            tailnet_wss_enabled: cfg.tailnet_wss_enabled,
            keep_awake_pinned: cfg.keep_awake_pinned,
            listen_port: cfg.listen_port,
            relay_enabled: cfg.relay_enabled,
            relay_kind: cfg.relay_kind,
            relay_url: cfg.relay_url,
            relay_consented_at: cfg.relay_consented_at,
            vapid_public_key: cfg.vapid_public_key,
            updated_at: cfg.updated_at,
            session_count,
            pending_count,
            paired_device_count,
        })
    })
    .await
}

pub async fn sessions_list(db: &Storage) -> Result<Vec<SessionInfo>, AppError> {
    db.read(|conn| {
        Ok(companion_sessions::list_open(conn, None)?
            .into_iter()
            .map(|row| SessionInfo {
                id: row.id,
                device_id: row.device_id,
                path: row.path,
                created_at: row.created_at,
                last_request_at: row.last_request_at,
            })
            .collect())
    })
    .await
}
