//! Durable W5/W11 state. Targets come exclusively from the host's run projection.
use arr_types::{execution::FailureClass, ExecutionSeat};
use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::Writer;
use crate::{
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ipc::dto::{DecisionChoiceKind as Choice, RunnerKind, SpanView, StepView},
    storage::{
        repo::{
            approval_audit::db_error,
            quota_cooldowns::{self, QuotaCooldown},
        },
        Storage,
    },
};

pub(crate) const RESUME: &str = "on_trigger";

pub(crate) fn preconsent(
    tx: &rusqlite::Connection,
    writer: &Writer<'_, '_>,
    id: &str,
    rev: i64,
) -> Result<(), AppError> {
    use crate::orchestrator::race::{schedule, RaceSchedulePins};
    use crate::storage::repo::decisions;
    let row = tx
        .query_row(
            "SELECT r.id,r.turn_id,json_extract(r.pins_json,'$.raceSchedule'),r.resume_state
        FROM orchestration_runs r JOIN decisions d ON d.run_id=r.id
        WHERE d.id=?1 AND d.state='pending' AND d.kind='capacity_exhausted'
        AND json_type(r.pins_json,'$.raceSchedule')='object'",
            [id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                ))
            },
        )
        .optional()
        .map_err(db_error)?;
    let Some((run, turn, raw, resume)) = row else {
        return Ok(());
    };
    let pins: RaceSchedulePins = serde_json::from_str(&raw).map_err(|_| invalid())?;
    if schedule::expired(&turn, Some(pins.window_end_ms)) {
        return Err(AppError::new(ErrorCode::RunNotActive, schedule::ENDED));
    }
    let before = writer.state()?;
    if let Some(state) = resume {
        writer.state_change(serde_json::from_value(json!(state)).map_err(|_| invalid())?)?;
        tx.execute(
            "UPDATE orchestration_runs SET state=resume_state,resume_state=NULL
            WHERE id=?1 AND state='awaiting_decision' AND resume_state IS NOT NULL",
            [&run],
        )
        .map_err(db_error)?;
    }
    decisions::resolve_preconsent(
        tx,
        writer,
        &run,
        id,
        rev,
        json!({
            "resume":{"policy":RESUME},
            "preconsent":{"scheduleId":pins.schedule_id,"consentAuditSeq":pins.consent_audit_seq}
        }),
    )?;
    writer.state_change(before)?;
    Ok(())
}

#[derive(Serialize, Deserialize, Clone)]
pub(crate) struct Target {
    pub run_id: String,
    pub node_id: String,
    pub step_id: String,
    pub span_id: String,
    pub seat: ExecutionSeat,
    pub exec_node: String,
    pub until_ms: Option<i64>,
    pub unknown_reset: bool,
}

fn invalid() -> AppError {
    AppError::new(
        ErrorCode::DecisionStale,
        "Capacity decision no longer matches its target",
    )
}

/// A JSON Merge Patch with null values retires all earlier markers for this
/// node, including a withdrawn span on the current step. Keep other nodes intact.
pub(crate) fn marker_removals(
    tx: &Transaction<'_>,
    run: &str,
    step: &str,
) -> Result<String, AppError> {
    tx.query_row(
        "SELECT json_object('awaiting_capacity',json_group_object(m.key,NULL))
         FROM orchestration_runs r JOIN json_each(r.pins_json,'$.awaiting_capacity') m
         JOIN orchestration_steps old ON old.run_id=r.id AND old.id=m.key
         JOIN orchestration_steps s ON s.run_id=r.id AND s.id=?2
         WHERE r.id=?1 AND (m.key=?2 OR (old.seq<s.seq AND
             json_extract(old.output_json,'$.workflowNodeId')=json_extract(s.output_json,'$.workflowNodeId')))",
        params![run, step],
        |r| r.get(0),
    )
    .map_err(db_error)
}

