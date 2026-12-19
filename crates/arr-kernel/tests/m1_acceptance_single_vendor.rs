#[path = "common/acceptance.rs"]
mod acceptance;

#[test]
fn gemini_heals_once_with_audited_consent_and_l0() -> Result<(), Box<dyn std::error::Error>> {
    acceptance::check(
        &[
            "-p",
            "arrangement-studio",
            "--test",
            "v11_m2_workflow_integration",
        ],
        "m1_acceptance::gemini_heals_once_with_audited_consent_and_l0",
    )
}
