use arr_kernel::runner::OutputSchemaRef;
use arr_types::{ExeCaps, VerifiedBy};
#[test]
fn declaration_alone_and_stale_or_negative_proof_leave_arguments_untouched() {
    let mut caps = ExeCaps::default();
    let declared = vec!["output_schema".to_string()];
    let schema = OutputSchemaRef::PlanProposal;
    caps.supports_json_schema.declared = Some(true);
    assert!(schema.enabled(&declared, &caps).is_none());
    caps.supports_json_schema.verified = Some(VerifiedBy {
        via: "probe:local".into(),
        at: 1,
        probe_version: ExeCaps::PROBE_VERSION + 1,
    });
    assert!(schema.enabled(&declared, &caps).is_none());
    if let Some(v) = &mut caps.supports_json_schema.verified {
        v.probe_version = ExeCaps::PROBE_VERSION;
    }
    assert!(schema.enabled(&[], &caps).is_none());
    assert!(schema.enabled(&declared, &caps).is_some());
    caps.supports_json_schema.declared = Some(false);
    assert!(schema.enabled(&declared, &caps).is_none());
}
