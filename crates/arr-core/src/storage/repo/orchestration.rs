use rusqlite::{params, Connection, OptionalExtension, Row, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ids::new_id,
    ipc::dto::{
        ExecutionMode, OrchestrationRunView, OrchestrationState, ReviewConfig, RouteEntryView,
        RouteMode, RoutePins, StepView, TriageView, WriteIsolationMode,
    },
    orchestrator::workflow::WorkflowTemplateSpec,
    storage::{db::db_error, Storage},
};

use super::{
    audit_logs, decisions, encode_json, encode_tag, not_found, read_count, read_json,
    read_optional_json, read_optional_tag, read_tag, require_changed, reviews, task_cards, turns,
};

pub use super::{decisions::DecisionWrite, reviews::ReviewWrite, task_cards::CardWrite};

pub(super) const ACTIVE: &str = "state NOT IN ('completed','failed','cancelled')";
pub(super) const COLUMNS: &str =
    "id, session_id, turn_id, project_id, state, resume_state, route_mode, execution_mode,
     triage_level, triage_score_x10, triage_band, triage_reasons_json, triage_span_id,
     route_json, pins_json, review_json, aliases_revision, summary_span_id, replan_count,
     created_at, updated_at, ended_at, error_code, error_message, rev, write_isolation";

pub struct NewRun {
    pub session_id: String,
    pub user_prompt: String,
    pub refs: Vec<String>,
    pub mode: RouteMode,
    pub execution: ExecutionMode,
    pub pins: RoutePins,
    pub review: ReviewConfig,
    pub aliases_revision: String,
    pub triage: Option<TriageView>,
    pub route: Vec<RouteEntryView>,
}

#[derive(Clone)]
pub struct RunRecord {
    /// The run header only. Use get_run_view for the accompanying steps, cards, reviews and decisions.
    pub view: OrchestrationRunView,
    pub pins: RoutePins,
}

// These optional keys share the existing JSON envelope with the route pins.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredPins {
    #[serde(flatten)]
    pins: RoutePins,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    workflow_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    workflow: Option<WorkflowTemplateSpec>,
}

pub struct WorkflowTransition {
    pub progress: Value,
    pub audit: Option<audit_logs::AuditEntry>,
}

/// None leaves a field untouched; Some(None) clears a nullable field.
#[derive(Default)]
pub struct RunPatch {
    pub workflow: Option<WorkflowTransition>,
    pub state: Option<OrchestrationState>,
    pub resume_state: Option<Option<OrchestrationState>>,
    pub triage: Option<Option<TriageView>>,
    pub route: Option<Vec<RouteEntryView>>,
    pub summary_span_id: Option<Option<String>>,
    pub replan_count: Option<u32>,
    pub error_code: Option<Option<ErrorCode>>,
    pub error_message: Option<Option<String>>,
}

pub struct StepWrite {
    pub step: StepView,
    /// Structured output, optionally carrying a string "summary" for readback.
    pub output_json: Option<Value>,
}

#[derive(Clone)]
pub struct StepRecord {
    pub run_id: String,
    pub view: StepView,
    pub output_json: Option<Value>,
}

pub(super) const STEP_COLUMNS: &str =
    "id, run_id, seq, phase, kind, role, round, attempt, task_card_id, subject_step_id,
     span_id, state, output_json, output_error, created_at, started_at, ended_at";

impl Storage {
    pub async fn create_run(&self, run: NewRun) -> Result<RunRecord, AppError> {
        self.create_run_with_isolation(new_id(), run, WriteIsolationMode::default(), None, None)
            .await
    }

