pub(crate) mod legacy;
mod placement;

use std::{collections::BTreeMap, sync::Arc};

use arr_kernel_api::{ConfirmGate, ConfirmReason};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use ts_rs::TS;

pub(crate) use placement::{PlacementBatch, PlacementCheck, PlacementContext};
pub use placement::{PlacementTarget, CONFIRM_WINDOW_MS};

use crate::{
    aliases::model::AliasConfig,
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    storage::Storage,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum PolicyPresetId {
    Strict,
    Standard,
    Custom,
}

impl PolicyPresetId {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Strict => "strict",
            Self::Standard => "standard",
            Self::Custom => "custom",
        }
    }

    pub(crate) fn preset_rules(self) -> Option<PolicyRules> {
        (self != Self::Custom).then(PolicyRules::default)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum DeviceScope {
    Any,
    Local,
    Remote,
    Device(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum PlacementEffect {
    Allow,
    Confirm,
    Deny,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum RuleOrigin {
    User,
    Migrated,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlacementSelector {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub executable: Option<String>,
    // A case-sensitive model ID glob with '*' and '?' wildcards.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub model: Option<String>,
    pub device_scope: DeviceScope,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlacementRule {
    pub id: String,
    pub enabled: bool,
    pub selector: PlacementSelector,
    pub effect: PlacementEffect,
    pub origin: RuleOrigin,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PolicyRules {
    pub placement_rules: Vec<PlacementRule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub budget_default: Option<crate::orchestrator::budget::BudgetLimits>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(as = "Option<bool>", optional)]
    pub auto_resume_local: bool,
}

pub type PassthroughAllowlist = BTreeMap<String, Vec<String>>;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PolicyProfile {
    pub id: PolicyPresetId,
    pub active: bool,
    pub rules: PolicyRules,
    pub passthrough_allowlist: PassthroughAllowlist,
    pub updated_at: i64,
}

#[derive(Debug, Clone)]
pub struct PolicyEngine(PolicyProfile);

impl PolicyEngine {
    pub fn new(profile: PolicyProfile) -> Self {
        Self(profile)
    }

    pub async fn load(storage: &Storage) -> Result<Self, AppError> {
        storage.active_policy().await.map(Self::new)
    }

    pub fn profile(&self) -> &PolicyProfile {
        &self.0
    }

    pub(crate) fn from_config(config: &AliasConfig) -> Result<&Self, AppError> {
        config.runtime_policy.as_ref().ok_or_else(|| {
            AppError::new(
                ErrorCode::GuardForbidden,
                "Runtime placement policy is unavailable",
            )
        })
    }

    pub fn check_placement(
        &self,
        target: PlacementTarget<'_>,
        scope: &Value,
        confirm: Option<&ConfirmGate>,
    ) -> Result<(), AppError> {
        self.confirm_rule(target)?;
        let batch = PlacementBatch::new(scope.clone(), self, [target]);
        if scope.is_null() {
            return if batch.is_empty() {
                Ok(())
            } else {
                Err(batch.challenge(0)?)
            };
        }
        batch.verify(confirm, now_utc_ms())
    }

    pub(crate) fn confirm_rule(
        &self,
        PlacementTarget {
            provider,
            executable,
            model,
            device_id,
            local,
        }: PlacementTarget<'_>,
    ) -> Result<Option<&PlacementRule>, AppError> {
        let matched = self.0.rules.placement_rules.iter().find(|rule| {
            rule.enabled
                && rule.selector.provider.as_deref().is_none_or(|expected| {
                    provider.is_some_and(|actual| actual.eq_ignore_ascii_case(expected))
                })
                && rule
                    .selector
                    .executable
                    .as_deref()
                    .is_none_or(|id| id == executable)
                && rule
                    .selector
                    .model
                    .as_deref()
                    .is_none_or(|pattern| model.is_some_and(|id| model_matches(pattern, id)))
                && match &rule.selector.device_scope {
                    DeviceScope::Any => true,
                    DeviceScope::Local => local,
                    DeviceScope::Remote => !local,
                    DeviceScope::Device(id) => id == device_id,
                }
        });
        let Some(rule) = matched else {
            return Ok(None);
        };
        match rule.effect {
            PlacementEffect::Allow => Ok(None),
            PlacementEffect::Deny => {
                let mut error = AppError::new(
                    ErrorCode::PlacementRuleDenied,
                    "The active policy denies this placement",
                );
                error.detail = Some(json!({"ruleId": rule.id}));
                Err(error)
            }
            PlacementEffect::Confirm => Ok(Some(rule)),
        }
    }

    pub(crate) fn passthrough_for(&self, executable: &str) -> &[String] {
        if self.0.id == PolicyPresetId::Strict {
            &[]
        } else {
            self.0
                .passthrough_allowlist
                .get(executable)
                .map_or(&[], Vec::as_slice)
        }
    }

    pub(crate) fn apply(&self, config: &mut AliasConfig) {
        config.runtime_policy = Some(self.clone());
        if self.0.id == PolicyPresetId::Strict {
            config.policies.passthrough_allowlist.clear();
        } else {
            config.policies.passthrough_allowlist = self.0.passthrough_allowlist.clone();
        }
    }

    /// Resolve against an overlay so policy changes never rewrite the alias document.
    pub async fn runtime_config(
        storage: &Storage,
        base: &AliasConfig,
    ) -> Result<Arc<AliasConfig>, AppError> {
        let mut config = base.clone();
        Self::load(storage).await?.apply(&mut config);
        crate::drivers::add_routes(storage, &mut config).await?;
        crate::devices::add_routes(storage, &mut config).await?;
        config.expand_neutral_seats();
        Ok(Arc::new(config))
    }
}

pub(crate) fn is_placement_error(error: &AppError) -> bool {
    error.code == ErrorCode::PlacementRuleDenied
        || (matches!(
            error.code,
            ErrorCode::ConfirmationRequired | ErrorCode::ConfirmDigestMismatch
        ) && error
            .detail
            .as_ref()
            .is_some_and(|detail| detail["reason"] == json!(ConfirmReason::PlacementConfirm)))
}

// After a mismatch, only the most recent '*' needs a retry with one more byte.
fn model_matches(pattern: &str, model: &str) -> bool {
    let (pattern, model) = (pattern.as_bytes(), model.as_bytes());
    let (mut p, mut m) = (0, 0);
    let mut star = None;
    while m < model.len() {
        match pattern.get(p) {
            Some(b'*') => {
                star = Some((p, m));
                p += 1;
            }
            Some(ch) if *ch == b'?' || *ch == model[m] => {
                p += 1;
                m += 1;
            }
            _ => {
                let Some((star_p, star_m)) = star else {
                    return false;
                };
                p = star_p + 1;
                m = star_m + 1;
                star = Some((star_p, m));
            }
        }
    }
    pattern[p..].iter().all(|ch| *ch == b'*')
}

pub use arr_types::environment::{valid_driver_id, validate_allowlist};