pub(crate) fn resolved(
    tx: &Transaction<'_>,
    run: &str,
    payload: &mut Value,
) -> Result<(), AppError> {
    let id = payload["decision"].as_str().ok_or_else(invalid)?;
    let (context,choice,policy):(String,String,Option<String>)=tx.query_row(
        "SELECT json_extract(context_json,'$'),choice,json_extract(choice_json,'$.resume.policy')
         FROM decisions WHERE id=?1 AND run_id=?2 AND state='resolved' AND step_id IS NULL
         AND task_card_id IS NULL AND kind='capacity_exhausted'",params![id,run],
         |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).map_err(db_error)?;
    if choice == "stop" {
        return Ok(());
    }
    let target: Target = serde_json::from_str(&context).map_err(|_| invalid())?;
    if target.run_id != run || !matches!(choice.as_str(), "wait_and_resume" | "switch_seat") {
        return Err(invalid());
    }
    let removals = marker_removals(tx, run, &target.step_id)?;
    let changed=tx.execute("UPDATE orchestration_runs SET pins_json=json_patch(json_patch(pins_json,?5),json_object(
        'awaiting_capacity',json_object(?2,json_object('step_id',?2,'span_id',?3,'decision_id',?4))))
        WHERE id=?1 AND EXISTS(SELECT 1 FROM orchestration_steps WHERE run_id=?1 AND id=?2 AND span_id=?3
        AND state IN ('pending','failed'))",params![run,target.step_id,target.span_id,id,removals]).map_err(db_error)?;
    if changed != 1 {
        return Err(invalid());
    }
    if choice == "wait_and_resume" {
        if policy.as_deref() != Some(RESUME) {
            return Err(invalid());
        }
        payload["resume"] = json!({"policy":RESUME});
    }
    Ok(())
}

pub(crate) struct Blocker {
    pub target: Target,
    pub choice: Option<Choice>,
    pub ready: bool,
    pub unknown_policy: bool,
}

pub(crate) struct WaitPolicy {
    pub policy: Option<String>,
    pub scope: String,
    pub sandbox: bool,
}

pub(crate) async fn wait_policy(
    db: &Storage,
    run: &str,
    step: &str,
    span: &str,
) -> Result<Option<WaitPolicy>, AppError> {
    let (run, step, span) = (run.to_owned(), step.to_owned(), span.to_owned());
    db.read(move |c| {
        c.query_row(
            "SELECT CAST(json_extract(d.choice_json,'$.resume.policy') AS TEXT),e.quota_scope,
                    d.kind='sandbox_unavailable'
             FROM orchestration_runs r JOIN orchestration_steps s ON s.run_id=r.id
             JOIN execution_spans e ON e.id=s.span_id AND e.turn_id=r.turn_id
             JOIN decisions d ON d.run_id=r.id AND d.anchor_span_id=e.id
             WHERE r.id=?1 AND s.id=?2 AND e.id=?3 AND r.ended_at IS NULL AND d.state='resolved'
               AND d.choice='wait_and_resume' AND s.state IN ('pending','failed')
               AND ((d.kind='sandbox_unavailable' AND d.step_id=s.id
                     AND json_extract(r.pins_json,'$.awaiting_sandbox.'||s.id)=e.id)
                 OR (d.kind='capacity_exhausted'
                     AND json_extract(r.pins_json,'$.awaiting_capacity.'||s.id||'.decision_id')=d.id
                     AND json_extract(r.pins_json,'$.awaiting_capacity.'||s.id||'.span_id')=e.id))
             ORDER BY d.resolved_at DESC,d.rowid DESC LIMIT 1",
            params![run, step, span],
            |r| {
                Ok(WaitPolicy {
                    policy: r.get(0)?,
                    scope: r.get(1)?,
                    sandbox: r.get(2)?,
                })
            },
        )
        .optional()
        .map_err(db_error)
    })
    .await
}

pub(crate) async fn trigger_seen(db: &Storage, run: &str, key: &str) -> Result<bool, AppError> {
    let (run, key) = (run.to_owned(), key.to_owned());
    db.read(move |c| {
        c.query_row(
            "SELECT EXISTS(SELECT 1 FROM run_events WHERE run_id=?1 AND idempotency_key=?2
                     AND kind='resume.triggered')",
            params![run, key],
            |r| r.get(0),
        )
        .map_err(db_error)
    })
    .await
}

