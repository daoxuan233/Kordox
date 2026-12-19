use std::{fs, io, path::Path};

use arr_ccp::wire::DeviceTier;
use arr_kernel_api::{ActorContext, AuditOutcome};
use rusqlite::params;
use serde_json::json;

use super::{invalid, keys, session::Sessions};
use crate::{
    approval::guard::{desktop_owner, Action, CompanionAdmin, Guard},
    error::AppError,
    paths::is_link_or_reparse,
    storage::{
        repo::{
            approval_audit::{db_error, encode_tag},
            companion_devices, companion_outbox, companion_sessions as ledger, companion_settings,
        },
        Storage,
    },
};

pub(super) fn admin(action: CompanionAdmin, id: &str) -> Guard {
    Guard::new(desktop_owner(), Action::CompanionAdmin(action), id.into())
}

pub struct Policy {
    pub scopes: Vec<String>,
    pub tier_max: DeviceTier,
    pub grants: Vec<String>,
    pub allow_task_dispatch: bool,
    pub max_task_budget_tokens: u64,
    pub require_webauthn_t2: bool,
}

pub async fn update(db: &Storage, id: &str, policy: Policy) -> Result<(), AppError> {
    let guard = admin(CompanionAdmin::UpdateGrants, id);
    db.guarded(guard, move |guard, tx| {
        guard.authorize(tx, None)?;
        if !policy.require_webauthn_t2 {
            return Err(invalid());
        }
        let changed = tx
            .execute(
                "UPDATE companion_devices SET scopes_json=?2, tier_max=?3, grants_json=?4,
             allow_task_dispatch=?5, max_task_budget_tokens=?6, require_webauthn_t2=1
             WHERE id=?1 AND revoked_at IS NULL",
                params![
                    guard.action.target_id,
                    json!(policy.scopes).to_string(),
                    encode_tag(policy.tier_max)?,
                    json!(policy.grants).to_string(),
                    policy.allow_task_dispatch,
                    i64::try_from(policy.max_task_budget_tokens).map_err(|_| invalid())?,
                ],
            )
            .map_err(db_error)?;
        if changed != 1 {
            return Err(invalid());
        }
        guard.append(
            tx,
            AuditOutcome::Succeeded,
            json!({"tierMax":policy.tier_max}),
        )?;
        Ok(())
    })
    .await
}

pub async fn set_task_dispatch(
    db: &Storage,
    id: &str,
    allowed: bool,
    now: i64,
) -> Result<(), AppError> {
    let guard = admin(CompanionAdmin::UpdateGrants, id);
    db.guarded(guard, move |guard, tx| {
        guard.authorize(tx, None)?;
        let id = &guard.action.target_id;
        let changed = tx
            .execute(
                "UPDATE companion_devices SET allow_task_dispatch=?2
                 WHERE id=?1 AND revoked_at IS NULL AND require_webauthn_t2=1",
                params![id, allowed],
            )
            .map_err(db_error)?;
        if changed != 1 {
            return Err(invalid());
        }
        let device = companion_devices::by_id(tx, id)?.ok_or_else(invalid)?;
        let scopes: Vec<String> =
            serde_json::from_str(&device.scopes_json).map_err(|_| invalid())?;
        let summary = json!({"type":"device.updated","allowTaskDispatch":allowed}).to_string();
        for project in &scopes {
            companion_outbox::append(tx, project, None, "device.updated", &summary, now)?;
        }
        companion_outbox::prune(tx, now)?;
        guard.append(
            tx,
            AuditOutcome::Succeeded,
            json!({"allowTaskDispatch":allowed}),
        )?;
        Ok(())
    })
    .await
}

pub(super) fn purge_mailbox_key(data: &Path, id: &str) {
    let Ok(path) = keys::mailbox(data, id) else {
        return;
    };
    if fs::symlink_metadata(data.join("companion")).is_ok_and(|m| is_link_or_reparse(&m)) {
        tracing::warn!("Refusing linked Companion key directory");
        return;
    }
    if let Err(err) = fs::remove_file(path) {
        if err.kind() != io::ErrorKind::NotFound {
            tracing::warn!("Companion key cleanup deferred until startup");
        }
    }
}

pub fn evict(sessions: &mut Sessions, device_id: &str) -> usize {
    sessions.book.evict(device_id)
}

pub async fn revoke(sessions: &mut Sessions, device: &str) -> Result<(), AppError> {
    revoke_targets(sessions, Some(device.to_owned()), desktop_owner()).await
}

pub async fn revoke_all(sessions: &mut Sessions) -> Result<(), AppError> {
    revoke_targets(sessions, None, desktop_owner()).await
}

pub async fn revoke_self(sessions: &mut Sessions, actor: ActorContext) -> Result<(), AppError> {
    if !actor.channel().is_companion() {
        return Err(invalid());
    }
    let id = actor.device_id().ok_or_else(invalid)?.to_owned();
    revoke_targets(sessions, Some(id), actor).await
}

async fn revoke_targets(
    sessions: &mut Sessions,
    device: Option<String>,
    actor: ActorContext,
) -> Result<(), AppError> {
    let (action, reason, close) = if actor.channel().is_companion() {
        (
            CompanionAdmin::SelfRevoke,
            "self",
            ledger::CloseReason::SelfRevoked,
        )
    } else if device.is_some() {
        (
            CompanionAdmin::Revoke,
            "desktop",
            ledger::CloseReason::Revoked,
        )
    } else {
        (
            CompanionAdmin::RevokeAll,
            "desktop_all",
            ledger::CloseReason::Revoked,
        )
    };
    let target = device.as_deref().unwrap_or("all").to_owned();
    let mut guard = Guard::new(actor, Action::CompanionAdmin(action), target);
    let book = sessions.book.clone();
    let data = sessions.data.clone();
    let clock = sessions.clock.clone();
    let changes = sessions.changes.clone();
    sessions
        .db
        .write(move |conn| {
            let (ids, epoch) = guard.transaction(conn, |guard, tx| {
                guard.authorize(tx, None)?;
                let ids = if let Some(id) = device {
                    vec![id]
                } else {
                    let mut stmt = tx
                        .prepare("SELECT id FROM companion_devices WHERE revoked_at IS NULL")
                        .map_err(db_error)?;
                    let rows = stmt.query_map([], |row| row.get(0)).map_err(db_error)?;
                    rows.collect::<rusqlite::Result<Vec<String>>>()
                        .map_err(db_error)?
                };
                let now = clock();
                for id in &ids {
                    companion_devices::revoke(tx, id, reason, now)?;
                    ledger::close_all_for_device(tx, id, close, now)?;
                }
                guard.append(
                    tx,
                    AuditOutcome::Succeeded,
                    json!({"reason":reason,"count":ids.len()}),
                )?;
                Ok((ids, companion_settings::get(tx)?.revocation_epoch))
            })?;
            // Same writer job as commit: cancellation cannot skip eviction or cleanup.
            for id in &ids {
                book.evict(id);
            }
            changes.send_replace(epoch);
            for id in ids {
                purge_mailbox_key(&data, &id);
            }
            Ok(())
        })
        .await
}
