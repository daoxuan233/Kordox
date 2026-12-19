#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

use arr_kernel::{
    ipc::dto::{DecisionChoiceKind as Choice, Effort, Role, RunnerKind, SpanState},
    storage::repo::{
        settings::budget::{load, store, BudgetLimits, BudgetState},
        spans::{NewSpan, SpanCompletion, SpanUsage},
    },
};
use arr_kernel_api::{ActorContext, TestOnly};
use rusqlite::params;
use serde_json::{json, Value};
use support::{Lab, Result};

fn setup(lab: &mut Lab, limits: BudgetLimits) -> Result {
    lab.sql.execute(
        "UPDATE orchestration_runs SET state='execution',ended_at=NULL,
         pins_json=json_set(pins_json,'$.workflowProgress',json('{}')) WHERE id=?1",
        [&lab.runs[0]],
    )?;
    let state = BudgetState::resolve(&ActorContext::desktop(), Some(limits), None, None)?
        .ok_or("budget")?;
    let tx = lab.sql.transaction()?;
    store(&tx, &lab.runs[0], &state)?;
    tx.commit()?;
    Ok(())
}

async fn queued(lab: &Lab, model: &str) -> Result<String> {
    let span = lab
        .db
        .create_span(NewSpan {
            turn_id: "p1".into(),
            parent_span_id: None,
            role: Role::Codex,
            slot: None,
            seat: None,
            provider: "fixture".into(),
            executable: "fixture".into(),
            model_alias: "fixture".into(),
            cli_model: model.into(),
            effort: Effort::High,
            exec_node: "local".into(),
            runner: RunnerKind::Local,
            aliases_revision: "fixture".into(),
            parser_caps: Default::default(),
        })
        .await?
        .view
        .id;
    lab.sql.execute(
        "UPDATE orchestration_steps SET state='running',span_id=?1 WHERE id=?2",
        params![span, lab.steps[0]],
    )?;
    Ok(span)
}

async fn finish(lab: &Lab, span: &str, tokens: u64) -> Result {
    lab.db
        .complete_span(
            span,
            SpanCompletion {
                state: SpanState::Done,
                exit_code: Some(0),
                error_code: None,
                external_approval_only: false,
                error_message: None,
                final_text: Some("done".into()),
            },
            [0; 32],
            Some(SpanUsage {
                input: Some(tokens),
                output: Some(0),
                cached: Some(0),
                source_seq: 1,
                occurred_at: 1,
            }),
        )
        .await?;
    Ok(())
}

#[tokio::test]
async fn unknown_candidate_is_withdrawn_at_w5_only_when_capped() -> Result {
    for cap in [10, 0] {
        let mut lab = Lab::new()?;
        setup(&mut lab, BudgetLimits::new(100, cap))?;
        let span = queued(&lab, "unpriced-model").await?;
        let allowed = lab
            .db
            .budget_admission_for_test(TestOnly::new(), &span, true)
            .await?;
        let record = lab.db.get_span(&span).await?.ok_or("span")?;
        assert_eq!(allowed, cap == 0);
        assert_eq!(record.dispatched_at.is_some(), cap == 0);
        if cap == 0 {
            assert!(lab
                .db
                .get_run_view(&lab.runs[0])
                .await?
                .decisions
                .is_empty());
            finish(&lab, &span, 1).await?;
        } else {
            assert_eq!(record.view.state, SpanState::Interrupted);
            let view = lab.db.get_run_view(&lab.runs[0]).await?;
            let card = &view.decisions[0];
            let context: Value = serde_json::from_str(&card.context)?;
            assert_eq!(context["reason"], "cost_unknown");
            assert_eq!(context["exceededDims"], json!(["cost"]));
            assert_eq!(
                card.options.iter().map(|o| o.choice).collect::<Vec<_>>(),
                [Choice::SwitchSeat, Choice::UnlimitedThisRun, Choice::Stop]
            );
            assert!(card.options[1].requires_confirm);
            assert_eq!(card.anchor_span_id.as_deref(), Some(span.as_str()));
            let marker: String = lab.sql.query_row(
                "SELECT m.value FROM orchestration_runs r,json_each(r.pins_json,'$.awaiting_budget') m
                 WHERE r.id=?1 AND m.key=?2",
                params![lab.runs[0], lab.steps[0]], |row| row.get(0),
            )?;
            assert_eq!(
                serde_json::from_str::<Value>(&marker)?["reason"],
                "cost_unknown"
            );
        }
        let view = serde_json::to_value(lab.db.get_run_view(&lab.runs[0]).await?)?;
        assert_eq!(view["budgetV2"]["used"]["costUnknown"], true);
        assert_eq!(view["budgetV2"]["used"]["costNanos"], 0);
        assert_eq!(
            view["budgetV2"]["exceededDims"],
            if cap == 0 { json!([]) } else { json!(["cost"]) }
        );
    }
    Ok(())
}

#[tokio::test]
async fn warn_and_exceed_fire_once_per_dimension_from_committed_usage() -> Result {
    let mut lab = Lab::new()?;
    setup(&mut lab, BudgetLimits::new(50, 100))?;
    let counts = |lab: &Lab| -> Result<(u32, u32)> {
        Ok(lab.sql.query_row(
            "SELECT count(*) FILTER(WHERE kind='budget.warn'),count(*) FILTER(WHERE kind='budget.exceeded')
             FROM companion_outbox WHERE run_id=?1",
            [&lab.runs[0]], |r| Ok((r.get(0)?, r.get(1)?)),
        )?)
    };
    for (tokens, expected) in [(39, (0, 0)), (1, (2, 0)), (10, (2, 2)), (1, (2, 2))] {
        let span = queued(&lab, "gpt-6.2-sol").await?;
        finish(&lab, &span, tokens).await?;
        assert_eq!(counts(&lab)?, expected);
    }
    let budget = load(&lab.sql, &lab.runs[0])?.ok_or("budget")?;
    assert_eq!(budget.used.tokens, 51);
    assert_eq!(budget.used.cost_nanos, 102_000);
    assert!(!budget.used.cost_unknown);
    assert_eq!(lab.db.get_run_view(&lab.runs[0]).await?.decisions.len(), 1);
    Ok(())
}
