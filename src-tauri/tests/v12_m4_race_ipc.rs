use arrangement_studio::ipc::dto::*;
use serde_json::{from_value, json, to_value};

#[test]
fn desktop_schedule_wire_is_versioned_and_not_a_ccp_dispatch(
) -> Result<(), Box<dyn std::error::Error>> {
    let budget = json!({"v":2,"maxTokens":50,"maxCostMicros":1,"warnRatio":0.8});
    let spec = json!({"projectId":"p","prompt":"change","refs":[],"budget":budget,
        "adversarial":{"enabled":false},"seats":[{"seatId":"a","model":"sol"},{"seatId":"b","model":"sol"}]});
    let req: RaceStartReq = from_value(json!({"spec":spec}))?;
    assert_eq!(req.spec.adversarial.tests_dir, ".kordox/race/tests");
    assert_eq!(to_value(req.spec.budget)?, budget);
    assert!(from_value::<RaceStartReq>(json!({"spec":spec,"notBefore":42})).is_err());
    let upsert: RaceScheduleUpsertReq = from_value(
        json!({"projectId":"p","spec":spec,"daysMask":31,
        "windowStartMin":1380,"windowEndMin":60,"timeZone":"UTC","refresh":[{"provider":"openai","minute":12}],"budget":budget}),
    )?;
    assert!(upsert.id.is_none());
    assert_eq!(upsert.refresh[0].minute, 12);
    let list: RaceScheduleListReq = from_value(json!({"projectId":"p"}))?;
    assert_eq!(list.project_id, "p");
    let consent = json!({"id":"schedule","expectedDigest":"a".repeat(64)});
    let _: RaceScheduleConsentReq = from_value(consent.clone())?;
    let mut spoofed = consent;
    spoofed["consentAuditSeq"] = json!(1);
    assert!(from_value::<RaceScheduleConsentReq>(spoofed).is_err());
    let _: RaceScheduleSetStateReq = from_value(json!({"id":"schedule","state":"paused"}))?;
    let fires: RaceScheduleFiresReq = from_value(json!({"scheduleId":"schedule"}))?;
    assert!(fires.cursor.is_none());
    assert_eq!(
        to_value(RaceScheduleFiresRes {
            items: vec![],
            next_cursor: None
        })?,
        json!({"items":[],"nextCursor":null})
    );
    Ok(())
}
