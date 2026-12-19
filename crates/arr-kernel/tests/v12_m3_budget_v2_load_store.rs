#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

use arr_kernel::storage::repo::settings::budget::{load, store, Dimension};
use support::{Lab, Result};

#[test]
fn v1_is_read_only_and_v2_is_authoritative_even_if_invalid() -> Result {
    let mut lab = Lab::new()?;
    let id = &lab.runs[0];
    let v1 = r#"{ "v":1, "maxTokens":10, "warnedAt":7, "source":"companion", "deviceId":"d" }"#;
    assert!(load(&lab.sql, id)?.is_none());
    lab.sql.execute(
        "UPDATE orchestration_runs SET budget_json=?2 WHERE id=?1",
        [id.as_str(), v1],
    )?;
    let v2_raw = |conn: &rusqlite::Connection| -> rusqlite::Result<Option<String>> {
        conn.query_row(
            "SELECT budget_v2_json FROM orchestration_runs WHERE id=?1",
            [id],
            |r| r.get(0),
        )
    };
    let original = load(&lab.sql, id)?.ok_or("upcast")?;
    assert_eq!(original.limits.max_tokens, 10);
    assert_eq!(original.limits.max_cost_micros, 0);
    assert_eq!(original.device_id.as_deref(), Some("d"));
    assert_eq!(v2_raw(&lab.sql)?, None);
    let tx = lab.sql.transaction()?;
    let mut changed = original.clone();
    changed.raise(Dimension::Tokens, 15, "desktop", 10, 1)?;
    store(&tx, id, &changed)?;
    assert!(store(&tx, id, &original).is_err());
    tx.commit()?;
    assert_eq!(load(&lab.sql, id)?, Some(changed));
    assert_eq!(
        lab.sql.query_row(
            "SELECT budget_json FROM orchestration_runs WHERE id=?1",
            [id],
            |r| r.get::<_, String>(0)
        )?,
        v1
    );
    lab.sql.execute("UPDATE orchestration_runs SET budget_v2_json='{\"v\":2,\"maxTokens\":0,\"maxCostMicros\":0}' WHERE id=?1", [id])?;
    assert!(
        load(&lab.sql, id).is_err(),
        "present v2 must never fall back"
    );
    Ok(())
}
