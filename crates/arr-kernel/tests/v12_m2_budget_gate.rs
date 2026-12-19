#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
use engine::{Barrier, Rig};

use arr_kernel::{
    ipc::dto::{Effort, ParserCapabilities, Role, RunnerKind, SpanState},
    storage::{
        repo::{
            settings::budget::{BudgetLimits, BudgetState, Dimension},
            spans::{NewSpan, SpanCompletion, SpanUsage},
        },
        Storage,
    },
};
use arr_kernel_api::ActorContext;
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use support::{Lab, Result};

async fn queued(lab: &Lab) -> Result<String> {
    queue_turn(lab, "p1").await
}

async fn queue_turn(lab: &Lab, turn_id: &str) -> Result<String> {
    queue_model(lab, turn_id, "demo").await
}

async fn queue_model(lab: &Lab, turn_id: &str, model: &str) -> Result<String> {
    let record = lab
        .db
        .create_span(NewSpan {
            turn_id: turn_id.into(),
            parent_span_id: None,
            role: Role::Codex,
            slot: None,
            seat: None,
            provider: "demo".into(),
            executable: "demo".into(),
            model_alias: "demo".into(),
            cli_model: model.into(),
            effort: Effort::High,
            exec_node: "local".into(),
            runner: RunnerKind::Local,
            aliases_revision: "demo".into(),
            parser_caps: ParserCapabilities::default(),
        })
        .await?;
    Ok(record.view.id)
}

async fn finish(lab: &Lab, span: &str, n: u64) -> Result {
    finish_with_usage(
        lab,
        span,
        SpanUsage {
            input: None,
            output: Some(n),
            cached: Some(500),
            source_seq: 1,
            occurred_at: 1,
        },
    )
    .await
}

async fn finish_with_usage(lab: &Lab, span: &str, usage: SpanUsage) -> Result {
    lab.db
        .complete_span(
            span,
            SpanCompletion {
                state: SpanState::Done,
                exit_code: Some(0),
                error_code: None,
                external_approval_only: false,
                error_message: None,
                final_text: Some("demo".into()),
            },
            [0; 32],
            Some(usage),
        )
        .await?;
    Ok(())
}

fn setup(lab: &Lab, limit: i64) -> Result {
    lab.sql.execute(
        "UPDATE orchestration_runs SET state='execution',ended_at=NULL,
        budget_json=json_object('v',1,'maxTokens',?2,'warnRatio',0.8,'raised',json('[]'))
        WHERE id=?1",
        params![lab.runs[0], limit],
    )?;
    Ok(())
}

#[tokio::test]
async fn committed_usage_orders_both_admissions_and_preserves_withdrawal() -> Result {
    use arr_kernel_api::TestOnly;
    for window in 0..3 {
        let lab = Lab::new()?;
        setup(&lab, 10)?;
        let a = queued(&lab).await?;
        let b = queued(&lab).await?;
        lab.sql.execute(
            "UPDATE orchestration_steps SET state='running',span_id=?1 WHERE id=?2",
            params![b, lab.steps[0]],
        )?;
        if window != 0 {
            assert!(
                lab.db
                    .budget_admission_for_test(TestOnly::new(), &b, false)
                    .await?
            );
        }
        if window == 2 {
            assert!(
                lab.db
                    .budget_admission_for_test(TestOnly::new(), &b, true)
                    .await?
            );
        }
        finish(&lab, &a, 10).await?;
        if window == 2 {
            assert!(lab.sql.query_row(
                "SELECT s.state='running' AND e.state<>'interrupted' AND NOT EXISTS(
                    SELECT 1 FROM json_each(r.pins_json,'$.awaiting_budget') WHERE key=s.id)
                 AND (SELECT count(*) FROM decisions WHERE run_id=r.id AND kind='budget_exceeded')=1
                 FROM orchestration_steps s JOIN orchestration_runs r ON r.id=s.run_id
                 JOIN execution_spans e ON s.span_id=e.id WHERE e.id=?1",
                [&b],
                |r| r.get::<_, bool>(0)
            )?);
            assert!(lab
                .db
                .get_span(&b)
                .await?
                .ok_or("missing admitted span")?
                .dispatched_at
                .is_some());
            continue;
        }
        assert!(
            !lab.db
                .budget_admission_for_test(TestOnly::new(), &b, window == 1)
                .await?
        );
        let record = lab.db.get_span(&b).await?.ok_or("missing span")?;
        assert_eq!(record.view.state, SpanState::Interrupted);
        assert!(record.dispatched_at.is_none() && record.view.usage.is_none());
        let before = budget_card(&lab.sql)?;
        drop(Storage::init(&lab.paths)?);
        assert_eq!(before, budget_card(&lab.sql)?);
        assert!(!lab.sql.query_row(
            "SELECT EXISTS(SELECT 1 FROM decisions WHERE kind='app_restarted')",
            [],
            |r| r.get::<_, bool>(0)
        )?);
        assert!(lab.sql.query_row(
            "SELECT s.state='pending' AND r.state='awaiting_decision'
            AND json_extract(m.value,'$.span_id')=?1 AND json_extract(m.value,'$.step_id')=s.id
            AND json_extract(m.value,'$.awaiting_budget')=1 FROM orchestration_runs r
            JOIN orchestration_steps s ON s.run_id=r.id,json_each(r.pins_json,'$.awaiting_budget') m
            WHERE s.id=?2",
            params![b, lab.steps[0]],
            |r| r.get::<_, bool>(0)
        )?);
        assert_eq!(
            lab.sql.query_row(
                "SELECT count(*) FROM decisions WHERE state='pending'
            AND kind='budget_exceeded'",
                [],
                |r| r.get::<_, u32>(0)
            )?,
            1
        );
    }
    Ok(())
}