pub(crate) struct TriggerReceipt {
    pub fresh: bool,
    pub cooldown: Option<QuotaCooldown>,
}

pub(crate) async fn reserve_trigger(
    db: &Storage,
    run: &str,
    key: &str,
    scope: &str,
) -> Result<TriggerReceipt, AppError> {
    let (run, key, scope) = (run.to_owned(), key.to_owned(), scope.to_owned());
    db.write(move |c| {
        let tx = c
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(db_error)?;
        if crate::storage::repo::run_events::by_idempotency(&tx, &run, &key)?.is_some() {
            return Ok(TriggerReceipt {
                fresh: false,
                cooldown: None,
            });
        }
        let writer = Writer::new(&tx, &run, now_utc_ms())?.ok_or_else(invalid)?;
        let cooldown = quota_cooldowns::get(&tx, &scope)?;
        writer.append(super::Kind::ResumeTriggered, json!({}), Some(&key))?;
        writer.checkpoint(false)?;
        tx.commit().map_err(db_error)?;
        Ok(TriggerReceipt {
            fresh: true,
            cooldown,
        })
    })
    .await
}

pub(crate) async fn clear_triggered(
    db: &Storage,
    run: &str,
    cooldown: Option<QuotaCooldown>,
    runner: &RunnerKind,
) -> Result<(), AppError> {
    let Some(row) =
        cooldown.filter(|row| row.until_ms.is_none() && !row.scope_key.starts_with("unknown:"))
    else {
        return Ok(());
    };
    let (run, local) = (run.to_owned(), *runner == RunnerKind::Local);
    db.write(move |c| {
        let tx = c
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let now = now_utc_ms();
        let cleared = if quota_cooldowns::get(&tx, &row.scope_key)?.as_ref() != Some(&row) {
            false
        } else if local {
            quota_cooldowns::clear_probed(&tx, &row.scope_key, now)?
        } else {
            let writer = Writer::new(&tx, &run, now)?.ok_or_else(invalid)?;
            let cleared = quota_cooldowns::clear_confirmed(&tx, &row, &writer, "live_probe")?;
            writer.checkpoint(false)?;
            cleared
        };
        tx.commit().map_err(db_error)?;
        if cleared {
            notify();
        }
        Ok(())
    })
    .await
}

fn device(view: &SpanView) -> &str {
    if view.runner == RunnerKind::Local {
        "local"
    } else {
        &view.exec_node
    }
}

pub(crate) async fn is_quota_failure(db: &Storage, id: &str) -> Result<bool, AppError> {
    let id = id.to_owned();
    db.read(move |c|{
        let class:Option<String>=c.query_row(
            "SELECT failure_class FROM execution_spans WHERE id=?1 AND failure_evidence_json IS NOT NULL",
            [id],|r|r.get(0)).optional().map_err(db_error)?.flatten();
        Ok(matches!(class.and_then(|s|serde_json::from_value(json!(s)).ok()),
            Some(FailureClass::RateLimited|FailureClass::QuotaExhausted)))
    }).await
}

