use arr_kernel::{
    ipc::dto::DecisionChoiceKind, policy::PolicyRules, storage::repo::settings::budget::Dimension,
};
use serde_json::json;

#[test]
fn budget_v2_wire_values_are_additive_and_old_policy_decodes() -> Result<(), serde_json::Error> {
    assert_eq!(
        serde_json::to_value(DecisionChoiceKind::UnlimitedThisRun)?,
        "unlimited_this_run"
    );
    assert_eq!(
        serde_json::from_value::<DecisionChoiceKind>(json!("unlimited_this_run"))?,
        DecisionChoiceKind::UnlimitedThisRun
    );
    assert_eq!(
        serde_json::to_value([Dimension::Tokens, Dimension::Cost])?,
        json!(["tokens", "cost"])
    );
    let old: PolicyRules = serde_json::from_value(json!({"placementRules":[]}))?;
    assert!(old.budget_default.is_none());
    assert!(!old.auto_resume_local);
    Ok(())
}
