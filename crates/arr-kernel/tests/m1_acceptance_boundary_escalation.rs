#[path = "common/acceptance.rs"]
mod acceptance;

const TARGET: &[&str] = &[
    "-p",
    "arrangement-studio",
    "--test",
    "v11_m2_workflow_integration",
];

#[test]
fn in_scope_entropy_requires_t2() -> Result<(), Box<dyn std::error::Error>> {
    acceptance::check(TARGET, "m1_acceptance::in_scope_entropy_requires_t2")
}

#[test]
fn scope_escalates_to_t3_but_hook_integrity_cannot_be_approved(
) -> Result<(), Box<dyn std::error::Error>> {
    acceptance::check(
        TARGET,
        "m1_acceptance::scope_escalates_to_t3_but_hook_integrity_cannot_be_approved",
    )
}
