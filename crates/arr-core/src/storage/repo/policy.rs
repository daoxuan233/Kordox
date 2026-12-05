use rusqlite::{params, OptionalExtension, Row};
use serde_json::json;

use crate::{
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ipc::dto::PolicyUpdateReq,
    policy::{validate_allowlist, PolicyPresetId, PolicyProfile},
    storage::{
        db::{db_error, db_unavailable},
        Storage,
    },
};

use super::{
    audit_logs::{insert, AuditEntry},
    encode_json, read_json, read_tag,
};

const SELECT: &str =
    "SELECT id, active, rules_json, passthrough_json, updated_at FROM policy_profiles";

impl Storage {
    pub(crate) async fn v3_config_migrated(&self) -> Result<bool, AppError> {
        self.read(|db| {
            db.query_row(
                "SELECT EXISTS(SELECT 1 FROM audit_logs WHERE action = 'v3_config_migrated')",
                [],
                |row| row.get(0),
            )
            .map_err(db_error)
        })
        .await
    }

    pub(crate) async fn record_v3_config_migration(
        &self,
        preset: PolicyPresetId,
    ) -> Result<(), AppError> {
        self.write(move |db| {
            let tx = db
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .map_err(db_error)?;
            let migrated: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM audit_logs WHERE action = 'v3_config_migrated')",
                    [],
                    |row| row.get(0),
                )
                .map_err(db_error)?;
            if migrated {
                return Ok(());
            }
            let customized: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM audit_logs WHERE action = 'policy_updated')",
                    [],
                    |row| row.get(0),
                )
                .map_err(db_error)?;
            if !customized {
                tx.execute("UPDATE policy_profiles SET active = 0 WHERE active = 1", [])
                    .map_err(db_error)?;
                tx.execute(
                    "UPDATE policy_profiles SET active = 1 WHERE id = ?1",
                    [preset.as_str()],
                )
                .map_err(db_error)?;
            }
            insert(
                &tx,
                AuditEntry {
                    actor: "system".into(),
                    action: "v3_config_migrated".into(),
                    subject_type: Some("config".into()),
                    subject_id: Some("v3".into()),
                    payload: Some(json!({ "preset": active(&tx)?.id })),
                },
            )?;
            tx.commit().map_err(db_error)?;
            Ok(())
        })
        .await
    }

    pub async fn list_policy_profiles(&self) -> Result<Vec<PolicyProfile>, AppError> {
        self.read(|conn| {
            let mut stmt = conn
                .prepare(&format!("{SELECT} ORDER BY id"))
                .map_err(db_error)?;
            let rows = stmt.query_map([], decode).map_err(db_error)?;
            rows.collect::<rusqlite::Result<_>>().map_err(db_error)
        })
        .await
    }

    pub async fn active_policy(&self) -> Result<PolicyProfile, AppError> {
        self.read(active).await
    }

    pub async fn update_policy(&self, req: PolicyUpdateReq) -> Result<PolicyProfile, AppError> {
        if let Some(allowlist) = &req.passthrough_allowlist {
            validate_allowlist(allowlist)?;
        }
        self.write(move |conn| {
            let tx = conn.transaction().map_err(db_error)?;
            let previous = active(&tx)?;
            let stored = tx.query_row(&format!("{SELECT} WHERE id = ?1"), [req.id.as_str()], decode)
                .optional().map_err(db_error)?;
            let rules = match (req.id.preset_rules(), req.rules) {
                (Some(preset), Some(rules)) if preset != rules => {
                    return Err(AppError::new(ErrorCode::InvalidArgument, "Select Custom to change preset rules"));
                }
                (Some(preset), _) => preset,
                (None, rules) => rules.or_else(|| stored.as_ref().map(|p| p.rules)).unwrap_or(previous.rules),
            };
            let allowlist = req.passthrough_allowlist
                .or_else(|| stored.map(|p| p.passthrough_allowlist))
                .unwrap_or_default();
            let profile = PolicyProfile {
                id: req.id,
                active: true,
                rules,
                passthrough_allowlist: allowlist,
                updated_at: now_utc_ms(),
            };
            tx.execute("UPDATE policy_profiles SET active = 0 WHERE active = 1", []).map_err(db_error)?;
            tx.execute(
                "INSERT INTO policy_profiles (id, active, rules_json, passthrough_json, updated_at)
                 VALUES (?1, 1, ?2, ?3, ?4) ON CONFLICT(id) DO UPDATE SET
                 active = 1, rules_json = excluded.rules_json, passthrough_json = excluded.passthrough_json,
                 updated_at = excluded.updated_at",
                params![profile.id.as_str(), encode_json(&rules)?, encode_json(&profile.passthrough_allowlist)?, profile.updated_at],
            ).map_err(db_error)?;
            insert(&tx, AuditEntry {
                actor: "user".into(),
                action: "policy_updated".into(),
                subject_type: Some("policy_profile".into()),
                subject_id: Some(profile.id.as_str().into()),
                payload: Some(json!({
                    "previousPreset": previous.id,
                    "allowLocalAnthropic": rules.allow_local_anthropic,
                    "passthroughChanged": previous.passthrough_allowlist != profile.passthrough_allowlist,
                })),
            })?;
            tx.commit().map_err(db_error)?;
            Ok(profile)
        }).await
    }
}

fn active(conn: &rusqlite::Connection) -> Result<PolicyProfile, AppError> {
    conn.query_row(&format!("{SELECT} WHERE active = 1"), [], decode)
        .optional()
        .map_err(db_error)?
        .ok_or_else(|| db_unavailable("No active policy profile"))
}

fn decode(row: &Row<'_>) -> rusqlite::Result<PolicyProfile> {
    Ok(PolicyProfile {
        id: read_tag(row, 0)?,
        active: row.get(1)?,
        rules: read_json(row, 2)?,
        passthrough_allowlist: read_json(row, 3)?,
        updated_at: row.get(4)?,
    })
}

#[cfg(test)]
mod tests {
    use crate::policy::PolicyPresetId;

    #[test]
    fn builtin_presets_have_fixed_rules() {
        assert_eq!(
            PolicyPresetId::Strict
                .preset_rules()
                .map(|p| p.allow_local_anthropic),
            Some(false)
        );
        assert_eq!(
            PolicyPresetId::Standard
                .preset_rules()
                .map(|p| p.allow_local_anthropic),
            Some(true)
        );
        assert_eq!(PolicyPresetId::Custom.preset_rules(), None);
    }
}
