#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

use arr_kernel::{
    pricing,
    storage::repo::settings::budget::{
        self, BudgetLimits, BudgetState,
        Dimension::{Cost, Tokens},
        Layer, Spend,
    },
};
use arr_kernel_api::ActorContext;
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use support::{Lab, Result};

const MODEL: &str = "gpt-6.2-sol";

fn state(tokens: u64, micros: u64) -> Result<BudgetState> {
    Ok(BudgetState::resolve(
        &ActorContext::desktop(),
        Some(BudgetLimits::new(tokens, micros)),
        None,
        None,
    )?
    .ok_or("missing run budget")?)
}

#[test]
fn pricing_is_versioned_exact_and_never_guesses_a_model() -> Result {
    assert_eq!(pricing::CURRENT_VERSION, "v1");
    let rate = pricing::lookup("v1", MODEL).ok_or("missing rate")?;
    assert_eq!(rate.input_nanos, 2_000);
    assert_eq!(rate.output_nanos, 10_000);
    assert_eq!(rate.cached_nanos, Some(100));
    // Ten input tokens include three cached tokens, not ten plus three.
    assert_eq!(pricing::cost_nanos("v1", MODEL, 10, 2, 3), Some(34_300));
    assert_eq!(pricing::cost_nanos("v1", MODEL, 1, 0, 1), Some(100));
    assert_eq!(pricing::cost_nanos("v1", MODEL, 0, 0, 0), Some(0));
    assert_eq!(pricing::cost_nanos("v1", MODEL, 0, 0, 1), None);
    for (version, model) in [("v2", MODEL), ("v1", "sol"), ("v1", "gpt-6.2-sol-extra")] {
        assert!(pricing::lookup(version, model).is_none());
        assert_eq!(pricing::cost_nanos(version, model, 1, 2, 0), None);
    }
    Ok(())
}

#[test]
fn resolution_selects_one_layer_including_explicit_zeroes() -> Result {
    let actor = ActorContext::desktop();
    let run = Some(BudgetLimits::new(0, 0));
    let project = Some(BudgetLimits::new(20, 0));
    let global = Some(BudgetLimits::new(30, 90));
    for (r, p, expected, layer) in [
        (run, project, run, Layer::Run),
        (None, project, project, Layer::ProjectDefault),
        (None, None, global, Layer::GlobalDefault),
    ] {
        let s = BudgetState::resolve(&actor, r, p, global)?.ok_or("missing default")?;
        assert_eq!(Some(s.limits), expected);
        assert_eq!(s.layer, layer);
        assert_eq!(s.pricing, pricing::CURRENT_VERSION);
        assert_eq!(s.schema_version, 2);
    }
    assert!(BudgetState::resolve(&actor, None, None, None)?.is_none());
    Ok(())
}

#[test]
fn upcast_is_read_only_and_first_v2_store_freezes_v1_across_reopen() -> Result {
    let mut lab = Lab::new()?;
    let run = &lab.runs[0];
    assert!(budget::load(&lab.sql, run)?.is_none());
    let v1 = r#"{ "v":1, "maxTokens":100, "maxCostMicros":999, "warnRatio":0.75,
        "source":"companion","deviceId":"demo","warnedAt":41,"exceededAt":42,
        "raised":[{"by":"demo","to":100,"at":40,"auditSeq":9}] }"#;
    lab.sql.execute(
        "UPDATE orchestration_runs SET budget_json=?2 WHERE id=?1",
        params![run, v1],
    )?;
    let tx = lab.sql.transaction()?;
    let before = tx.total_changes();
    let mut s = budget::load(&tx, run)?.ok_or("no upcast")?;
    assert_eq!(tx.total_changes(), before);
    let wire = serde_json::to_value(&s)?;
    assert_eq!(wire["v"], 2);
    assert_eq!(wire["maxTokens"], 100);
    assert_eq!(wire["maxCostMicros"], 0);
    assert_eq!(wire["warnRatio"], 0.75);
    assert_eq!(wire["source"], "companion");
    assert_eq!(wire["deviceId"], "demo");
    assert_eq!(wire["layer"], "run");
    assert_eq!(wire["warnedAt"], json!({"tokens":41,"cost":null}));
    assert_eq!(wire["exceededAt"], json!({"tokens":42,"cost":null}));
    assert_eq!(wire["raised"], serde_json::from_str::<Value>(v1)?["raised"]);
    assert_eq!(wire["unlimited"], Value::Null);
    s.raise(Tokens, 200, "desktop", 50, 10)?;
    budget::store(&tx, run, &s)?;
    tx.rollback()?;
    assert_eq!(
        budget::load(&lab.sql, run)?
            .ok_or("lost v1")?
            .limits
            .max_tokens,
        100
    );
    let tx = lab.sql.transaction()?;
    budget::store(&tx, run, &s)?;
    tx.commit()?;
    let reopened = Connection::open(&lab.paths.db_path)?;
    assert_eq!(budget::load(&reopened, run)?, Some(s));
    let (old, new): (String, String) = reopened.query_row(
        "SELECT budget_json,budget_v2_json FROM orchestration_runs WHERE id=?1",
        [run],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    assert_eq!(old.as_bytes(), v1.as_bytes());
    assert_eq!(
        serde_json::from_str::<Value>(&new)?["raised"][1]["auditSeq"],
        10
    );
    assert!(budget::load(&reopened, &lab.runs[1])?.is_none());
    Ok(())
}

