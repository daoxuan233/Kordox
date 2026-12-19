//! Read compatibility for pre-placement policies. New saves use PolicyRules.

use serde_json::{json, Value};

use super::{
    DeviceScope, PlacementEffect, PlacementRule, PlacementSelector, PolicyPresetId, PolicyRules,
    RuleOrigin,
};

// Migration 0004 seeded both presets with an allowLocal<Provider> flag.
const LEGACY_KEY: &str = concat!("allowLocal", "Anthropic");

pub(crate) fn decode_rules(raw: &str) -> serde_json::Result<PolicyRules> {
    let mut value: Value = serde_json::from_str(raw)?;
    let Some(old) = value.as_object_mut().and_then(|map| map.remove(LEGACY_KEY)) else {
        return serde_json::from_value(value);
    };
    if value.get("placementRules").is_none() {
        let allowed = serde_json::from_value::<bool>(old)?;
        value["placementRules"] = json!((!allowed)
            .then(migrated_rule)
            .into_iter()
            .collect::<Vec<_>>());
    }
    serde_json::from_value(value)
}

fn migrated_rule() -> PlacementRule {
    PlacementRule {
        id: "migrated-local-anthropic".into(),
        enabled: true,
        selector: PlacementSelector {
            provider: Some("anthropic".into()),
            executable: None,
            model: None,
            device_scope: DeviceScope::Local,
        },
        effect: PlacementEffect::Deny,
        origin: RuleOrigin::Migrated,
        reason: Some("Preserved the previous local execution restriction".into()),
    }
}

pub(crate) fn take_alias_preset(raw: &mut Value) -> serde_json::Result<Option<PolicyPresetId>> {
    raw.get_mut("policies")
        .and_then(Value::as_object_mut)
        .and_then(|policies| policies.remove(LEGACY_KEY))
        .map(|old| {
            serde_json::from_value::<bool>(old).map(|allowed| {
                if allowed {
                    PolicyPresetId::Standard
                } else {
                    PolicyPresetId::Strict
                }
            })
        })
        .transpose()
}