/// W2 has one committed route entry per workflow node. Other nodes' seats
/// are not candidates for this step.
pub(crate) async fn blocker(
    db: &Storage,
    run: &str,
    step: &StepView,
) -> Result<Option<Blocker>, AppError> {
    let (Some(span), Some(node)) = (&step.span_id, &step.workflow_node_id) else {
        return Ok(None);
    };
    let (run, id, span, node) = (run.to_owned(), step.id.clone(), span.clone(), node.clone());
    db.write(move|conn|{
        let tx=conn.transaction().map_err(db_error)?;
        let now=now_utc_ms();
        let Some((provider,scope,seat,exec_node,choice,policy))=tx.query_row(
            "SELECT e.provider,e.quota_scope,e.seat_json,e.exec_node,d.choice,
                 CAST(json_extract(d.choice_json,'$.resume.policy') AS TEXT)
             FROM execution_spans e JOIN orchestration_runs r ON r.turn_id=e.turn_id
             JOIN orchestration_steps s ON s.run_id=r.id AND s.span_id=e.id
             LEFT JOIN json_each(r.pins_json,'$.awaiting_capacity') m ON m.key=s.id
             LEFT JOIN decisions d ON d.id=json_extract(m.value,'$.decision_id') AND d.run_id=r.id
                AND d.kind='capacity_exhausted' AND d.state='resolved'
             WHERE r.id=?1 AND s.id=?2 AND e.id=?3 AND e.quota_scope IS NOT NULL AND e.seat_json IS NOT NULL
             AND (json_extract(m.value,'$.span_id')=e.id OR (e.state='failed' AND e.failure_evidence_json IS NOT NULL
                  AND e.failure_class IN (?4,?5)))",
            params![run,id,span,json!(FailureClass::RateLimited).as_str(),json!(FailureClass::QuotaExhausted).as_str()], |r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,
                r.get::<_,String>(3)?,r.get::<_,Option<String>>(4)?,r.get::<_,Option<String>>(5)?))).optional().map_err(db_error)?
            else{return Ok(None)};
        let seat:ExecutionSeat=serde_json::from_str(&seat).map_err(|_|invalid())?;
        let choice=choice.map(|c|serde_json::from_value::<Choice>(json!(c))).transpose().map_err(|_|invalid())?;
        let unknown_policy=choice==Some(Choice::WaitAndResume) && policy.as_deref()!=Some(RESUME);
        let cleared=quota_cooldowns::clear_probed(&tx,&scope,now)?;
        let hits=quota_cooldowns::active(&tx,&provider,&scope,&seat.device_id,now)?;
        tx.commit().map_err(db_error)?;
        if cleared {notify();}
        Ok(Some(Blocker{
            target:Target{run_id:run,step_id:id,node_id:node,span_id:span,seat,exec_node,
                until_ms:hits.iter().filter_map(|r|r.until_ms).min(),
                unknown_reset:hits.iter().any(|r|r.until_ms.is_none())},
            choice,unknown_policy,ready:hits.is_empty() || choice==Some(Choice::SwitchSeat),
        }))
    }).await
}