#[test]
fn malformed_v2_never_downgrades_to_a_permissive_v1() -> Result {
    let lab = Lab::new()?;
    lab.sql.execute(
        "UPDATE orchestration_runs SET budget_json='{\"v\":1,\"maxTokens\":0}',
         budget_v2_json='{\"v\":2,\"maxTokens\":1.5,\"maxCostMicros\":1}' WHERE id=?1",
        [&lab.runs[0]],
    )?;
    assert!(budget::load(&lab.sql, &lab.runs[0]).is_err());
    Ok(())
}

#[test]
fn store_rejects_stale_counters_repricing_and_unaudited_limit_changes() -> Result {
    let mut lab = Lab::new()?;
    let run = &lab.runs[0];
    let tx = lab.sql.transaction()?;
    let stale = state(100, 100)?;
    let mut current = stale.clone();
    current.observe(
        Spend {
            tokens: 80,
            cost_nanos: 42_000,
            cost_unknown: false,
        },
        1,
    );
    budget::store(&tx, run, &current)?;
    let before = tx.total_changes();
    budget::store(&tx, run, &current)?;
    assert!(budget::store(&tx, run, &stale).is_err());
    let mut repriced = current.clone();
    repriced.pricing = "other".into();
    assert!(budget::store(&tx, run, &repriced).is_err());
    let mut uncapped = current.clone();
    uncapped.limits.max_cost_micros = 0;
    assert!(budget::store(&tx, run, &uncapped).is_err());
    let mut oversized = current.clone();
    oversized.raise(Cost, 200, &"x".repeat(4096), 2, 3)?;
    assert!(budget::store(&tx, run, &oversized).is_err());
    assert_eq!(tx.total_changes(), before);
    assert_eq!(budget::load(&tx, run)?, Some(current));
    Ok(())
}

#[test]
fn each_dimension_crosses_once_and_reloads_without_replaying_signals() -> Result {
    let mut lab = Lab::new()?;
    let run = &lab.runs[0];
    for (at, tokens, nanos, warned, exceeded, blocked) in [
        (1, 79, 79_999, vec![], vec![], vec![]),
        (2, 80, 79_999, vec![Tokens], vec![], vec![]),
        (3, 81, 80_000, vec![Cost], vec![], vec![]),
        (4, 90, 100_000, vec![], vec![Cost], vec![Cost]),
        (5, 100, 100_000, vec![], vec![Tokens], vec![Tokens, Cost]),
        (6, 90, 90_000, vec![], vec![], vec![Tokens, Cost]),
    ] {
        let tx = lab.sql.transaction()?;
        let mut s = budget::load(&tx, run)?.unwrap_or(state(100, 100)?);
        let crossed = s.observe(
            Spend {
                tokens,
                cost_nanos: nanos,
                cost_unknown: false,
            },
            at,
        );
        assert_eq!(crossed.warned, warned);
        assert_eq!(crossed.exceeded, exceeded);
        assert_eq!(s.exceeded_dims(), blocked);
        assert_eq!(s.admission(MODEL).allowed(), blocked.is_empty());
        budget::store(&tx, run, &s)?;
        tx.commit()?;
    }
    let s = budget::load(&lab.sql, run)?.ok_or("lost state")?;
    assert_eq!(s.used.tokens, 100);
    assert_eq!(s.used.cost_nanos, 100_000);
    assert_eq!(json!(s)["warnedAt"], json!({"tokens":2,"cost":3}));
    assert_eq!(json!(s)["exceededAt"], json!({"tokens":5,"cost":4}));
    Ok(())
}

