use arr_kernel_api::ActorContext;
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use serde_json::json;
use ts_rs::TS;

use crate::{
    approval::guard::{desktop_owner, Action, Guard},
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ids::new_id,
    ipc::dto::ConsentGrantReq,
    storage::{db::db_error, Storage},
};

use super::{encode_tag, read_tag};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ConsentScope {
    LocalCliScan,
    EnvNameCheck,
    MdnsDiscovery,
    LiveProbe,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ConsentRecord {
    pub id: String,
    pub scope: ConsentScope,
    pub granted: bool,
    pub version: String,
    pub decided_at: i64,
}

impl Storage {
    pub async fn get_consent(
        &self,
        scope: ConsentScope,
    ) -> Result<Option<ConsentRecord>, AppError> {
        let scope = encode_tag(scope)?;
        self.read(move |conn| previous(conn, &scope)).await
    }

    pub async fn decide_consent(&self, req: ConsentGrantReq) -> Result<ConsentRecord, AppError> {
        self.decide_consent_as(desktop_owner(), req).await
    }

    pub async fn decide_consent_as(
        &self,
        actor: ActorContext,
        req: ConsentGrantReq,
    ) -> Result<ConsentRecord, AppError> {
        let scope = encode_tag(req.scope)?;
        self.guarded(Guard::new(actor, Action::ConsentChange, scope.clone()), move |guard, tx| {
            if !valid_version(&req.version) {
                return Err(AppError::new(ErrorCode::InvalidArgument, "Invalid consent version"));
            }
            let old = previous(tx, &scope)?;
            let permit = guard.check(tx, None, "", &serde_json::Value::Null, None)?;
            let record = tx.query_row(
                "INSERT INTO consent_records (id, scope, granted, version, decided_at)
                 VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT(scope) DO UPDATE SET
                   granted = excluded.granted, version = excluded.version, decided_at = excluded.decided_at
                 RETURNING id, scope, granted, version, decided_at",
                params![new_id(), scope, req.granted, req.version, now_utc_ms()], decode,
            ).map_err(db_error)?;
            guard.succeeded(tx, permit, json!({"previous_value": old, "new_value": record}),
                "consent_decided", "consent", json!({"granted": req.granted}))?;
            Ok(record)
        }).await
    }

    pub(crate) async fn probe_consent(&self, live: bool) -> Result<(), AppError> {
        if self
            .get_consent(ConsentScope::LocalCliScan)
            .await?
            .is_some_and(|c| !c.granted)
            || (live
                && self
                    .get_consent(ConsentScope::LiveProbe)
                    .await?
                    .is_some_and(|c| !c.granted))
        {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "CLI probe consent was declined",
            ));
        }
        Ok(())
    }
}

fn previous(conn: &Connection, scope: &str) -> Result<Option<ConsentRecord>, AppError> {
    conn.query_row(
        "SELECT id, scope, granted, version, decided_at FROM consent_records WHERE scope=?1",
        [scope],
        decode,
    )
    .optional()
    .map_err(db_error)
}

fn valid_version(version: &str) -> bool {
    !version.is_empty()
        && version.len() <= 32
        && version
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || b".-_".contains(&ch))
}

fn decode(row: &Row<'_>) -> rusqlite::Result<ConsentRecord> {
    Ok(ConsentRecord {
        id: row.get(0)?,
        scope: read_tag(row, 1)?,
        granted: row.get(2)?,
        version: row.get(3)?,
        decided_at: row.get(4)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn consent_version_is_a_bounded_identifier() {
        assert!(valid_version("1.1"));
        assert!(!valid_version(""));
        assert!(!valid_version("privacy statement\n"));
        assert!(!valid_version(&"x".repeat(33)));
    }
}
