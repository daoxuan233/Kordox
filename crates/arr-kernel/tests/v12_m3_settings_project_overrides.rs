#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

use arr_kernel::storage::{repo::settings::budget::BudgetLimits, Storage};
use rusqlite::Connection;
use serde_json::{json, Value};
use support::{Lab, Result};

fn value(c: &Connection, key: &str) -> Result<Value> {
    let raw: String = c.query_row(
        "SELECT value_json FROM app_settings WHERE key=?1",
        [key],
        |row| row.get(0),
    )?;
    Ok(serde_json::from_str(&raw)?)
}

#[tokio::test]
async fn auto_resume_is_opt_in_per_project_and_explicit_false_is_not_absence() -> Result {
    let lab = Lab::new()?;
    lab.sql.execute(
        "INSERT INTO app_settings(key,value_json,updated_at) VALUES('project.auto_resume','true',0)",
        [],
    )?;
    assert!(!lab.db.project_auto_resume("p1").await?);
    assert_eq!(lab.db.project_auto_resume_override("p1").await?, None);
    lab.db.set_project_auto_resume("p1", true).await?;
    assert!(lab.db.project_auto_resume("p1").await?);
    assert!(!lab.db.project_auto_resume("p2").await?);
    assert_eq!(lab.db.project_auto_resume_override("p2").await?, None);
    assert_eq!(
        value(&lab.sql, "project.auto_resume:p1")?,
        json!({"v":1,"enabled":true})
    );
    lab.db.set_project_auto_resume("p2", true).await?;
    lab.db.set_project_auto_resume("p1", false).await?;
    let reopened = Storage::attach(&lab.paths.db_path)?;
    assert_eq!(
        reopened.project_auto_resume_override("p1").await?,
        Some(false)
    );
    assert!(!reopened.project_auto_resume("p1").await?);
    assert!(reopened.project_auto_resume("p2").await?);
    Ok(())
}

#[tokio::test]
async fn budget_subset_roundtrips_overwrites_and_clears_only_the_selected_key() -> Result {
    let lab = Lab::new()?;
    let mut a = BudgetLimits::new(120, 50);
    a.warn_ratio = 0.7;
    let b = BudgetLimits::new(0, 0);
    assert_eq!(lab.db.project_budget_default("p1").await?, None);
    lab.db.set_project_auto_resume("p1", true).await?;
    lab.db.set_project_budget_default("p1", a).await?;
    assert_eq!(lab.db.project_budget_default("p2").await?, None);
    assert_eq!(lab.db.project_budget_default("p1").await?, Some(a));
    assert_eq!(
        value(&lab.sql, "project.budget_default:p1")?,
        json!({"v":2,"layer":"project_default","maxTokens":120,"maxCostMicros":50,"warnRatio":0.7})
    );
    lab.db.set_project_budget_default("p2", b).await?;
    lab.db
        .set_project_budget_default("p1", BudgetLimits::new(1, 2))
        .await?;
    let reopened = Storage::attach(&lab.paths.db_path)?;
    assert_eq!(
        reopened.project_budget_default("p1").await?,
        Some(BudgetLimits::new(1, 2))
    );
    reopened.clear_project_budget_default("p1").await?;
    assert_eq!(lab.db.project_budget_default("p1").await?, None);
    assert_eq!(lab.db.project_budget_default("p2").await?, Some(b));
    assert!(lab.db.project_auto_resume("p1").await?);
    assert!(!lab.db.project_auto_resume("p2").await?);
    Ok(())
}

#[tokio::test]
async fn reads_of_missing_and_existing_keys_do_not_write_sqlite() -> Result {
    let lab = Lab::new()?;
    lab.db.set_project_auto_resume("p1", true).await?;
    lab.db
        .set_project_budget_default("p1", BudgetLimits::new(1, 2))
        .await?;
    // An independent connection observes commits from either Storage pool.
    let version = || {
        lab.sql
            .pragma_query_value(None, "data_version", |row| row.get::<_, i64>(0))
    };
    let before = version()?;
    for _ in 0..3 {
        for project in ["p1", "p2"] {
            assert_eq!(lab.db.project_auto_resume(project).await?, project == "p1");
            assert_eq!(
                lab.db.project_budget_default(project).await?.is_some(),
                project == "p1"
            );
        }
    }
    assert_eq!(version()?, before);
    lab.db.set_project_auto_resume("p1", false).await?;
    assert_ne!(version()?, before);
    Ok(())
}

#[tokio::test]
async fn invalid_settings_are_not_a_missing_override_or_a_global_fallback() -> Result {
    let lab = Lab::new()?;
    lab.sql.execute_batch(
        r#"INSERT INTO app_settings(key,value_json,updated_at) VALUES
            ('project.auto_resume:p1','{"v":9,"enabled":true}',0),
            ('project.budget_default:p1','{"v":2,"layer":"run","maxTokens":1,"maxCostMicros":0,"warnRatio":0.8}',0),
            ('project.budget_default:p2','{"v":1,"layer":"project_default","maxTokens":1,"maxCostMicros":0,"warnRatio":0.8}',0);"#,
    )?;
    assert!(lab.db.project_auto_resume("p1").await.is_err());
    assert!(lab.db.project_budget_default("p1").await.is_err());
    assert!(lab.db.project_budget_default("p2").await.is_err());
    let mut invalid = BudgetLimits::new(10, 20);
    invalid.warn_ratio = 1.01;
    assert!(lab
        .db
        .set_project_budget_default("p1", invalid)
        .await
        .is_err());
    assert!(lab.db.set_project_auto_resume("", true).await.is_err());
    assert!(!lab.db.project_auto_resume("p2").await?);
    Ok(())
}