#[test]
fn unknown_candidate_blocks_only_capped_cost_and_does_not_taint_a_switch() -> Result {
    let mut s = state(0, 50)?;
    let block = s.admission("missing");
    assert!(!block.allowed());
    assert_eq!(block.reason(), Some("cost_unknown"));
    assert_eq!(json!(block)["exceededDims"], json!(["cost"]));
    assert!(s.admission(MODEL).allowed());
    s.unlimited_this_run(&block.exceeded_dims, "desktop", 10, 7)?;
    assert!(s.admission("missing").allowed());
    assert!(s.admission("missing").cost_unknown);
    let uncapped = state(10, 0)?.admission("missing");
    assert!(uncapped.allowed() && uncapped.cost_unknown);
    Ok(())
}

#[test]
fn frozen_unlimited_marker_does_not_unlock_the_other_dimension() -> Result {
    let mut lab = Lab::new()?;
    let mut s = state(10, 5)?;
    s.observe(
        Spend {
            tokens: 10,
            ..Spend::default()
        },
        1,
    );
    let frozen = s.exceeded_dims();
    assert_eq!(frozen, [Tokens]);
    s.observe(
        Spend {
            tokens: 12,
            cost_nanos: 5_000,
            cost_unknown: false,
        },
        2,
    );
    s.unlimited_this_run(&frozen, "desktop", 3, 4)?;
    let tx = lab.sql.transaction()?;
    budget::store(&tx, &lab.runs[0], &s)?;
    tx.commit()?;
    let mut restored = budget::load(&lab.sql, &lab.runs[0])?.ok_or("lost marker")?;
    assert_eq!(restored.exceeded_dims(), [Cost]);
    assert_eq!(restored.admission("missing").reason(), Some("cost_unknown"));
    assert_eq!(
        json!(restored)["unlimited"],
        json!({"dims":["tokens"],"by":"desktop","at":3,"auditSeq":4})
    );
    restored.unlimited_this_run(&[Cost], "desktop", 4, 5)?;
    assert!(restored.admission(MODEL).allowed());
    assert_eq!(restored.limits, BudgetLimits::new(10, 5));
    assert!(budget::load(&lab.sql, &lab.runs[1])?.is_none());
    Ok(())
}

fn span(
    c: &Connection,
    id: &str,
    turn: &str,
    model: &str,
    input: i64,
    output: i64,
    cached: i64,
) -> Result {
    c.execute(
        "INSERT INTO execution_spans(id,session_id,turn_id,role,provider,executable,model_alias,
         cli_model,effort,exec_node,runner,aliases_revision,state,queued_at)
         VALUES(?1,?2,?2,'controller','demo','demo','alias',?3,'high','local','local','r','done',1)",
        params![id, turn, model],
    )?;
    c.execute(
        "INSERT INTO span_usage(span_id,tokens_in,tokens_out,tokens_cached,occurred_at,origin)
         VALUES(?1,?2,?3,?4,1,'parser')",
        params![id, input, output, cached],
    )?;
    Ok(())
}

#[test]
fn turn_uses_concrete_models_counts_each_span_once_and_retains_sub_micro_spend() -> Result {
    let lab = Lab::new()?;
    let run = &lab.runs[0];
    span(&lab.sql, "a", "p1", MODEL, 3, 2, 3)?;
    span(&lab.sql, "b", "p1", "gpt-6.2-astra", 2, 0, 2)?;
    span(&lab.sql, "c", "p2", "missing", 10, 50, 0)?;
    let mut s = state(100, 21)?;
    for at in 1..=2 {
        s.observe(s.turn_spend(&lab.sql, run)?, at);
        assert_eq!(s.used.tokens, 7);
        assert_eq!(s.used.cost_nanos, 21_100);
        assert!(!s.used.cost_unknown);
        assert_eq!(s.exceeded_dims(), [Cost]);
    }
    span(&lab.sql, "d", "p1", "unpriced", 5, 7, 0)?;
    let mut capped = state(100, 100)?;
    capped.observe(capped.turn_spend(&lab.sql, run)?, 3);
    assert_eq!(capped.used.tokens, 19);
    assert_eq!(capped.used.cost_nanos, 21_100);
    assert!(capped.used.cost_unknown);
    assert_eq!(capped.admission(MODEL).reason(), Some("cost_unknown"));
    assert_eq!(capped.exceeded_dims(), [Cost]);
    Ok(())
}
