use arrangement_studio::ipc::dto::{
    RouteAdjustment, RoutingSuggestionAcceptReq, RoutingSuggestionAccepted,
};
use serde_json::{from_value, json, to_value};

#[test]
fn desktop_accepts_only_the_seat_reference_not_client_supplied_evidence(
) -> Result<(), Box<dyn std::error::Error>> {
    let seat = json!({"aliasId":"next","deviceId":"local","executableId":"tool"});
    let wire = json!({"runId":"r","slot":"executor","seat":seat});
    let req: RoutingSuggestionAcceptReq = from_value(wire.clone())?;
    for field in [
        "mode",
        "actor",
        "from",
        "lowerBoundPermille",
        "samples",
        "appliesToSteps",
    ] {
        let mut forged = wire.clone();
        forged[field] = json!("forged");
        assert!(from_value::<RoutingSuggestionAcceptReq>(forged).is_err());
    }
    let accepted = RoutingSuggestionAccepted {
        run_id: req.run_id,
        slot: req.slot,
        seat: req.seat,
        applies_to_steps: vec!["pending".into()],
    };
    assert_eq!(
        to_value(accepted)?,
        json!({"runId":"r","slot":"executor","seat":seat,"appliesToSteps":["pending"]})
    );
    for mode in ["suggested", "applied"] {
        let adjustment = json!({"kind":"data_driven","slot":"executor",
            "from":{"aliasId":"old","deviceId":"local","executableId":"tool"},"to":seat,
            "prefix":"src/","lowerBoundPermille":723,"samples":10,"mode":mode});
        assert_eq!(
            to_value(from_value::<RouteAdjustment>(adjustment.clone())?)?,
            adjustment
        );
    }
    Ok(())
}
