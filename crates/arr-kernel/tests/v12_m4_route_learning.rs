#![forbid(unsafe_code)]

#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[allow(dead_code)]
#[path = "fixtures/v12_m4/race_adversarial/mod.rs"]
mod fixture;
#[path = "fixtures/v12_m4/route_learning/mod.rs"]
#[deny(clippy::unwrap_used, clippy::expect_used)]
mod learning;
#[path = "support/policy.rs"]
mod policy_fixture;
#[allow(dead_code)]
#[path = "fixtures/v12_m4/race_schedule/mod.rs"]
mod race;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

use arr_kernel::ipc::dto::{RouteEntryView, StepKind};
use arr_kernel_api::{ErrorCode, TestOnly};
use arr_types::{DataDrivenMode, ModelFamilyKey, RouteAdjustment, WorkflowSlot};
use learning::*;
use rusqlite::params;
use serde_json::{json, Value};
use support::{Lab, Result};

#[tokio::test]
async fn half_life_beta_wilson_and_directory_fallback() -> Result {
    const MONTH: i64 = 30 * 86_400_000;
    let lab = Lab::new()?;
    let family = ModelFamilyKey {
        provider: "p".into(),
        model_family: "family".into(),
    };
    let paths = vec!["src\\sub\\more\\a".into(), "src/sub/more/b".into()];
    let estimate = |now| {
        lab.db
            .race_estimate_for_test(TestOnly::new(), "p1".into(), &paths, family.clone(), now)
    };
    assert_eq!(estimate(MONTH).await?, ("".into(), 0, 500, 0));
    for (path, outcome, at) in [
        ("src/sub/", "win", MONTH),
        ("src/sub/", "tie", 0),
        ("src/sub/", "gate_fail", 0),
        ("src/sibling/", "loss", MONTH),
        ("elsewhere/", "win", MONTH),
    ] {
        lab.sql.execute("INSERT INTO model_race_stats(id,project_id,path_prefix,provider,model_family,outcome,recorded_at,valid_tests)
            VALUES(?1,'p1',?2,'p','family',?3,?4,3)",params![arr_kernel::ids::new_id(),path,outcome,at])?;
    }
    // n = 1 + .5 + .5 + 1, s = 1 + .25, z = 1.96.
    assert_eq!(estimate(MONTH).await?, ("src/".into(), 3, 450, 91));
    assert_eq!(estimate(2 * MONTH).await?, ("".into(), 2, 531, 117));
    lab.sql.execute("INSERT INTO model_race_stats(id,project_id,path_prefix,provider,model_family,outcome,recorded_at,valid_tests)
        VALUES('extra','p1','src/sub/','p','family','loss',?1,3)",[MONTH])?;
    assert_eq!(estimate(MONTH).await?, ("src/sub/".into(), 3, 450, 91));
    Ok(())
}

#[tokio::test]
async fn three_modes_only_reorder_eligible_executors() -> Result {
    for dag in [false, true] {
        let off = capture(dag, false, false, false, false).await?;
        let suggested = capture(dag, true, false, false, false).await?;
        let auto = capture(dag, true, true, false, false).await?;
        assert!(!off.contains("data_driven"));
        let mut routes: Vec<RouteEntryView> = serde_json::from_str(&suggested)?;
        let mut found = false;
        for route in &mut routes {
            route.adjustments.retain(|a| {
                if let RouteAdjustment::DataDriven {
                    slot,
                    from,
                    to,
                    mode,
                    ..
                } = a
                {
                    assert_eq!(route.slot, Some(WorkflowSlot::Executor));
                    assert_eq!(*slot, WorkflowSlot::Executor);
                    assert_eq!(*mode, DataDrivenMode::Suggested);
                    assert_eq!(route.alias, "sol");
                    assert_eq!(from.alias_id, "sol");
                    assert_eq!(to.alias_id, "preferred");
                    found = true;
                    false
                } else {
                    true
                }
            });
        }
        assert!(found, "{suggested}");
        assert_eq!(serde_json::to_string(&routes)?, off);
        let applied: Vec<RouteEntryView> = serde_json::from_str(&auto)?;
        let selected = applied
            .iter()
            .find(|r| r.slot == Some(WorkflowSlot::Executor))
            .ok_or("executor")?;
        assert_eq!(selected.alias, "preferred");
        assert!(selected.adjustments.iter().any(|a| matches!(a,
            RouteAdjustment::DataDriven { mode:DataDrivenMode::Applied, to, .. } if Some(to)==selected.seat.as_ref().map(|s|s.reference()).as_ref())));
        assert!(!auto.contains("foreign"));
        assert!(applied
            .iter()
            .filter(|r| r.slot != Some(WorkflowSlot::Executor))
            .all(|r| r
                .adjustments
                .iter()
                .all(|a| !matches!(a, RouteAdjustment::DataDriven { .. }))));
    }
    Ok(())
}

#[tokio::test]
async fn static_bytes_and_ordered_dag_candidates_survive_learning() -> Result {
    let mut sets = Vec::new();
    for auto in [false, true] {
        let (lab, rig) = setup()?;
        lab.db
            .feature_setting_set(
                "routing.learning",
                json!({"v":1,"suggest":auto,"auto":auto}),
            )
            .await?;
        lab.sql.execute_batch(
            "CREATE TABLE initial_routes(id TEXT PRIMARY KEY, routes TEXT);
            CREATE TRIGGER save_initial AFTER INSERT ON orchestration_runs BEGIN
                INSERT INTO initial_routes VALUES(new.id,new.route_json);
            END;",
        )?;
        if !auto {
            // Any attempt to query observations in Off would now fail dispatch.
            lab.sql
                .execute_batch("ALTER TABLE model_race_stats RENAME TO unavailable_stats")?;
        }
        let run = start(&lab, &rig, true, Default::default()).await?;
        let actual = route(&lab, &run)?;
        let initial: String = lab.sql.query_row(
            "SELECT routes FROM initial_routes WHERE id=?1",
            [&run],
            |r| r.get(0),
        )?;
        let candidates = rig
            .engine
            .execution_candidates_for_test(TestOnly::new(), &run, &rig.config)
            .await?;
        let routes: Vec<RouteEntryView> = serde_json::from_str(&actual)?;
        let chosen = routes
            .first()
            .and_then(|r| r.seat.as_ref())
            .ok_or("missing execution seat")?;
        assert!(candidates.contains(chosen));
        assert!(candidates
            .iter()
            .all(|s| matches!(s.alias_id.as_str(), "sol" | "preferred")));
        if auto {
            assert_eq!(chosen.alias_id, "preferred");
            assert!(rig
                .engine
                .routing_suggestion_accept(accept(&run))
                .await
                .is_err());
        } else {
            assert_eq!(initial, actual);
            assert_eq!(candidates.first(), Some(chosen));
        }
        sets.push(candidates);
        rig.replay.release.notify_one();
        rig.engine.stop().await;
    }
    assert_eq!(sets[0], sets[1]);
    Ok(())
}

#[tokio::test]
async fn denied_or_pinned_slots_do_not_learn_a_different_seat() -> Result {
    for dag in [false, true] {
        for auto in [false, true] {
            let denied = capture(dag, true, auto, true, false).await?;
            assert!(
                !denied.contains("preferred") && !denied.contains("foreign"),
                "{denied}"
            );
            let pinned = capture(dag, true, auto, false, true).await?;
            assert!(
                !pinned.contains("data_driven") && !pinned.contains("preferred"),
                "{pinned}"
            );
        }
    }
    Ok(())
}

#[tokio::test]
async fn invalid_switches_and_no_ccp_routing_writer() -> Result {
    let lab = Lab::new()?;
    let err = lab
        .db
        .feature_setting_set(
            "routing.learning",
            json!({"v":1,"suggest":false,"auto":true}),
        )
        .await
        .err()
        .ok_or("illegal switches accepted")?;
    assert_eq!(err.code, ErrorCode::InvalidArgument);
    for method in arr_ccp::wire::METHODS {
        assert!(!method.name.contains("routing") && !method.name.contains("suggestion"));
    }
    Ok(())
}

#[tokio::test]
async fn three_observations_or_no_score_at_all() -> Result {
    let m = fixture::Match::launch(false, true).await?;
    m.lab.sql.execute_batch(
        "CREATE TRIGGER fail_stat BEFORE INSERT ON model_race_stats
        WHEN (SELECT count(*) FROM model_race_stats)=1 BEGIN SELECT RAISE(ABORT,'injected'); END;",
    )?;
    assert!(m.tick().await.is_err());
    assert_eq!(m.count("SELECT count(*) FROM model_race_stats")?, 0);
    assert_eq!(m.count("SELECT count(*) FROM race_entries WHERE valid_opponent_tests IS NOT NULL OR rank IS NOT NULL OR score_permille IS NOT NULL")?,0);
    assert_eq!(
        m.count("SELECT count(*) FROM run_events WHERE kind='race.scored'")?,
        0
    );
    m.lab.sql.execute_batch("DROP TRIGGER fail_stat")?;
    m.tick().await?;
    m.tick().await?;
    assert_eq!(m.count("SELECT count(*) FROM model_race_stats")?, 3);
    assert_eq!(m.count("SELECT count(*) FROM model_race_stats s JOIN race_entries e ON e.id=s.race_entry_id
        WHERE s.recorded_at=1000 AND s.race_run_id=e.run_id AND s.score_permille=e.score_permille
          AND s.valid_tests=e.valid_opponent_tests AND s.outcome=CASE WHEN e.rank=1 THEN 'win' ELSE 'loss' END")?,3);
    m.rig.engine.stop().await;
    Ok(())
}

async fn live_accept(dag: bool, deny: bool) -> Result {
    let (lab, rig) = setup()?;
    let run = start(&lab, &rig, dag, Default::default()).await?;
    let before = route(&lab, &run)?;
    assert!(before.contains("suggested"), "{before}");
    let first:String=lab.sql.query_row("SELECT span_id FROM orchestration_steps WHERE run_id=?1 AND span_id IS NOT NULL ORDER BY seq LIMIT 1",[&run],|r|r.get(0))?;
    let mut invalid = accept(&run);
    invalid.seat.alias_id = "foreign".into();
    assert!(rig.engine.routing_suggestion_accept(invalid).await.is_err());
    lab.sql.execute_batch(
        "CREATE TRIGGER reject_audit BEFORE INSERT ON approval_audit
        WHEN new.action='routing.suggestion_accepted' BEGIN SELECT RAISE(ABORT,'audit'); END;",
    )?;
    assert!(rig
        .engine
        .routing_suggestion_accept(accept(&run))
        .await
        .is_err());
    let pins = || -> Result<Value> {
        Ok(serde_json::from_str(&lab.sql.query_row::<String, _, _>(
            "SELECT pins_json FROM orchestration_runs WHERE id=?1",
            [&run],
            |r| r.get(0),
        )?)?)
    };
    assert!(pins()?["codex"].is_null());
    lab.sql.execute_batch("DROP TRIGGER reject_audit")?;
    let old = pins()?;
    for _ in 0..2 {
        let receipt = rig.engine.routing_suggestion_accept(accept(&run)).await?;
        for step in receipt.applies_to_steps {
            assert_eq!(lab.sql.query_row("SELECT state='pending' AND span_id IS NULL FROM orchestration_steps WHERE id=?1",[step],|r|r.get::<_,i64>(0))?,1);
        }
    }
    let mut current = pins()?;
    assert_eq!(current["codex"]["alias"], "preferred");
    assert_eq!(current["codex"]["node"], "local");
    current.as_object_mut().ok_or("pins")?.remove("codex");
    assert_eq!(old, current);
    assert_eq!(race::count(&lab,"SELECT count(*) FROM approval_audit WHERE action='routing.suggestion_accepted'
        AND channel='desktop' AND tier='t1' AND json_extract(detail_json,'$.to.aliasId')='preferred'")?,1);
    assert_eq!(route(&lab, &run)?, before);
    if deny {
        deny_preferred(&lab).await?;
    }
    rig.replay.release.notify_one();
    let view = rig
        .until(&run, |v| {
            v.steps.iter().any(|s| {
                s.kind == StepKind::Execution
                    && s.span_id.as_ref().is_some_and(|span| span != &first)
            })
        })
        .await?;
    let next = view
        .steps
        .iter()
        .find(|s| {
            s.kind == StepKind::Execution && s.span_id.as_ref().is_some_and(|span| span != &first)
        })
        .and_then(|s| s.span_id.as_ref())
        .ok_or("next execution")?;
    let alias = |span: &str| {
        lab.sql.query_row(
            "SELECT model_alias FROM execution_spans WHERE id=?1",
            [span],
            |r| r.get::<_, String>(0),
        )
    };
    assert_eq!(alias(&first)?, "sol");
    assert_eq!(alias(next)?, if deny { "sol" } else { "preferred" });
    if deny {
        assert!(race::count(&lab,"SELECT count(*) FROM approval_audit WHERE detail_json LIKE '%PLACEMENT_RULE_DENIED%'")?>0);
    }
    rig.engine.stop().await;
    Ok(())
}

#[tokio::test]
async fn running_plan_honors_pin_before_next_dispatch() -> Result {
    live_accept(false, false).await
}
#[tokio::test]
async fn running_dag_honors_pin_before_next_dispatch() -> Result {
    live_accept(true, false).await
}
#[tokio::test]
async fn placement_change_after_acceptance_is_audited() -> Result {
    live_accept(false, true).await?;
    live_accept(true, true).await
}
