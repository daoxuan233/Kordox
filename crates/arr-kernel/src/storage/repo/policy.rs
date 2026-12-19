use rusqlite::{params, OptionalExtension, Row};
use serde_json::json;

use crate::{
    approval::guard::{desktop_owner, Action, Guard},
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ipc::dto::PolicyUpdateReq,
    orchestrator::budget::{self, BudgetLimits, BudgetState, Layer},
    policy::{legacy, validate_allowlist, PolicyPresetId, PolicyProfile},
    storage::{
        db::{db_error, db_unavailable},
        Storage,
    },
};

use super::{
    audit_logs::{insert, AuditEntry},
    encode_json, invalid_text, read_json, read_tag,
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
        preset: Option<PolicyPresetId>,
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
            if let Some(preset) = preset.filter(|_| !customized) {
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
        self.update_policy_as(desktop_owner(), req).await
    }

    pub async fn update_policy_as(
        &self,
        actor: arr_kernel_api::ActorContext,
        req: PolicyUpdateReq,
    ) -> Result<PolicyProfile, AppError> {
        self.guarded(Guard::new(actor, Action::PolicyChange, req.id.as_str().into()), move |guard, tx| {
            if let Some(allowlist) = &req.passthrough_allowlist {
                validate_allowlist(allowlist)?;
            }
            let previous = active(tx)?;
            let stored = tx.query_row(&format!("{SELECT} WHERE id = ?1"), [req.id.as_str()], decode)
                .optional().map_err(db_error)?;
            let rules = match (req.id.preset_rules(), req.rules) {
                (Some(preset), Some(rules)) if preset != rules => {
                    return Err(AppError::new(ErrorCode::InvalidArgument, "Select Custom to change preset rules"));
                }
                (Some(preset), _) => preset,
                (None, rules) => rules.or_else(|| stored.as_ref().map(|p| p.rules.clone()))
                    .unwrap_or_else(|| previous.rules.clone()),
            };
            let allowlist = req.passthrough_allowlist
                .or_else(|| stored.map(|p| p.passthrough_allowlist))
                .unwrap_or_default();
            if let Some(limits) = rules.budget_default {
                limits.validate()?;
            }
            let profile = PolicyProfile {
                id: req.id,
                active: true,
                rules,
                passthrough_allowlist: allowlist,
                updated_at: now_utc_ms(),
            };
            let payload = json!({"previous_value": previous, "id": profile.id,
                "rules": profile.rules, "passthroughAllowlist": profile.passthrough_allowlist});
            let summary = format!("Confirm policy {} (previously {}), with {} placement rules",
                profile.id.as_str(), previous.id.as_str(), profile.rules.placement_rules.len());
            let permit = guard.check(tx, None, &summary, &payload, req.confirm.as_ref())?;
            tx.execute("UPDATE policy_profiles SET active = 0 WHERE active = 1", []).map_err(db_error)?;
            tx.execute(
                "INSERT INTO policy_profiles (id, active, rules_json, passthrough_json, updated_at)
                 VALUES (?1, 1, ?2, ?3, ?4) ON CONFLICT(id) DO UPDATE SET
                 active = 1, rules_json = excluded.rules_json, passthrough_json = excluded.passthrough_json,
                 updated_at = excluded.updated_at",
                params![profile.id.as_str(), encode_json(&profile.rules)?, encode_json(&profile.passthrough_allowlist)?, profile.updated_at],
            ).map_err(db_error)?;
            guard.succeeded(tx, permit, json!({"previous_value": previous, "new_value": profile}),
                "policy_updated", "policy_profile", json!({
                    "previousPreset": previous.id,
                    "placementRulesChanged": previous.rules != profile.rules,
                    "passthroughChanged": previous.passthrough_allowlist != profile.passthrough_allowlist,
                }))?;
            Ok(profile)
        }).await
    }
}

pub(super) fn budget_for_run(
    conn: &rusqlite::Connection,
    project: &str,
    actor: &arr_kernel_api::ActorContext,
    explicit: Option<BudgetLimits>,
) -> Result<Option<BudgetState>, AppError> {
    if explicit.is_some() {
        return BudgetState::resolve(actor, explicit, None, None);
    }
    #[derive(serde::Deserialize)]
    struct ProjectBudget {
        v: u8,
        layer: Layer,
        #[serde(flatten)]
        limits: BudgetLimits,
    }
    // Read the same versioned setting as settings.rs, inside run creation's
    // transaction so selection and freezing cannot observe different snapshots.
    let project_budget = conn
        .query_row(
            "SELECT value_json FROM app_settings WHERE key=?1",
            [format!("project.budget_default:{project}")],
            |row| read_json::<ProjectBudget>(row, 0),
        )
        .optional()
        .map_err(db_error)?;
    if let Some(budget) = project_budget {
        if budget.v != budget::SCHEMA_VERSION || budget.layer != Layer::ProjectDefault {
            return Err(db_unavailable("Invalid project budget default"));
        }
        return BudgetState::resolve(actor, None, Some(budget.limits), None);
    }
    BudgetState::resolve(actor, None, None, active(conn)?.rules.budget_default)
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
        rules: legacy::decode_rules(&row.get::<_, String>(2)?)
            .map_err(|error| invalid_text(2, error))?,
        passthrough_allowlist: read_json(row, 3)?,
        updated_at: row.get(4)?,
    })
}
