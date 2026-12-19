use arrangement_studio::orchestrator::events::race_report::{
    RaceReportGetReq, RaceReportGetResult, RaceWeeklyGetReq,
};
use serde_json::{from_value, json, to_value};

#[test]
fn race_report_and_weekly_requests_are_read_only() -> Result<(), serde_json::Error> {
    let req: RaceReportGetReq = from_value(json!({"runId":"r"}))?;
    assert_eq!(req.run_id, "r");
    assert!(from_value::<RaceReportGetReq>(json!({"runId":"r","reportState":"enabled"})).is_err());
    let week: RaceWeeklyGetReq = from_value(json!({"projectId":"p"}))?;
    assert_eq!(week.project_id, "p");
    assert!(week.end_ms.is_none());
    let at: RaceWeeklyGetReq = from_value(json!({"projectId":"p","endMs":1234567890000_i64}))?;
    assert_eq!(at.end_ms, Some(1234567890000));
    assert!(from_value::<RaceWeeklyGetReq>(json!({"projectId":"p","accept":true})).is_err());
    Ok(())
}

#[tokio::test]
async fn empty_reads_preserve_switch_state_and_seven_day_bounds(
) -> Result<(), Box<dyn std::error::Error>> {
    use arr_kernel::{paths::AppPaths, storage::Storage};
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let db = Storage::init(&AppPaths {
        data_dir: root.into(),
        db_path: root.join("reports.db"),
        config_dir: root.into(),
        aliases_path: root.join("aliases.json"),
        log_dir: root.into(),
        temp_dir: root.into(),
        sandbox_work_dir: root.into(),
    })?;
    for state in ["enabled", "disabled"] {
        if state == "disabled" {
            db.feature_setting_set("evidence.report", json!({"v":1,"enabled":false}))
                .await?;
        }
        let result: RaceReportGetResult = db.race_report_get("r".into()).await?;
        assert_eq!(
            to_value(result)?,
            json!({"report":null,"reportState":state,"shareText":null})
        );
    }
    let week = db.race_weekly_get("p".into(), Some(604800001)).await?;
    assert_eq!(
        to_value(week)?,
        json!({"from":1,"to":604800001,"races":0,"families":[],"suggestions":[]})
    );
    assert!(db
        .race_weekly_get("p".into(), Some(i64::MIN))
        .await
        .is_err());
    Ok(())
}