fn events(c: &Connection) -> Result<(u32, u32)> {
    Ok(c.query_row(
        "SELECT count(*) FILTER(WHERE kind='budget.warn'),
        count(*) FILTER(WHERE kind='budget.exceeded') FROM companion_outbox",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?)
}

fn setup_cost_budget(lab: &Lab, authority: &str, tokens: u64, unlimited_tokens: bool) -> Result {
    let mut budget = BudgetState::resolve(
        &ActorContext::desktop(),
        Some(BudgetLimits::new(tokens, 100)),
        None,
        None,
    )?
    .ok_or("missing budget")?;
    if unlimited_tokens {
        budget.unlimited_this_run(&[Dimension::Tokens], "desktop", 1, 1)?;
    }
    lab.sql.execute(
        "UPDATE orchestration_runs SET state='execution', ended_at=NULL,
         event_authority=?2, events_schema=(?2='shadow'), budget_v2_json=?3 WHERE id=?1",
        params![lab.runs[0], authority, serde_json::to_string(&budget)?],
    )?;
    Ok(())
}

fn budget_notice(lab: &Lab, kind: &str) -> Result<Value> {
    let raw: String = lab.sql.query_row(
        "SELECT summary_json FROM companion_outbox WHERE run_id=?1 AND kind=?2 ORDER BY seq DESC LIMIT 1",
        params![lab.runs[0], kind],
        |row| row.get(0),
    )?;
    assert!(raw.len() <= 2048);
    for private in [
        "gpt-6.2-sol",
        "fixture-secret-model",
        "pricingVersion",
        "context",
        "root_path",
    ] {
        assert!(!raw.contains(private), "leaked {private}: {raw}");
    }
    let notice: Value = serde_json::from_str(&raw)?;
    assert_eq!(notice["runId"], lab.runs[0]);
    assert_eq!(notice["type"], kind);
    assert_eq!(notice["opens"], "budget");
    assert_eq!(notice["dims"], json!(["cost"]));
    assert_eq!(notice["maxCostMicroUsd"], 100);
    if kind == "budget.exceeded" {
        assert_eq!(notice["exceededDims"], json!(["cost"]));
        let (id, rev) = budget_card(&lab.sql)?;
        assert_eq!(notice["decisionId"], id);
        assert_eq!(notice["rev"], rev);
        assert_eq!(notice["state"], "pending");
        assert!(notice["options"].as_array().is_some_and(|v| !v.is_empty()));
    } else {
        assert!(notice.get("decisionId").is_none());
        assert!(notice.get("exceededDims").is_none());
    }
    Ok(notice)
}

#[tokio::test]
async fn cost_crossings_project_micro_usd_with_and_without_event_writer() -> Result {
    for authority in ["none", "shadow"] {
        let lab = Lab::new()?;
        let max_tokens = if authority == "shadow" { 1000 } else { 0 };
        setup_cost_budget(&lab, authority, max_tokens, false)?;
        for (output, kind, tokens, cost) in
            [(8, "budget.warn", 17, 80), (2, "budget.exceeded", 28, 101)]
        {
            let span = queue_model(&lab, "p1", "gpt-6.2-sol").await?;
            finish_with_usage(
                &lab,
                &span,
                SpanUsage {
                    input: Some(9),
                    output: Some(output),
                    cached: Some(9), // Fractional micro-USD is floored, not rounded.
                    source_seq: 1,
                    occurred_at: 1,
                },
            )
            .await?;
            let notice = budget_notice(&lab, kind)?;
            assert_eq!(notice["consumed"], tokens);
            assert_eq!(notice["consumedTokens"], tokens);
            assert_eq!(notice["maxTokens"], max_tokens);
            assert_eq!(notice["consumedCostMicroUsd"], cost);
            assert_eq!(notice["costUnknown"], false);
        }
        assert_eq!(events(&lab.sql)?, (1, 1));
    }
    Ok(())
}

#[tokio::test]
async fn unknown_candidate_cost_projects_the_blocked_dimension_without_charging_it() -> Result {
    for authority in ["none", "shadow"] {
        let lab = Lab::new()?;
        setup_cost_budget(&lab, authority, 1000, true)?;
        let span = queue_model(&lab, "p1", "/private/fixture-secret-model").await?;
        lab.sql.execute(
            "UPDATE orchestration_steps SET state='running',span_id=?1 WHERE id=?2",
            params![span, lab.steps[0]],
        )?;
        assert!(
            !lab.db
                .budget_admission_for_test(arr_kernel_api::TestOnly::new(), &span, true)
                .await?
        );
        assert_eq!(events(&lab.sql)?, (0, 1));
        let notice = budget_notice(&lab, "budget.exceeded")?;
        assert_eq!(notice.get("maxTokens"), Some(&Value::Null));
        assert_eq!(notice["consumedTokens"], 0);
        assert_eq!(notice["consumedCostMicroUsd"], 0);
        assert_eq!(notice["costUnknown"], true);
        if authority == "shadow" {
            let events = lab.db.events_since(&lab.runs[0], 0, 100).await?;
            let event = events
                .iter()
                .find(|event| event.kind == "budget.exceeded")
                .ok_or("missing budget event")?;
            let replay =
                arr_kernel::orchestrator::events::project(event).ok_or("missing replay")?;
            let replay: Value = serde_json::from_str(&replay.summary_json)?;
            for field in ["runId", "decisionId", "maxTokens", "options"] {
                assert_eq!(replay[field], notice[field], "replay lost {field}");
            }
        }
    }
    Ok(())
}

#[tokio::test]
async fn turn_usage_survives_rebinding_and_restart() -> Result {
    let lab = Lab::new()?;
    setup(&lab, 100)?;
    for (n, expected) in [
        (79, (0, 0)),
        (1, (1, 0)),
        (10, (1, 0)),
        (10, (1, 1)),
        (7, (1, 1)),
    ] {
        let span = queued(&lab).await?;
        lab.sql.execute(
            "UPDATE orchestration_steps SET span_id=?1 WHERE id=?2",
            params![span, lab.steps[0]],
        )?;
        finish(&lab, &span, n).await?;
        assert_eq!(events(&lab.sql)?, expected);
    }
    let card = |c: &Connection| {
        c.query_row(
            "SELECT id,rev FROM decisions WHERE kind='budget_exceeded'
        AND state='pending' AND step_id IS NULL AND task_card_id IS NULL",
            [],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
        )
    };
    let original = card(&lab.sql)?;
    let reopened = Storage::init(&lab.paths)?;
    let c = Connection::open(&lab.paths.db_path)?;
    assert_eq!(card(&c)?, original);
    assert_eq!(
        c.query_row(
            "SELECT count(*) FROM decisions WHERE kind='app_restarted'",
            [],
            |r| r.get::<_, u32>(0)
        )?,
        0
    );
    assert_eq!(events(&c)?, (1, 1));
    assert_eq!(
        reopened.get_run_view(&lab.runs[0]).await?.decisions.len(),
        1
    );
    Ok(())
}

#[tokio::test]
async fn budget_waits_behind_existing_card_and_zero_is_unlimited() -> Result {
    for limit in [0, 1] {
        let lab = Lab::new()?;
        setup(&lab, limit)?;
        lab.sql.execute(
            "INSERT INTO decisions(id,run_id,kind,state,title,context_json,options_json,created_at)
            VALUES('demo-pending',?1,'app_restarted','pending','demo',json_quote('demo'),'[]',0)",
            [&lab.runs[0]],
        )?;
        finish(&lab, &queued(&lab).await?, 10).await?;
        let next = queued(&lab).await?;
        lab.sql.execute(
            "UPDATE orchestration_steps SET state='running',span_id=?1 WHERE id=?2",
            params![next, lab.steps[0]],
        )?;
        assert_eq!(
            lab.db
                .budget_admission_for_test(arr_kernel_api::TestOnly::new(), &next, false)
                .await?,
            limit == 0
        );
        assert_eq!(
            lab.sql.query_row(
                "SELECT count(*) FROM decisions WHERE kind='budget_exceeded'
            AND state='superseded' AND queued=1",
                [],
                |r| r.get::<_, i64>(0)
            )?,
            limit
        );
    }
    Ok(())
}

#[tokio::test]
async fn amount_confirmation_atomicity_and_replay() -> Result {
    use arr_kernel::{error::ErrorCode, ipc::dto::OrchDecideReq};
    use arr_kernel_api::TestOnly;
    use serde_json::json;
    let lab = Lab::new()?;
    setup(&lab, 10)?;
    finish(&lab, &queued(&lab).await?, 11).await?;
    let decision = lab.sql.query_row(
        "SELECT id FROM decisions WHERE kind='budget_exceeded'",
        [],
        |r| r.get::<_, String>(0),
    )?;
    let mut req: OrchDecideReq =
        serde_json::from_value(json!({"runId":lab.runs[0],"decisionId":decision,
        "rev":0,"choice":"raise_budget","requestId":"demo-raise","options":{"newMaxTokens":20}}))?;
    let ask = lab
        .db
        .submit_budget_for_test(TestOnly::new(), req.clone(), 20)
        .await
        .expect_err("confirmation");
    assert_eq!(ask.code, ErrorCode::ConfirmationRequired);
    assert_eq!(ask.detail.as_ref().ok_or("tier")?["tier"], "t2");
    req.confirm = Some(serde_json::from_value(ask.detail.ok_or("gate")?)?);
    let mut wrong = req.clone();
    wrong.request_id = "different-request".into();
    wrong.options.as_mut().ok_or("options")?.new_max_tokens = Some(21);
    assert_eq!(
        lab.db
            .submit_budget_for_test(TestOnly::new(), wrong, 21)
            .await
            .expect_err("unconfirmed amount")
            .code,
        ErrorCode::ConfirmDigestMismatch
    );
    assert_eq!(
        lab.db
            .submit_budget_for_test(TestOnly::new(), req.clone(), 21)
            .await
            .expect_err("receipt disagrees")
            .code,
        ErrorCode::DecisionStale
    );
    lab.sql.execute_batch(
        "CREATE TRIGGER demo_abort BEFORE UPDATE OF choice ON decisions
        BEGIN SELECT RAISE(ABORT,'demo'); END;",
    )?;
    assert_eq!(
        lab.db
            .submit_budget_for_test(TestOnly::new(), req.clone(), 20)
            .await
            .expect_err("injected abort")
            .code,
        ErrorCode::DbError
    );
    lab.sql.execute_batch("DROP TRIGGER demo_abort;")?;
    assert!(lab.sql.query_row(
        "SELECT json_extract(budget_json,'$.maxTokens')=10 AND
        json_array_length(budget_json,'$.raised')=0 AND d.state='pending'
        AND NOT EXISTS(SELECT 1 FROM approval_audit WHERE request_id='demo-raise' AND outcome='succeeded')
        FROM orchestration_runs r JOIN decisions d ON r.id=d.run_id WHERE d.id=?1",
        [&decision],
        |r| r.get::<_, bool>(0)
    )?);
    assert!(
        lab.db
            .submit_budget_for_test(TestOnly::new(), req.clone(), 20)
            .await?
    );
    assert!(
        !lab.db
            .submit_budget_for_test(TestOnly::new(), req.clone(), 20)
            .await?
    );
    req.options.as_mut().ok_or("options")?.new_max_tokens = Some(21);
    assert_eq!(
        lab.db
            .submit_budget_for_test(TestOnly::new(), req, 21)
            .await
            .expect_err("changed amount")
            .code,
        ErrorCode::IdempotencyConflict
    );
    assert!(lab.sql.query_row("SELECT json_extract(COALESCE(r.budget_v2_json, r.budget_json),'$.maxTokens')=20
        AND json_extract(COALESCE(r.budget_v2_json, r.budget_json),
            CASE WHEN r.budget_v2_json IS NULL THEN '$.exceededAt' ELSE '$.exceededAt.tokens' END) IS NULL
        AND json_array_length(COALESCE(r.budget_v2_json, r.budget_json),'$.raised')=1
        AND d.state='resolved' AND a.outcome='succeeded' AND a.request_id=d.request_id
        FROM orchestration_runs r JOIN decisions d ON r.id=d.run_id
        JOIN approval_audit a ON a.seq=json_extract(COALESCE(r.budget_v2_json, r.budget_json),'$.raised[0].auditSeq')
        WHERE d.id=?1",
        [&decision], |r| r.get::<_, bool>(0))?);
    Ok(())
}

#[tokio::test]
async fn restart_hint_does_not_supersede_budget() -> Result {
    let lab = Lab::new()?;
    setup(&lab, 1)?;
    let _in_flight = queued(&lab).await?;
    finish(&lab, &queued(&lab).await?, 1).await?;
    let before = budget_card(&lab.sql)?;
    for _ in 0..2 {
        drop(Storage::init(&lab.paths)?);
        assert_eq!(before, budget_card(&lab.sql)?);
        assert!(lab.sql.query_row(
            "SELECT
            (SELECT count(*) FROM decisions WHERE kind='budget_exceeded' AND state='pending')=1
            AND (SELECT count(*) FROM decisions WHERE state='pending')=1
            AND (SELECT count(*) FROM decisions WHERE kind='app_restarted' AND queued=1 AND state='superseded')=1",
            [],
            |r| r.get::<_, bool>(0)
        )?);
    }
    Ok(())
}

use arr_kernel::{
    error::ErrorCode,
    ipc::dto::{
        DecisionKind, DecisionState, OrchCancelReq, OrchestrationState as State, StepState,
    },
};
use arr_kernel_api::TestOnly;
use std::time::Duration;

fn budget_card(c: &Connection) -> Result<(String, i64)> {
    Ok(c.query_row(
        "SELECT id,rev FROM decisions WHERE kind='budget_exceeded' AND state='pending'",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?)
}

#[tokio::test]
async fn recovery_keeps_workflow_budget_ahead_of_interrupted_spans() -> Result {
    for active in [false, true] {
        let lab = Lab::new()?;
        setup(&lab, 1)?;
        lab.sql.execute(
            "UPDATE orchestration_runs SET pins_json=json_set(pins_json,'$.workflow',json('{}'))
            WHERE id=?1",
            [&lab.runs[0]],
        )?;
        if active {
            queued(&lab).await?;
        }
        finish(&lab, &queued(&lab).await?, 1).await?;
        let before = budget_card(&lab.sql)?;
        drop(Storage::init(&lab.paths)?);
        assert_eq!(before, budget_card(&lab.sql)?);
        assert!(lab.sql.query_row(
            "SELECT count(*)=1 AND min(kind)='budget_exceeded' FROM decisions",
            [],
            |r| r.get::<_, bool>(0)
        )?);
    }
    Ok(())
}

#[tokio::test]
async fn raise_must_cover_consumption_and_cannot_append_a_seventeenth_receipt() -> Result {
    for (amount, full) in [(10, false), (11, false), (12, true)] {
        let lab = Lab::new()?;
        setup(&lab, 10)?;
        finish(&lab, &queued(&lab).await?, 11).await?;
        let (id, rev) = budget_card(&lab.sql)?;
        if full {
            let entries: Vec<_> = (0..16)
                .map(|i| json!({"by":"desktop","to":i,"at":1,"auditSeq":1}))
                .collect();
            lab.sql.execute("UPDATE orchestration_runs SET
                budget_v2_json=CASE WHEN budget_v2_json IS NOT NULL THEN json_set(budget_v2_json,'$.raised',json(?1)) ELSE NULL END,
                budget_json=CASE WHEN budget_v2_json IS NULL THEN json_set(budget_json,'$.raised',json(?1)) ELSE budget_json END
                WHERE id=?2", params![json!(entries).to_string(),lab.runs[0]])?;
        }
        let gate = arr_kernel::approval::confirm::issue(
            arr_kernel_api::ConfirmReason::BudgetOverride,
            arr_kernel_api::Tier::T2,
            &json!({"runId":lab.runs[0],"decisionId":id,"rev":rev.to_string(),
                "choice":"raise_budget","newMaxTokens":amount,"note":null}),
        )?;
        let req = serde_json::from_value(json!({"runId":lab.runs[0],"decisionId":id,"rev":rev,
            "choice":"raise_budget","requestId":"budget-boundary","options":{"newMaxTokens":amount},"confirm":gate}))?;
        let err = lab
            .db
            .submit_budget_for_test(TestOnly::new(), req, amount)
            .await
            .expect_err("invalid raise");
        assert_eq!(err.code, ErrorCode::InvalidArgument);
        assert_eq!(err.detail.ok_or("detail")?["field"], "newMaxTokens");
        assert_eq!((id, rev), budget_card(&lab.sql)?);
        assert!(lab.sql.query_row("SELECT json_extract(COALESCE(budget_v2_json, budget_json),'$.maxTokens')=10
            AND json_array_length(COALESCE(budget_v2_json, budget_json),'$.raised')=?2
            AND NOT EXISTS(SELECT 1 FROM approval_audit WHERE outcome='succeeded' AND request_id='budget-boundary')
            FROM orchestration_runs WHERE id=?1",params![lab.runs[0],if full {16} else {0}], |r|r.get::<_,bool>(0))?);
    }
    Ok(())
}

#[tokio::test]
async fn both_engines_resolve_after_the_last_span_crosses_the_limit() -> Result {
    for dag in [false, true] {
        for choice in ["accept_current", "stop", "raise_budget", "cancel"] {
            let lab = Lab::new()?;
            let rig = Rig::new(&lab, Barrier::Summary)?;
            let run = rig.start(&lab, dag, false, false).await?;
            let pending = rig.summary(&run).await?;
            assert_eq!(
                pending
                    .decisions
                    .iter()
                    .filter(|d| d.kind == DecisionKind::BudgetExceeded
                        && d.state == DecisionState::Pending)
                    .count(),
                1
            );
            let calls = rig.replay.calls.lock().map_err(|_| "calls")?.len();
            if choice == "cancel" {
                rig.engine
                    .cancel(OrchCancelReq {
                        run_id: run.clone(),
                        reason: None,
                    })
                    .await?;
            } else {
                let req = engine::decision(&pending, choice)?;
                rig.decide(req.clone()).await?;
                rig.decide(req).await?;
            }
            let terminal = rig.until(&run, |v| v.ended_at.is_some()).await?;
            if matches!(choice, "stop" | "cancel") {
                assert_eq!(terminal.state, State::Cancelled);
            } else {
                assert_eq!(terminal.state, State::Completed);
                assert_eq!(terminal.error_code, None);
                assert_eq!(terminal.error_message, None);
            }
            assert!(terminal
                .decisions
                .iter()
                .all(|d| d.state != DecisionState::Pending));
            assert_eq!(calls, rig.replay.calls.lock().map_err(|_| "calls")?.len());
            let raised = choice == "raise_budget";
            assert!(lab.sql.query_row(
                "SELECT json_extract(COALESCE(budget_v2_json, budget_json),'$.maxTokens')=?2
                AND json_array_length(COALESCE(budget_v2_json, budget_json),'$.raised')=?3
                FROM orchestration_runs WHERE id=?1",
                params![run, if raised { 20 } else { 10 }, raised],
                |r| r.get::<_, bool>(0)
            )?);
            assert!(rig.locks.status("p1".into()).active_run_id.is_none());
            rig.engine.stop().await;
        }
    }
    Ok(())
}

// Check the worker notification as well as storage. This catches the case where
// the transaction withdrew B but the consumer turned it into a step failure.
async fn withdrawal(lab: &Lab, rig: &Rig, run: &str) -> Result<(String, String)> {
    let view = rig
        .until(run, |v| {
            v.state == State::AwaitingDecision
                && v.steps.iter().any(|s| {
                    s.state == StepState::Pending
                        && rig.spans.lock().is_ok_and(|spans| {
                            spans.iter().any(|(id, state)| {
                                Some(id) == s.span_id.as_ref() && *state == SpanState::Interrupted
                            })
                        })
                })
                && !v.steps.iter().any(|s| s.state == StepState::Running)
        })
        .await?;
    let pending = view
        .steps
        .iter()
        .find(|s| s.state == StepState::Pending)
        .ok_or("pending")?;
    let span = pending.span_id.as_ref().ok_or("withdrawn span")?;
    assert_eq!(
        view.decisions
            .iter()
            .filter(|d| d.kind == DecisionKind::BudgetExceeded)
            .count(),
        1
    );
    assert!(!view
        .decisions
        .iter()
        .any(|d| d.kind == DecisionKind::StepFailure));
    let record = lab.db.get_span(span).await?.ok_or("record")?;
    assert_eq!(record.view.state, SpanState::Interrupted);
    assert!(
        record.dispatched_at.is_none()
            && record.view.usage.is_none()
            && record.view.error_code.is_none()
    );
    assert!(!lab.paths.span_temp_dir(span)?.exists());
    assert!(!lab.paths.span_sandbox_dir(span)?.exists());
    assert!(!rig
        .replay
        .calls
        .lock()
        .map_err(|_| "calls")?
        .iter()
        .any(|(step, _)| step == &pending.id));
    assert!(lab.sql.query_row(
        "SELECT EXISTS(SELECT 1 FROM orchestration_runs r,
        json_each(r.pins_json,'$.awaiting_budget') m WHERE r.id=?1 AND m.key=?2
        AND json_extract(m.value,'$.span_id')=?3)",
        params![run, pending.id, span],
        |r| r.get::<_, bool>(0)
    )?);
    Ok((pending.id.clone(), span.clone()))
}

#[tokio::test]
async fn synthesis_withdraws_before_its_launch_permit_is_delivered() -> Result {
    let lab = Lab::new()?;
    let rig = Rig::new(&lab, Barrier::Proposals)?;
    let run = rig.start(&lab, false, false, false).await?;
    let (step, span) = withdrawal(&lab, &rig, &run).await?;
    let view = rig.until(&run, |_| true).await?;
    assert!(view
        .steps
        .iter()
        .any(|s| s.id == step && s.kind == arr_kernel::ipc::dto::StepKind::Synthesis));
    assert!(!rig
        .spans
        .lock()
        .map_err(|_| "events")?
        .iter()
        .any(|(id, state)| *id == span && *state == SpanState::Queued));
    rig.decide(engine::decision(&view, "raise_budget")?).await?;
    rig.until(&run, |v| v.state == State::Completed).await?;
    assert_eq!(
        rig.replay
            .calls
            .lock()
            .map_err(|_| "calls")?
            .iter()
            .filter(|(id, _)| id == &step)
            .count(),
        1
    );
    rig.engine.stop().await;
    Ok(())
}

#[tokio::test]
async fn slot_waiter_rebinds_once_even_if_restart_separates_raise_from_redispatch() -> Result {
    for (dag, restart, committed) in [
        (false, false, false),
        (true, false, false),
        (false, true, false),
        (true, true, false),
        (true, true, true),
    ] {
        let mut lab = Lab::new()?;
        let mut rig = Rig::new(&lab, Barrier::Slot)?;
        let run = rig.start(&lab, dag, true, false).await?;
        tokio::time::timeout(Duration::from_secs(30), rig.replay.started.notified()).await?;
        rig.until(&run, |_| {
            rig.spans.lock().is_ok_and(|spans| {
                spans
                    .iter()
                    .filter(|(_, state)| *state == SpanState::Queued)
                    .map(|(id, _)| id)
                    .collect::<std::collections::HashSet<_>>()
                    .len()
                    >= 2
            })
        })
        .await?;
        assert_eq!(rig.replay.calls.lock().map_err(|_| "calls")?.len(), 1);
        rig.replay.release.notify_one();
        let (step, span) = withdrawal(&lab, &rig, &run).await?;
        let pending = rig.until(&run, |_| true).await?;
        let raise = engine::decision(&pending, "raise_budget")?;
        let card = budget_card(&lab.sql)?;
        if restart {
            rig.engine.stop().await;
            if !dag {
                rewind_notification(&lab, &run, false)?;
            }
            if committed {
                // Simulate loss of the process immediately after the receipt transaction.
                assert!(
                    lab.db
                        .submit_budget_for_test(TestOnly::new(), raise.clone(), 20)
                        .await?
                );
            }
            lab.db = Storage::init(&lab.paths)?;
            rig = Rig::new(&lab, Barrier::None)?;
        }
        if committed {
            let after = rig
                .until(&run, |v| {
                    v.decisions.iter().any(|d| {
                        d.kind == DecisionKind::AppRestarted && d.state == DecisionState::Pending
                    })
                })
                .await?;
            rig.decide(engine::decision(&after, "resume")?).await?;
        } else {
            assert_eq!(card, budget_card(&lab.sql)?);
            assert!(!lab.sql.query_row(
                "SELECT EXISTS(SELECT 1 FROM decisions WHERE kind='app_restarted')",
                [],
                |r| r.get::<_, bool>(0)
            )?);
            rig.decide(raise.clone()).await?;
            rig.decide(raise).await?;
        }
        let completed = rig.until(&run, |v| v.state == State::Completed).await?;
        assert!(completed.steps.iter().any(|s| s.id == step
            && s.state == StepState::Done
            && s.span_id.as_ref() != Some(&span)
            && s.attempt == 1));
        assert_eq!(
            rig.replay
                .calls
                .lock()
                .map_err(|_| "calls")?
                .iter()
                .filter(|(id, _)| id == &step)
                .count(),
            1
        );
        assert!(lab.sql.query_row(
            "SELECT NOT EXISTS(SELECT 1 FROM orchestration_runs r,
            json_each(r.pins_json,'$.awaiting_budget') m WHERE r.id=?1 AND m.key=?2)",
            params![run, step],
            |r| r.get::<_, bool>(0)
        )?);
        rig.engine.stop().await;
    }
    Ok(())
}

#[tokio::test]
async fn legacy_accept_current_after_restart_keeps_completed_proposal() -> Result {
    let mut lab = Lab::new()?;
    let rig = Rig::new(&lab, Barrier::Slot)?;
    let run = rig.start(&lab, false, true, false).await?;
    tokio::time::timeout(Duration::from_secs(30), rig.replay.started.notified()).await?;
    rig.until(&run, |v| {
        v.steps
            .iter()
            .filter(|s| s.state == StepState::Running)
            .count()
            == 2
    })
    .await?;
    rig.replay.release.notify_one();
    let (sibling, span) = withdrawal(&lab, &rig, &run).await?;
    let original = budget_card(&lab.sql)?;
    rig.engine.stop().await;

    // Model the other proposal having won admission before the first one spent
    // the budget. Keep the completed proposal and its journal entry intact.
    rewind_notification(&lab, &run, false)?;
    lab.sql.execute(
        "UPDATE orchestration_runs SET pins_json=json_remove(pins_json,'$.awaiting_budget')
         WHERE id=?1",
        [&run],
    )?;
    lab.sql.execute(
        "UPDATE execution_spans SET state='running',dispatched_at=queued_at,started_at=queued_at,
         ended_at=NULL WHERE id=?1",
        [&span],
    )?;
    lab.sql.execute(
        "UPDATE orchestration_steps SET state='running',ended_at=NULL WHERE id=?1",
        [&sibling],
    )?;
    lab.db = Storage::init(&lab.paths)?;
    assert_eq!(original, budget_card(&lab.sql)?);
    let interrupted = lab.db.get_span(&span).await?.ok_or("sibling")?;
    assert_eq!(interrupted.view.state, SpanState::Interrupted);
    assert_eq!(
        interrupted.view.error_code.as_deref(),
        Some("APP_RESTARTED")
    );
    let restored = Rig::new(&lab, Barrier::None)?;
    let pending = restored.until(&run, |_| true).await?;
    assert_eq!(pending.queued_decision_count, 1);
    restored
        .decide(engine::decision(&pending, "accept_current")?)
        .await?;
    let done = restored.until(&run, |v| v.ended_at.is_some()).await?;
    assert_eq!(done.state, State::Completed);
    assert_eq!(done.error_code, None);
    assert_eq!(done.queued_decision_count, 0);
    assert!(done
        .decisions
        .iter()
        .all(|d| d.state != DecisionState::Pending));
    assert!(done
        .decisions
        .iter()
        .any(|d| d.id == original.0 && d.state == DecisionState::Resolved));
    assert!(done
        .decisions
        .iter()
        .any(|d| d.kind == DecisionKind::AppRestarted && d.state == DecisionState::Superseded));
    assert!(done
        .steps
        .iter()
        .any(|s| s.state == StepState::Done && s.output_summary.as_deref() == Some("plan")));
    assert!(done.steps.iter().any(|s| s.id == sibling
        && s.state == StepState::Cancelled
        && s.span_id.as_ref() == Some(&span)
        && s.ended_at.is_some()));
    assert!(restored
        .replay
        .calls
        .lock()
        .map_err(|_| "calls")?
        .is_empty());
    restored.engine.stop().await;
    Ok(())
}

#[tokio::test]
async fn interrupted_sibling_does_not_get_the_withdrawn_steps_authorization() -> Result {
    for dag in [false, true] {
        let mut lab = Lab::new()?;
        let rig = Rig::new(&lab, Barrier::Slot)?;
        let run = rig.start(&lab, dag, true, false).await?;
        tokio::time::timeout(Duration::from_secs(30), rig.replay.started.notified()).await?;
        rig.until(&run, |v| {
            v.steps
                .iter()
                .filter(|s| s.state == StepState::Running)
                .count()
                == 2
        })
        .await?;
        rig.replay.release.notify_one();
        let (step, _) = withdrawal(&lab, &rig, &run).await?;
        let view = rig.until(&run, |_| true).await?;
        let raise = engine::decision(&view, "raise_budget")?;
        let original = budget_card(&lab.sql)?;
        rig.engine.stop().await;
        if !dag {
            rewind_notification(&lab, &run, true)?;
        }
        // Restore the other binding as active at the crash boundary. Its usage is
        // already committed, but no completion reached the scheduler.
        let (other, other_span) = rig.replay.calls.lock().map_err(|_| "calls")?[0].clone();
        lab.sql.execute(
            "UPDATE execution_spans SET state='running', ended_at=NULL
            WHERE id=?1",
            [&other_span],
        )?;
        lab.sql.execute(
            "UPDATE orchestration_steps SET state='running',ended_at=NULL WHERE id=?1",
            [&other],
        )?;
        if dag {
            lab.sql.execute(
                "UPDATE orchestration_runs SET event_authority='none', engine=NULL, events_schema=0 WHERE id=?1",
                [&run],
            )?;
        }
        lab.db = Storage::init(&lab.paths)?;
        assert_eq!(original, budget_card(&lab.sql)?);
        let restored = Rig::new(&lab, Barrier::None)?;
        restored.decide(raise).await?;
        let paused = restored
            .until(&run, |v| {
                v.steps
                    .iter()
                    .any(|s| s.id == step && s.state == StepState::Done)
            })
            .await?;
        assert_eq!(paused.state, State::AwaitingDecision);
        assert_eq!(
            paused
                .decisions
                .iter()
                .filter(
                    |d| d.kind == DecisionKind::AppRestarted && d.state == DecisionState::Pending
                )
                .count(),
            1
        );
        let calls = restored.replay.calls.lock().map_err(|_| "calls")?.clone();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, step);
        let sibling = lab.db.get_span(&other_span).await?.ok_or("sibling")?;
        assert_eq!(sibling.view.state, SpanState::Interrupted);
        assert_eq!(sibling.view.error_code.as_deref(), Some("APP_RESTARTED"));
        assert!(sibling.dispatched_at.is_some());
        restored
            .engine
            .cancel(OrchCancelReq {
                run_id: run,
                reason: None,
            })
            .await?;
        restored.engine.stop().await;
    }
    Ok(())
}

fn rewind_notification(lab: &Lab, run: &str, sibling: bool) -> Result {
    // This crash image predates primary events: the edited v1 journal owns recovery.
    lab.sql.execute(
        "UPDATE orchestration_runs SET event_authority='none', engine=NULL, events_schema=0 WHERE id=?1",
        [run],
    )?;
    let raw: String = lab.sql.query_row(
        "SELECT output_json FROM orchestration_steps
        WHERE run_id=?1 AND seq=1",
        [run],
        |r| r.get(0),
    )?;
    let mut output: serde_json::Value = serde_json::from_str(&raw)?;
    let events = output["_runtime"]["events"]
        .as_array_mut()
        .ok_or("journal")?;
    events.retain(|e| {
        e["action"]["AwaitingBudget"].is_null() && (!sibling || e["action"]["Finish"].is_null())
    });
    lab.sql.execute(
        "UPDATE orchestration_steps SET output_json=?1 WHERE run_id=?2 AND seq=1",
        params![output.to_string(), run],
    )?;
    Ok(())
}

#[tokio::test]
async fn checkout_barrier_reuses_only_the_untouched_tree_and_retires_unused_trees() -> Result {
    for (dag, choice) in [
        (false, "accept_current"),
        (false, "raise_budget"),
        (true, "stop"),
        (true, "accept_current"),
        (true, "raise_budget"),
        (true, "drift"),
    ] {
        let lab = Lab::new()?;
        engine::git(&lab.root, None, &["init"])?;
        engine::git(&lab.root, None, &["commit", "--allow-empty", "-m", "base"])?;
        let rig = Rig::new(&lab, Barrier::Checkout)?;
        let run = rig.start(&lab, dag, false, true).await?;
        tokio::time::timeout(Duration::from_secs(30), rig.fixture.entered.notified()).await?;
        let preparing = rig.until(&run, |_| true).await?;
        let spend = queue_turn(&lab, &preparing.turn_id).await?;
        finish(&lab, &spend, 10).await?;
        rig.fixture.release.notify_one();
        let (step, _) = withdrawal(&lab, &rig, &run).await?;
        let view = rig.until(&run, |_| true).await?;
        let tree = rig.fixture.paths.lock().map_err(|_| "paths")?[0].clone();
        assert!(tree.is_dir());
        assert!(lab.sql.query_row("SELECT state='executing' AND json_extract(integrity_json,'$.treeUnconfirmed')=0
            AND json_extract(integrity_json,'$.budgetWithdrawn')=1 FROM card_worktrees WHERE run_id=?1",
            [&run], |r|r.get::<_,bool>(0))?);
        assert!(lab.sql.query_row(
            "SELECT json_type(m.value,'$.card')='object'
                AND json_extract(m.value,'$.card.id')=w.id
                AND json_extract(m.value,'$.card.path')=w.path
             FROM orchestration_runs r JOIN card_worktrees w ON w.run_id=r.id,
                json_each(r.pins_json,'$.awaiting_budget') m
             WHERE r.id=?1 AND m.key=?2",
            params![run, step],
            |r| r.get::<_, bool>(0)
        )?);
        let selected = if choice == "drift" {
            engine::git(&tree, None, &["commit", "--allow-empty", "-m", "drift"])?;
            "raise_budget"
        } else {
            choice
        };
        rig.decide(engine::decision(&view, selected)?).await?;
        if choice == "drift" {
            rig.until(&run, |v| {
                v.steps
                    .iter()
                    .any(|s| s.id == step && s.state == StepState::Failed)
            })
            .await?;
            rig.engine
                .cancel(arr_kernel::ipc::dto::OrchCancelReq {
                    run_id: run.clone(),
                    reason: None,
                })
                .await?;
        } else {
            let terminal = rig.until(&run, |v| v.ended_at.is_some()).await?;
            assert_eq!(
                terminal.state,
                if choice == "stop" {
                    State::Cancelled
                } else {
                    State::Completed
                }
            );
        }
        rig.engine.stop().await;
        assert_eq!(rig.fixture.paths.lock().map_err(|_| "paths")?.len(), 1);
        assert_eq!(
            rig.replay
                .calls
                .lock()
                .map_err(|_| "calls")?
                .iter()
                .filter(|(id, _)| id == &step)
                .count(),
            usize::from(choice == "raise_budget")
        );
        assert!(!tree.exists(), "checkout left behind: {tree:?}");
        assert!(rig.locks.status("p1".into()).active_run_id.is_none());
        assert!(!lab.sql.query_row(
            "SELECT EXISTS(SELECT 1 FROM card_worktrees WHERE run_id=?1
            AND (state='executing' OR json_extract(integrity_json,'$.treeUnconfirmed')=1))",
            [&run],
            |r| r.get::<_, bool>(0)
        )?);
    }
    Ok(())
}
