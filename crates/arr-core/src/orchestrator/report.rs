use std::fmt::Write as _;

use serde_json::{json, Value};

use crate::{
    error::{AppError, ErrorCode},
    ipc::dto::{OrchestrationRunView, StepKind},
    storage::Storage,
};

use super::core::{prompts::SUMMARY_FACTS_MAX_BYTES, Decision, RunSnapshot, StepOutput};

pub(super) fn facts(view: &OrchestrationRunView) -> Result<Value, AppError> {
    let mut facts = json!({
        "triage": view.triage.as_ref().map(|t| json!({"level": t.level, "scoreX10": t.score_x10,
            "band": t.band, "llmReviewed": t.llm_reviewed, "llmSpanId": t.llm_span_id})),
        "execution": view.execution, "review": view.review, "replanCount": view.replan_count,
    });
    // Budget classes separately, so a large diff or review cannot crowd out
    // the route, human decisions, or artifact manifest.
    let mut add = |field, values: Vec<Value>, budget| -> Result<(), AppError> {
        let total = values.len();
        let mut retained = Vec::new();
        let mut remaining = budget;
        for value in values {
            let size = size_of_json(&value)? + 1;
            if size <= remaining {
                retained.push(value);
                remaining -= size;
            }
        }
        facts[field] = json!({"items": retained, "omitted": total - retained.len()});
        Ok(())
    };
    add(
        "triageReasons",
        view.triage
            .iter()
            .flat_map(|t| t.reasons.iter())
            .map(|r| json!(r))
            .collect(),
        768,
    )?;
    add("route", view.route.iter().map(|r| json!(r)).collect(), 1536)?;
    add("steps", view.steps.iter().filter(|s| s.kind != StepKind::Summary).map(|s| json!({
        "kind": s.kind, "role": s.role, "state": s.state, "round": s.round, "attempt": s.attempt, "spanId": s.span_id,
    })).collect(), 2500)?;
    add("cards", view.task_cards.iter().map(|c| json!({
        "key": c.card_key, "title": c.title, "state": c.exec_state, "r2Result": c.r2_result,
        "attempts": c.attempts, "r3Limit": c.r3_limit, "r3ExtraRounds": c.r3_extra_rounds,
    })).collect(), 2000)?;
    add("decisions", view.decisions.iter().map(|d| json!({
        "kind": d.kind, "choice": d.choice, "state": d.state, "stepId": d.step_id, "cardId": d.task_card_id,
    })).collect(), 1500)?;
    add(
        "outputs",
        view.task_cards
            .iter()
            .flat_map(|c| {
                c.outputs.iter().map(|o| json!({
        "card": c.card_key, "path": o.rel_path, "attempt": o.attempt, "change": o.change_kind,
        "inScope": o.in_scope, "sha256": o.sha256,
    }))
            })
            .collect(),
        5000,
    )?;
    add(
        "reviewFindings",
        view.reviews
            .iter()
            .flat_map(|r| {
                r.points.iter().map(|p| json!({
        "gate": r.gate, "round": r.round, "step": r.reviewer_step_id, "cardId": r.task_card_id,
        "verdict": r.verdict, "finding": p,
    }))
            })
            .collect(),
        2250,
    )?;
    if size_of_json(&facts)? > SUMMARY_FACTS_MAX_BYTES {
        return Err(AppError::new(
            ErrorCode::PromptTooLarge,
            "Summary facts exceed 16 KiB",
        ));
    }
    Ok(facts)
}

fn size_of_json(value: &Value) -> Result<usize, AppError> {
    serde_json::to_vec(value)
        .map(|bytes| bytes.len())
        .map_err(|_| AppError::new(ErrorCode::DbError, "Could not encode summary facts"))
}