    pub(crate) async fn create_run_with_isolation(
        &self,
        id: String,
        run: NewRun,
        write_isolation: WriteIsolationMode,
        workflow_id: Option<String>,
        workflow: Option<WorkflowTemplateSpec>,
    ) -> Result<RunRecord, AppError> {
        self.write(move |conn| {
            // The active check and turn sequence allocation must serialize with other writers.
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db_error)?;
            let project_id: String = tx.query_row(
                "SELECT project_id FROM sessions WHERE id = ?1",
                [&run.session_id],
                |row| row.get(0),
            ).optional().map_err(db_error)?.ok_or_else(|| not_found("Session"))?;
            if tx.query_row(
                &format!("SELECT EXISTS(SELECT 1 FROM orchestration_runs WHERE session_id = ?1 AND {ACTIVE})"),
                [&run.session_id], |row| row.get::<_, bool>(0),
            ).map_err(db_error)? {
                return Err(invalid_transition("An orchestration run is already active for this session"));
            }
            let now = now_utc_ms();
            let turn = turns::insert(&tx, &run.session_id, &run.user_prompt, &run.refs, now)?;
            let triage = run.triage.as_ref();
            let pins = StoredPins { pins: run.pins, workflow_id, workflow };
            let record = tx.query_row(
                &format!("INSERT INTO orchestration_runs
                     (id, session_id, turn_id, project_id, state, route_mode, execution_mode,
                      pins_json, review_json, aliases_revision, created_at, updated_at,
                      triage_level, triage_score_x10, triage_band, triage_reasons_json, triage_span_id, route_json, write_isolation)
                     VALUES (?1, ?2, ?3, ?4, 'planning', ?5, ?6, ?7, ?8, ?9, ?10, ?10,
                             ?11, ?12, ?13, COALESCE(?14, '[]'), ?15, ?16, ?17) RETURNING {COLUMNS}"),
                params![id, run.session_id, turn.id, project_id, encode_tag(run.mode)?,
                    encode_tag(run.execution)?, encode_json(&pins)?, encode_json(&run.review)?,
                    run.aliases_revision, now, triage.map(|t| encode_tag(t.level)).transpose()?,
                    triage.map(|t| t.score_x10), triage.map(|t| encode_tag(t.band)).transpose()?,
                    triage.map(|t| encode_json(&t.reasons)).transpose()?,
                    triage.and_then(|t| t.llm_span_id.as_deref()), encode_json(&run.route)?,
                    encode_tag(write_isolation)?],
                decode,
            ).map_err(db_error)?;
            tx.commit().map_err(db_error)?;
            Ok(record)
        }).await
    }

    #[allow(clippy::too_many_arguments)] // The transition contract carries four ordered write batches.
    pub async fn apply_transition(
        &self,
        run_id: &str,
        expected_rev: u64,
        mut patch: RunPatch,
        steps: Vec<StepWrite>,
        cards: Vec<CardWrite>,
        decisions: Vec<DecisionWrite>,
        reviews: Vec<ReviewWrite>,
    ) -> Result<RunRecord, AppError> {
        let run_id = run_id.to_owned();
        self.write(move |conn| {
            let tx = conn.transaction().map_err(db_error)?;
            // A batch can introduce steps and their subjects in either order.
            tx.pragma_update(None, "defer_foreign_keys", true)
                .map_err(db_error)?;
            let now = now_utc_ms();
            let workflow = patch.workflow.take();
            let record = patch_run(&tx, &run_id, expected_rev, patch, now)?;
            if let Some(workflow) = workflow {
                tx.execute(
                    "UPDATE orchestration_runs SET pins_json = json_set(pins_json, '$.workflowProgress', json(?2)) WHERE id = ?1",
                    params![run_id, encode_json(&workflow.progress)?],
                ).map_err(db_error)?;
                if let Some(audit) = workflow.audit {
                    audit_logs::insert(&tx, audit)?;
                }
            }
            task_cards::write(&tx, &run_id, cards, now)?;
            write_steps(&tx, &run_id, steps)?;
            decisions::write(&tx, &run_id, decisions, now)?;
            reviews::write(&tx, &run_id, reviews)?;
            tx.commit().map_err(db_error)?;
            Ok(record)
        })
        .await
    }

