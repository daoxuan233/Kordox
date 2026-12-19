use arr_kernel::{
    error::ErrorCode,
    ipc::{dto::EvalReportReadReq, eval::eval_report_read},
};
use serde_json::{json, Value};
use std::fs;

type Test = Result<(), Box<dyn std::error::Error>>;

fn metrics() -> Value {
    json!({
        "engineKnown":true,"passRate":0.5,"completedRuns":2,"passedRuns":1,
        "reviewRounds":3,"decisions":4,"usageEvents":1,"inputTokens":40,"outputTokens":2,
        "totalTokens":42,"costMicros":7,"elapsedMs":100,
        "eventKinds":{"run.finished":2},"unknownEventKinds":{},"unknownRowTypes":{},"newerSchemaEvents":0
    })
}

#[test]
fn compare_and_single_metrics_round_trip_without_writes() -> Test {
    let tmp = tempfile::tempdir()?;
    let dir = tmp.path().join("eval-reports");
    assert_eq!(
        eval_report_read(tmp.path(), Default::default())
            .unwrap_err()
            .code,
        ErrorCode::NotFound
    );
    assert!(!dir.exists());
    fs::create_dir(&dir)?;
    let pair = json!({"a":metrics(),"b":metrics(),"comparisonSetVersion":"v3"}).to_string();
    fs::write(dir.join("latest.json"), &pair)?;
    let view = eval_report_read(tmp.path(), Default::default())?;
    assert_eq!(view.report_id, "latest");
    assert_eq!(view.comparison_set_version.as_deref(), Some("v3"));
    assert_eq!(json!(view.a), metrics());
    assert_eq!(json!(view.b), metrics());
    assert_eq!(fs::read_to_string(dir.join("latest.json"))?, pair);
    fs::write(dir.join("trial-1.json"), metrics().to_string())?;
    let single = eval_report_read(
        tmp.path(),
        EvalReportReadReq {
            report_id: Some("trial-1".into()),
        },
    )?;
    assert!(single.b.is_none());
    assert_eq!(single.a.total_tokens, 42);
    assert_eq!(fs::read_dir(dir)?.count(), 2);
    Ok(())
}

#[test]
fn rejects_invalid_ids_unstructured_reports_and_unsafe_numbers() -> Test {
    let tmp = tempfile::tempdir()?;
    let dir = tmp.path().join("eval-reports");
    fs::create_dir(&dir)?;
    for id in [
        "",
        "..",
        "../outside",
        r"..\other",
        r"C:\file",
        "a/b",
        "a.json",
        "a:b",
    ] {
        let req = EvalReportReadReq {
            report_id: Some(id.into()),
        };
        assert_eq!(
            eval_report_read(tmp.path(), req).unwrap_err().code,
            ErrorCode::InvalidArgument
        );
    }
    let mut large = metrics();
    large["costMicros"] = json!(9_007_199_254_740_992_u64);
    for raw in [
        "valid".into(),
        "{".into(),
        json!({"a":metrics()}).to_string(),
        large.to_string(),
    ] {
        fs::write(dir.join("latest.json"), raw)?;
        assert_eq!(
            eval_report_read(tmp.path(), Default::default())
                .unwrap_err()
                .code,
            ErrorCode::InvalidArgument
        );
    }
    Ok(())
}

#[test]
fn enforces_two_mib_including_whitespace() -> Test {
    let tmp = tempfile::tempdir()?;
    let dir = tmp.path().join("eval-reports");
    fs::create_dir(&dir)?;
    let mut data = metrics().to_string().into_bytes();
    data.resize(2 * 1024 * 1024, b' ');
    fs::write(dir.join("latest.json"), &data)?;
    eval_report_read(tmp.path(), Default::default())?;
    data.push(b' ');
    fs::write(dir.join("latest.json"), data)?;
    assert_eq!(
        eval_report_read(tmp.path(), Default::default())
            .unwrap_err()
            .code,
        ErrorCode::InvalidArgument
    );
    Ok(())
}

#[cfg(unix)]
#[test]
fn refuses_redirected_directory_and_file() -> Test {
    use std::os::unix::fs::symlink;
    let tmp = tempfile::tempdir()?;
    let other = tempfile::tempdir()?;
    let dir = tmp.path().join("eval-reports");
    fs::write(other.path().join("latest.json"), metrics().to_string())?;
    symlink(other.path(), &dir)?;
    assert_eq!(
        eval_report_read(tmp.path(), Default::default())
            .unwrap_err()
            .code,
        ErrorCode::InvalidArgument
    );
    fs::remove_file(&dir)?;
    fs::create_dir(&dir)?;
    symlink(other.path().join("latest.json"), dir.join("latest.json"))?;
    assert_eq!(
        eval_report_read(tmp.path(), Default::default())
            .unwrap_err()
            .code,
        ErrorCode::InvalidArgument
    );
    Ok(())
}
