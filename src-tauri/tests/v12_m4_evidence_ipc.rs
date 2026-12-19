#[path = "../../crates/arr-kernel/tests/fixtures/v12_m4/evidence/mod.rs"]
mod evidence;

use arrangement_studio::ipc::commands::{apply_feature_setting, evidence::report};
use evidence::{Fixture, TestResult};
use serde_json::{json, to_value};

#[tokio::test]
async fn evidence_report_get_is_read_only_for_unsealed_batches() -> TestResult {
    let f = Fixture::new()?;
    let before = f.counts()?;
    let version = || {
        f.sql
            .query_row("PRAGMA data_version", [], |r| r.get::<_, i64>(0))
    };
    let start = version()?;
    for id in ["b", "nonexistent"] {
        assert_eq!(to_value(report(&f.db, id).await?)?, json!({"view":null}));
        assert!(f.db.evidence_report_view(id).await?.is_none());
    }
    assert_eq!(version()?, start);
    assert_eq!(before, f.counts()?);
    assert!(f.finish().await?.is_empty());
    Ok(())
}

#[tokio::test]
async fn desktop_switch_changes_only_the_report_not_the_seal() -> TestResult {
    let f = Fixture::new()?;
    let before = f.counts()?;
    apply_feature_setting(
        &f.db,
        "evidence.report".into(),
        json!({"v":1,"enabled":false}),
    )
    .await?;
    let sealed = f.seal().await?;
    let off = to_value(report(&f.db, "b").await?)?;
    assert_eq!(
        off,
        json!({"view":{
            "schema":"kordox.evidence/1","bundleSha256":sealed.sha256,
            "integrationCommit":"b".repeat(40),
            "summary":{"verifier":{"passed":0,"total":0},"adversarial":null,"ledger":0,
                       "openFindings":0,"contractChanges":null,"mutation":"disabled"},
            "reportState":"disabled","markdown":null,"markdownTruncated":false
        }})
    );
    apply_feature_setting(
        &f.db,
        "evidence.report".into(),
        json!({"v":1,"enabled":true}),
    )
    .await?;
    let on = to_value(report(&f.db, "b").await?)?;
    assert_eq!(on["view"]["summary"], off["view"]["summary"]);
    assert_eq!(on["view"]["reportState"], "enabled");
    assert_eq!(on["view"]["markdownTruncated"], false);
    assert!(on["view"]["markdown"]
        .as_str()
        .ok_or("markdown")?
        .contains(&sealed.sha256));
    assert_eq!(f.counts()?, [before[0] + 1, 1, 1, 0]);
    assert_eq!(f.finish().await?.len(), 1);
    Ok(())
}