    pub async fn get_run_view(&self, run_id: &str) -> Result<OrchestrationRunView, AppError> {
        let run_id = run_id.to_owned();
        self.read(move |conn| {
            let tx = conn.unchecked_transaction().map_err(db_error)?;
            let view = run_view(&tx, &run_id)?;
            tx.commit().map_err(db_error)?;
            Ok(view)
        })
        .await
    }

    pub(crate) async fn run_workflow(
        &self,
        run_id: &str,
    ) -> Result<(Option<WorkflowTemplateSpec>, Option<Value>), AppError> {
        let run_id = run_id.to_owned();
        self.read(move |conn| run_workflow(conn, &run_id)).await
    }

    pub(crate) async fn workflow_step_diff(
        &self,
        run_id: &str,
        step_id: &str,
    ) -> Result<Option<String>, AppError> {
        let (run_id, step_id) = (run_id.to_owned(), step_id.to_owned());
        self.read(move |conn| conn.query_row(
            "SELECT json_extract(output_json, '$.diff') FROM orchestration_steps WHERE run_id = ?1 AND id = ?2",
            params![run_id, step_id], |row| row.get(0)
        ).map_err(db_error)).await
    }

    pub async fn active_runs(&self) -> Result<Vec<RunRecord>, AppError> {
        self.read(|conn| {
            let mut stmt = conn
                .prepare(&format!(
                "SELECT {COLUMNS} FROM orchestration_runs WHERE {ACTIVE} ORDER BY created_at, id"
            ))
                .map_err(db_error)?;
            let rows = stmt.query_map([], decode).map_err(db_error)?;
            rows.collect::<rusqlite::Result<_>>().map_err(db_error)
        })
        .await
    }
}

fn run_workflow(
    conn: &Connection,
    run_id: &str,
) -> Result<(Option<WorkflowTemplateSpec>, Option<Value>), AppError> {
    conn.query_row(
        "SELECT json_extract(pins_json, '$.workflow'), json_extract(pins_json, '$.workflowProgress')
         FROM orchestration_runs WHERE id = ?1",
        [run_id],
        |row| Ok((read_optional_json(row, 0)?, read_optional_json(row, 1)?)),
    ).map_err(db_error)
}

pub(crate) fn run_view(conn: &Connection, run_id: &str) -> Result<OrchestrationRunView, AppError> {
    let mut view = conn
        .query_row(
            &format!("SELECT {COLUMNS} FROM orchestration_runs WHERE id = ?1"),
            [run_id],
            decode,
        )
        .optional()
        .map_err(db_error)?
        .ok_or_else(|| not_found("Orchestration run"))?
        .view;
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {STEP_COLUMNS} FROM orchestration_steps WHERE run_id = ?1 ORDER BY seq"
        ))
        .map_err(db_error)?;
    view.steps = stmt
        .query_map([run_id], |row| Ok(decode_step(row)?.view))
        .map_err(db_error)?
        .collect::<rusqlite::Result<_>>()
        .map_err(db_error)?;
    view.task_cards = task_cards::for_run(conn, run_id).map_err(db_error)?;
    view.decisions = decisions::for_run(conn, run_id).map_err(db_error)?;
    view.reviews = reviews::for_run(conn, run_id).map_err(db_error)?;
    Ok(view)
}

