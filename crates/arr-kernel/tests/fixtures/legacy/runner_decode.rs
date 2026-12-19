use super::*;

#[test]
fn legacy_runner_mac_bridge_decodes_readonly() -> Result {
    let raw = history()?["runner"].clone();
    let kind: RunnerKind = serde_json::from_value(raw.clone())?;
    assert_eq!(serde_json::to_value(&kind)?, raw);
    let mut registry = RunnerSet::default();
    let error = registry
        .register(Arc::new(Replay::new(
            kind.to_string(),
            false,
            FixtureFailure::LostResult,
        )))
        .err()
        .ok_or("retired runner registered")?;
    assert_eq!(error.code, ErrorCode::ConfigInvalid);
    assert!(!registry.contains(kind.as_str()));
    Ok(())
}