pub(super) async fn publish(
    db: &Storage,
    view: &OrchestrationRunView,
    summary: Option<(&str, &str)>,
) -> Result<Option<String>, AppError> {
    let turn = db
        .get_turn(&view.turn_id)
        .await?
        .ok_or_else(|| AppError::new(ErrorCode::NotFound, "Orchestration turn was not found"))?;
    // The frozen repository writes the reply separately from apply_transition.
    // Publish it before Completed; recovery can reuse it if the next commit was interrupted.
    if turn.reply_text.is_some() {
        return Ok(turn.reply_span_id);
    }
    let (text, span) = match summary {
        Some((text, span)) => (text.to_owned(), Some(span.to_owned())),
        None => (fallback(view), None),
    };
    db.set_turn_reply(&view.turn_id, Some(text), span.clone())
        .await?;
    Ok(span)
}

fn fallback(view: &OrchestrationRunView) -> String {
    let mut text = "中控汇报（确定性模板）\n".to_owned();
    if let Some(triage) = &view.triage {
        let _ = writeln!(text, "分级：{:?}（{}/10）", triage.level, triage.score_x10);
    }
    for route in &view.route {
        let _ = write!(
            text,
            "{:?}：{} / {:?} @ {}",
            route.role, route.alias, route.effort, route.node
        );
        if let Some(note) = &route.adjustment {
            let _ = write!(text, "（{note}）");
        }
        text.push('\n');
    }
    for step in view.steps.iter().filter(|s| s.kind != StepKind::Summary) {
        let _ = writeln!(text, "{:?} {:?}：{:?}", step.kind, step.role, step.state);
    }
    for card in &view.task_cards {
        let _ = writeln!(
            text,
            "{} {}：{:?}",
            card.card_key, card.title, card.exec_state
        );
    }
    for decision in &view.decisions {
        let _ = writeln!(text, "决策 {:?}：{:?}", decision.kind, decision.choice);
    }
    for card in &view.task_cards {
        for output in &card.outputs {
            let sha = output.sha256.as_deref().unwrap_or("-");
            let _ = writeln!(
                text,
                "沙箱 {} / {}：{:?}，SHA-256 {sha}",
                card.card_key, output.rel_path, output.change_kind
            );
        }
        if matches!(card.exec_state, crate::ipc::dto::CardExecState::Accepted) {
            if let Some(review) = view
                .reviews
                .iter()
                .filter(|r| {
                    r.task_card_id.as_ref() == Some(&card.id)
                        && r.gate == crate::ipc::dto::ReviewGate::R3
                })
                .max_by_key(|r| r.round)
            {
                for point in &review.points {
                    let _ = writeln!(text, "未解决（{}）：{}", card.card_key, point.text);
                }
            }
        }
    }
    if let Some((at, _)) = text.char_indices().nth(775) {
        text.truncate(at);
        text.push_str("\n其余事实见编排记录。");
    }
    text
}

pub(super) fn decision_context(decision: &Decision, run: &RunSnapshot) -> String {
    let mut text = String::new();
    if let Some(card) = decision
        .cause
        .card_key
        .as_deref()
        .and_then(|key| run.card(key))
    {
        let _ = writeln!(
            text,
            "{}: {} (attempt {})",
            card.draft.key, card.draft.title, card.attempts
        );
    }
    for step in decision.cause.steps.iter().filter_map(|id| run.step(*id)) {
        let _ = writeln!(
            text,
            "{:?} {:?}, round {}",
            step.spawn.spec.role, step.spawn.spec.kind, step.spawn.spec.round
        );
        if let Some(StepOutput::Review(review)) = &step.output {
            for point in &review.points {
                let _ = writeln!(text, "- {:?}: {}", point.severity, point.text);
            }
            for card in review.cards.iter().flatten() {
                let _ = writeln!(text, "- {} {:?}: {}", card.key, card.verdict, card.note);
            }
        }
        if let Some(task) = step
            .current_span()
            .and_then(|span| span.remote_task_id.as_ref())
        {
            let _ = writeln!(text, "Remote task: {task}");
        }
    }
    if let Some(failure) = &decision.cause.failure {
        let _ = writeln!(text, "{:?}: {}", failure.code, failure.message);
        if let Some(task) = &failure.remote_task_id {
            let _ = writeln!(text, "Remote task: {task}");
        }
    }
    if let Some(guidance) = decision.guidance {
        let _ = writeln!(text, "{guidance}");
    }
    text
}