fn patch_run(
    conn: &Connection,
    id: &str,
    expected_rev: u64,
    patch: RunPatch,
    now: i64,
) -> Result<RunRecord, AppError> {
    let triage = patch.triage.as_ref().and_then(Option::as_ref);
    conn.query_row(
        &format!("UPDATE orchestration_runs SET
             state = COALESCE(:state, state),
             ended_at = CASE WHEN :state IN ('completed','failed','cancelled')
                             THEN COALESCE(ended_at, :now)
                             WHEN :state IS NULL THEN ended_at ELSE NULL END,
             resume_state = CASE WHEN :state <> 'awaiting_decision' THEN NULL
                                 WHEN :set_resume THEN :resume ELSE resume_state END,
             triage_level = CASE WHEN :set_triage THEN :level ELSE triage_level END,
             triage_score_x10 = CASE WHEN :set_triage THEN :score ELSE triage_score_x10 END,
             triage_band = CASE WHEN :set_triage THEN :band ELSE triage_band END,
             triage_reasons_json = CASE WHEN :set_triage THEN COALESCE(:reasons, '[]') ELSE triage_reasons_json END,
             triage_span_id = CASE WHEN :set_triage THEN :triage_span ELSE triage_span_id END,
             route_json = COALESCE(:route, route_json),
             summary_span_id = CASE WHEN :set_summary THEN :summary ELSE summary_span_id END,
             replan_count = COALESCE(:replan, replan_count),
             error_code = CASE WHEN :set_error_code THEN :error_code ELSE error_code END,
             error_message = CASE WHEN :set_error_message THEN :error_message ELSE error_message END,
             updated_at = :now, rev = rev + 1
         WHERE id = :id AND rev = :rev RETURNING {COLUMNS}"),
        rusqlite::named_params! {
            ":id": id, ":rev": i64::try_from(expected_rev).ok(), ":now": now,
            ":state": patch.state.map(encode_tag).transpose()?,
            ":set_resume": patch.resume_state.is_some(),
            ":resume": patch.resume_state.flatten().map(encode_tag).transpose()?,
            ":set_triage": patch.triage.is_some(),
            ":level": triage.map(|t| encode_tag(t.level)).transpose()?,
            ":score": triage.map(|t| t.score_x10),
            ":band": triage.map(|t| encode_tag(t.band)).transpose()?,
            ":reasons": triage.map(|t| encode_json(&t.reasons)).transpose()?,
            ":triage_span": triage.and_then(|t| t.llm_span_id.as_deref()),
            ":route": patch.route.as_ref().map(encode_json).transpose()?,
            ":set_summary": patch.summary_span_id.is_some(),
            ":summary": patch.summary_span_id.flatten(),
            ":replan": patch.replan_count,
            ":set_error_code": patch.error_code.is_some(),
            ":error_code": patch.error_code.flatten().map(encode_tag).transpose()?,
            ":set_error_message": patch.error_message.is_some(),
            ":error_message": patch.error_message.flatten(),
        },
        decode,
    ).optional().map_err(db_error)?.ok_or_else(|| invalid_transition("The orchestration run revision has changed"))
}

fn invalid_transition(message: &'static str) -> AppError {
    AppError::new(ErrorCode::OrchInvalidTransition, message)
}

pub(super) fn decode(row: &Row<'_>) -> rusqlite::Result<RunRecord> {
    let triage = if let Some(level) = read_optional_tag(row, 8)? {
        let llm_span_id: Option<String> = row.get(12)?;
        Some(TriageView {
            level,
            score_x10: row.get(9)?,
            band: read_tag(row, 10)?,
            reasons: read_json(row, 11)?,
            llm_reviewed: llm_span_id.is_some(),
            llm_span_id,
        })
    } else {
        None
    };
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct RunPins {
        #[serde(flatten)]
        pins: RoutePins,
        workflow_id: Option<String>,
        workflow: Option<WorkflowTemplateSpec>,
    }
    let pins: RunPins = read_json(row, 14)?;
    Ok(RunRecord {
        pins: pins.pins,
        view: OrchestrationRunView {
            workflow_id: pins.workflow_id,
            workflow_template: pins.workflow,
            id: row.get(0)?,
            session_id: row.get(1)?,
            turn_id: row.get(2)?,
            project_id: row.get(3)?,
            state: read_tag(row, 4)?,
            resume_state: read_optional_tag(row, 5)?,
            mode: read_tag(row, 6)?,
            execution: read_tag(row, 7)?,
            write_isolation: read_tag(row, 25)?,
            triage,
            route: read_json(row, 13)?,
            review: read_json(row, 15)?,
            aliases_revision: row.get(16)?,
            summary_span_id: row.get(17)?,
            replan_count: row.get(18)?,
            created_at: row.get(19)?,
            updated_at: row.get(20)?,
            ended_at: row.get(21)?,
            error_code: row.get(22)?,
            error_message: row.get(23)?,
            rev: read_count(row, 24)?,
            steps: vec![],
            task_cards: vec![],
            reviews: vec![],
            decisions: vec![],
        },
    })
}

fn write_steps(conn: &Connection, run_id: &str, steps: Vec<StepWrite>) -> Result<(), AppError> {
    let mut stmt = conn.prepare_cached(
        "INSERT INTO orchestration_steps (id, run_id, seq, phase, kind, role, round, attempt,
             task_card_id, subject_step_id, span_id, state, output_json, output_error,
             created_at, started_at, ended_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
         ON CONFLICT (id) DO UPDATE SET span_id = excluded.span_id, state = excluded.state,
             output_json = CASE WHEN json_type(excluded.output_json, '$.workflowNodeId') = 'text'
                                   THEN json_patch(COALESCE(orchestration_steps.output_json, '{}'), excluded.output_json)
                                   ELSE excluded.output_json END,
             output_error = excluded.output_error,
             started_at = excluded.started_at, ended_at = excluded.ended_at
         WHERE orchestration_steps.run_id = excluded.run_id AND orchestration_steps.seq = excluded.seq",
    ).map_err(db_error)?;
    for write in steps {
        let step = write.step;
        let mut output = write.output_json.or_else(|| {
            step.output_summary
                .map(|summary| json!({ "summary": summary }))
        });
        if let Some(node) = step.workflow_node_id {
            let fields = output
                .get_or_insert_with(|| json!({}))
                .as_object_mut()
                .ok_or_else(|| invalid_transition("Workflow step output must be structured"))?;
            fields.insert("workflowNodeId".into(), json!(node));
        }
        let changed = stmt
            .execute(params![
                step.id,
                run_id,
                step.seq,
                encode_tag(step.phase)?,
                encode_tag(step.kind)?,
                encode_tag(step.role)?,
                step.round,
                step.attempt,
                step.task_card_id,
                step.subject_step_id,
                step.span_id,
                encode_tag(step.state)?,
                output.as_ref().map(encode_json).transpose()?,
                step.output_error,
                step.created_at,
                step.started_at,
                step.ended_at,
            ])
            .map_err(db_error)?;
        require_changed(changed, "Step in this run")?;
    }
    Ok(())
}

pub(super) fn decode_step(row: &Row<'_>) -> rusqlite::Result<StepRecord> {
    let output_json: Option<Value> = read_optional_json(row, 12)?;
    let output_summary = output_json
        .as_ref()
        .and_then(|json| {
            json.as_str()
                .or_else(|| json.get("summary").and_then(Value::as_str))
        })
        .map(str::to_owned);
    let workflow_node_id = output_json
        .as_ref()
        .and_then(|json| json.get("workflowNodeId"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    Ok(StepRecord {
        run_id: row.get(1)?,
        output_json,
        view: StepView {
            workflow_node_id,
            id: row.get(0)?,
            seq: row.get(2)?,
            phase: read_tag(row, 3)?,
            kind: read_tag(row, 4)?,
            role: read_tag(row, 5)?,
            round: row.get(6)?,
            attempt: row.get(7)?,
            task_card_id: row.get(8)?,
            subject_step_id: row.get(9)?,
            span_id: row.get(10)?,
            state: read_tag(row, 11)?,
            output_summary,
            output_error: row.get(13)?,
            created_at: row.get(14)?,
            started_at: row.get(15)?,
            ended_at: row.get(16)?,
        },
    })
}