pub(crate) fn withheld(
    tx: &Transaction<'_>,
    run: &str,
    step: &str,
    span: &SpanView,
    scope: &str,
    now: i64,
) -> Result<bool, AppError> {
    crate::orchestrator::dag_runtime::check_dispatch(tx, run)?;
    // A CNP account label is derived by the controller from authenticated
    // caps, not from the local alias's account settings.
    let remote_scope: Option<String> = if span.runner != RunnerKind::Local {
        tx.query_row(
            "SELECT json_extract(output_json,'$.seatSwitch.scope') FROM orchestration_steps
             WHERE id=?1 AND run_id=?2 AND span_id=?3",
            params![step, run, span.id],
            |r| r.get(0),
        )
        .optional()
        .map_err(db_error)?
        .flatten()
    } else {
        None
    };
    if let Some(scope) = remote_scope.as_ref() {
        tx.execute(
            "UPDATE execution_spans SET quota_scope=?2 WHERE id=?1 AND dispatched_at IS NULL",
            params![span.id, scope],
        )
        .map_err(db_error)?;
    }
    let scope = remote_scope.as_deref().unwrap_or(scope);
    let hits = quota_cooldowns::active(tx, &span.provider, scope, device(span), now)?;
    let pending=tx.query_row(
        "SELECT m.key,d.id,d.choice,json_extract(d.context_json,'$'),source.quota_scope,
           CAST(json_extract(d.choice_json,'$.resume.policy') AS TEXT)
         FROM orchestration_runs r JOIN json_each(r.pins_json,'$.awaiting_capacity') m
         JOIN orchestration_steps old ON old.id=m.key AND old.run_id=r.id
         JOIN orchestration_steps s ON s.run_id=r.id AND s.id=?2
         JOIN execution_spans source ON source.id=json_extract(m.value,'$.span_id')
         LEFT JOIN decisions d ON d.id=json_extract(m.value,'$.decision_id') AND d.run_id=r.id
           AND d.state='resolved' AND d.kind='capacity_exhausted'
         WHERE r.id=?1 AND (m.key=?2 OR (old.state='failed' AND old.seq<s.seq AND old.attempt+1=s.attempt AND
              json_extract(old.output_json,'$.workflowNodeId')=json_extract(s.output_json,'$.workflowNodeId')))
         ORDER BY (m.key=?2) DESC,old.seq DESC LIMIT 1",
        params![run,step],|r|Ok((r.get::<_,String>(0)?,r.get::<_,Option<String>>(1)?,r.get::<_,Option<String>>(2)?,
            r.get::<_,Option<String>>(3)?,r.get::<_,String>(4)?,r.get::<_,Option<String>>(5)?))).optional().map_err(db_error)?;
    let Some((key, id, choice, context, original, policy)) = pending else {
        return Ok(!hits.is_empty());
    };
    let mut blocked = !hits.is_empty();
    if choice.as_deref() == Some("switch_seat") {
        let target: Target =
            serde_json::from_str(&context.ok_or_else(invalid)?).map_err(|_| invalid())?;
        if target.run_id != run
            || target.step_id != key
            || original != scope
            || span.seat.as_ref() != Some(&json!(target.seat))
            || span.exec_node != target.exec_node
        {
            return Ok(true);
        }
        let receipt = hits.iter().find(|r| r.scope_key == scope).map(|row| {
            json!({
                "scope":scope,"observed_at":row.observed_at,"strikes":row.strikes
            })
        });
        let consumed=tx.execute("UPDATE decisions SET choice_json=json_set(choice_json,
            '$.admitted_span_id',?3,'$.cooldown',json(?4)) WHERE id=?1 AND run_id=?2 AND state='resolved'
            AND choice='switch_seat' AND json_type(choice_json,'$.admitted_span_id') IS NULL",
            params![id,run,span.id,json!(receipt).to_string()]).map_err(db_error)?;
        blocked = consumed != 1;
    } else if choice.as_deref() == Some("wait_and_resume") && policy.as_deref() != Some(RESUME) {
        return Ok(true);
    }
    if !blocked {
        let removals = marker_removals(tx, run, step)?;
        tx.execute(
            "UPDATE orchestration_runs SET pins_json=json_patch(pins_json,?2) WHERE id=?1",
            params![run, removals],
        )
        .map_err(db_error)?;
    }
    Ok(blocked)
}

pub(crate) fn clear_success(
    tx: &Transaction<'_>,
    id: &str,
    writer: &Writer<'_, '_>,
) -> Result<bool, AppError> {
    let receipt:Option<(String,i64,i64)>=tx.query_row(
        "SELECT e.quota_scope,json_extract(d.choice_json,'$.cooldown.observed_at'),json_extract(d.choice_json,'$.cooldown.strikes')
         FROM decisions d JOIN orchestration_runs r ON r.id=d.run_id JOIN execution_spans e ON e.turn_id=r.turn_id
         WHERE d.kind='capacity_exhausted' AND d.choice='switch_seat' AND json_extract(d.choice_json,'$.admitted_span_id')=?1
           AND e.id=?1 AND e.quota_scope=json_extract(d.choice_json,'$.cooldown.scope')",[id],
         |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional().map_err(db_error)?;
    let Some((scope, at, strikes)) = receipt else {
        return Ok(false);
    };
    let Some(row) = quota_cooldowns::get(tx, &scope)?
        .filter(|r: &QuotaCooldown| r.observed_at == at && r.strikes == strikes)
    else {
        return Ok(false);
    };
    quota_cooldowns::clear_confirmed(tx, &row, writer, "confirmed_span")
}

static COOLDOWN_CHANGES: std::sync::LazyLock<tokio::sync::watch::Sender<()>> =
    std::sync::LazyLock::new(|| tokio::sync::watch::channel(()).0);
pub(crate) fn subscribe() -> tokio::sync::watch::Receiver<()> {
    COOLDOWN_CHANGES.subscribe()
}
pub(crate) fn notify() {
    COOLDOWN_CHANGES.send_replace(());
}
