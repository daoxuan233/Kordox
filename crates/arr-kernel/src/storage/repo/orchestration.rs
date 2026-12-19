use rusqlite::{params, Connection, OptionalExtension, Row, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{
    approval::service::{ActionRequest, DispatchApproval, IsolationRequest, WriteSeatRequest},
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ids::new_id,
    ipc::dto::{
        ExecutionMode, OrchestrationRunView, OrchestrationState, ReviewConfig, RouteEntryView,
        RouteMode, RoutePins, StepView, TriageView, WriteIsolationMode,
    },
    orchestrator::{
        events::{digest, Kind, StartRequest, Writer, SCHEMA_VERSION},
        workflow::{WorkflowTemplateSpec, BUILTIN_LAYOUT_DESIGN},
    },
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
     created_at, updated_at, ended_at, error_code, error_message, rev, write_isolation,
     isolation_json, smdp_json, verify_profile_id";

#[derive(Default)]
pub struct LegacyRunOutputs {
    pub journal: Option<String>,
    pub diffs: std::collections::BTreeMap<usize, String>,
}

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

pub(crate) type SessionAdmission = (
    DispatchApproval,
    Option<WriteSeatRequest>,
    Option<IsolationRequest>,
);

fn insert_session(tx: &Connection, id: &str, project: &str) -> Result<(), AppError> {
    tx.execute(
        "INSERT INTO sessions(id,project_id,title,status,created_at,updated_at)
        VALUES(?1,?2,'Companion','idle',?3,?3)",
        params![id, project, now_utc_ms()],
    )
    .map_err(db_error)?;
    Ok(())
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
    workflow: Option<crate::ipc::dto::WorkflowTemplateDocument>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    verification_policy: Option<VerificationPolicy>,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum VerificationPolicy {
    Frozen,
    SkipDetected,
}

#[derive(Default)]
pub(crate) enum RunVerification {
    #[default]
    Off,
    Frozen(String),
    SkipDetected,
}

pub(crate) struct WorkflowCheckpoint {
    pub race_schedule: Option<crate::orchestrator::race::RaceSchedulePins>,
    pub template: Option<crate::ipc::dto::WorkflowTemplateDocument>,
    pub progress: Option<Value>,
    pub verification: Option<VerificationPolicy>,
}

pub(crate) enum CleanupFence {
    Shutdown,
    Failed(AppError),
}

#[derive(Default)]
pub struct WorkflowTransition {
    pub progress: Value,
    pub audit: Option<audit_logs::AuditEntry>,
}

pub enum ReviewRiskActor {
    Template,
    Desktop,
    ConfirmedDesktop,
}

/// None leaves a field untouched; Some(None) clears a nullable field.
#[derive(Default)]
pub struct RunPatch {
    pub budget: Option<u64>,
    pub workflow: Option<WorkflowTransition>,
    pub review_risk_acceptances: Vec<(String, Value, ReviewRiskActor)>,
    pub verify_skips: Vec<String>,
    pub state: Option<OrchestrationState>,
    pub resume_state: Option<Option<OrchestrationState>>,
    pub triage: Option<Option<TriageView>>,
    pub route: Option<Vec<RouteEntryView>>,
    pub summary_span_id: Option<Option<String>>,
    pub replan_count: Option<u32>,
    pub error_code: Option<Option<ErrorCode>>,
    /// Latches external approval for this run; an ordinary patch cannot clear it.
    pub external_approval_only: bool,
    pub error_message: Option<Option<String>>,
    pub isolation: Option<Value>,
    pub smdp: Option<Option<crate::ipc::dto::SmdpView>>,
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
     span_id, state, output_json, output_error, created_at, started_at, ended_at, slot";

impl Storage {
    pub(crate) async fn start_chat_session(
        &self,
        actor: arr_kernel_api::ActorContext,
        id: String,
        project: String,
        prompt: String,
        refs: Vec<String>,
    ) -> Result<turns::TurnRecord, AppError> {
        use crate::approval::guard::{Action, Guard};
        self.guarded(
            Guard::new(actor, Action::ReadOnlyChat, id.clone()),
            move |guard, tx| {
                guard.admit(tx, Some(&project), &Value::Null, None)?;
                insert_session(tx, &id, &project)?;
                turns::insert(tx, &id, &prompt, &refs, now_utc_ms())
            },
        )
        .await
    }

    pub async fn create_run(&self, run: NewRun) -> Result<RunRecord, AppError> {
        let id = new_id();
        let start = StartRequest {
            key: id.clone(),
            fp: digest(&json!({
                "session":run.session_id, "prompt":run.user_prompt, "refs":run.refs,
                "mode":run.mode, "execution":run.execution, "pins":run.pins, "review":run.review,
            })),
        };
        self.create_run_with_isolation(
            id,
            run,
            WriteIsolationMode::default(),
            serde_json::json!({"mode": "worktree"}),
            None,
            None,
            None,
            RunVerification::Off,
            None,
            None,
            None,
            start,
        )
        .await
        .map(|(record, _)| record)
    }

    pub(crate) async fn start_event_receipt(
        &self,
        id: &str,
        actor: &arr_kernel_api::ActorContext,
        start: &StartRequest,
    ) -> Result<Option<crate::ipc::dto::OrchStartRes>, AppError> {
        let (id, actor, start) = (id.to_owned(), actor.clone(), start.clone());
        self.write(move |conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(db_error)?;
            let project: Option<String> = tx
                .query_row(
                    "SELECT project_id FROM orchestration_runs WHERE id=?1",
                    [&id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(db_error)?;
            let Some(project) = project else {
                return Ok(None);
            };
            let guard = crate::approval::guard::Guard::pending(actor, "run.dispatch", id.clone());
            guard.precheck_scope(&tx, Some(&project))?;
            start.receipt(&tx, &id)
        })
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn create_run_with_isolation(
        &self,
        id: String,
        run: NewRun,
        write_isolation: WriteIsolationMode,
        mut isolation: Value,
        workflow_id: Option<String>,
        workflow: Option<WorkflowTemplateSpec>,
        expected_sequence: Option<u64>,
        verification: RunVerification,
        initial: Option<crate::orchestrator::budget::Initial>,
        race_trees: Option<crate::orchestrator::race::RunPins>,
        admission: Option<SessionAdmission>,
        start: StartRequest,
    ) -> Result<(RunRecord, bool), AppError> {
        self.write(move |conn| {
            let audit_run = id.clone();
            let replay_id = id.clone();
            let replay = |tx: &Transaction<'_>| {
                start.receipt(tx, &replay_id)?.map(|_| tx.query_row(
                    &format!("SELECT {COLUMNS} FROM orchestration_runs WHERE id=?1"),
                    [&replay_id], decode,
                ).map_err(db_error)).transpose()
            };
            let create = |tx: &rusqlite::Transaction<'_>| {
                if let Some(project)=race_trees.as_ref().and_then(|r|r.fresh_project.as_deref()) {
                    tx.execute("INSERT INTO sessions(id,project_id,title,status,created_at,updated_at)
                        VALUES(?1,?2,'Race','idle',?3,?3)", params![run.session_id,project,now_utc_ms()]).map_err(db_error)?;
                }
                let project_id: String = tx.query_row(
                    "SELECT project_id FROM sessions WHERE id = ?1",
                    [&run.session_id],
                    |row| row.get(0),
                ).optional().map_err(db_error)?.ok_or_else(|| not_found("Session"))?;
                if run.execution == crate::ipc::dto::ExecutionMode::Sandbox
                    && workflow.is_none() && isolation["repoKind"].is_null() && isolation["legacySeed"] != true
                {
                    let root: String = tx.query_row(
                        "SELECT root_path FROM projects WHERE id=?1",
                        [&project_id], |row| row.get(0),
                    ).map_err(db_error)?;
                    let git = crate::sandbox::is_git(std::path::Path::new(&root))?;
                    isolation["repoKind"] = serde_json::json!(if git { "git" } else { "non_git" });
                }
                if tx.query_row(
                    &format!("SELECT EXISTS(SELECT 1 FROM orchestration_runs WHERE session_id = ?1 AND {ACTIVE})"),
                    [&run.session_id], |row| row.get::<_, bool>(0),
                ).map_err(db_error)? {
                    return Err(invalid_transition("An orchestration run is already active for this session"));
                }
                let now = now_utc_ms();
                turns::check_sequence(tx, &run.session_id, expected_sequence)?;
                let turn = turns::insert(tx, &run.session_id, &run.user_prompt, &run.refs, now)?;
                let triage = run.triage.as_ref();
                let (verify_profile_id, verification_policy) = match verification {
                    RunVerification::Off => (None, None),
                    RunVerification::Frozen(id) => (Some(id), Some(VerificationPolicy::Frozen)),
                    RunVerification::SkipDetected => (None, Some(VerificationPolicy::SkipDetected)),
                };
                let workflow = workflow.map(|graph| {
                    if race_trees.is_some() {
                        return Ok(crate::ipc::dto::WorkflowTemplateDocument {
                            graph, smdp: Default::default(),
                        });
                    }
                    let doc = super::workflow_templates::get(tx, &graph.id)?
                        .filter(|d| d.graph == graph)
                        .ok_or_else(|| invalid_transition("Workflow changed before dispatch"))?;
                    Ok::<_,AppError>(doc)
                }).transpose()?;
                let template = workflow.as_ref().map(|doc| json!(doc))
                    .unwrap_or_else(|| json!(crate::orchestrator::workflow::builtin_layout_design_template()));
                let actor = initial.as_ref().map(|i| i.actor.clone())
                    .unwrap_or_else(arr_kernel_api::ActorContext::desktop);
                let budget = super::policy::budget_for_run(
                    tx, &project_id, &actor, initial.as_ref().and_then(|i| i.limits),
                )?;
                let start_payload = json!({
                    "fp": start.fp, "state":"planning",
                    "templateId": workflow_id.as_deref().unwrap_or(BUILTIN_LAYOUT_DESIGN),
                    "templateDigest": digest(&template), "review": run.review,
                    "engine": if workflow.is_some() {"graph"} else {"standard"},
                    "progress": workflow.as_ref().map(|doc| json!({
                        "version":1, "latest":vec![None::<u32>;doc.graph.nodes.len()],
                        "verdicts":vec![None::<u32>;doc.graph.nodes.len()],
                        "rounds":vec![0;doc.graph.gates.len()], "feedback":{}, "failures":{},
                    })),
                    "initial": run.triage,
                    "budget": budget.as_ref().map(|budget| budget.limits),
                    "receipt": {"runId":id,"turnId":turn.id},
                });
                let mut pins = json!(StoredPins { pins: run.pins, workflow_id, workflow, verification_policy });
                if let Some(trees) = race_trees {
                    pins["raceWorktrees"] = json!(trees.trees);
                    if let Some(schedule)=trees.schedule {
                        super::race::check_start(tx,&schedule,&project_id,&start.key,(trees.clock)())?;
                        pins["raceSchedule"]=json!(schedule);
                    }
                }
                let origin = initial.map(|i| i.origin.to_string());
                let mut record = tx.query_row(
                    &format!("INSERT INTO orchestration_runs
                         (id, session_id, turn_id, project_id, state, route_mode, execution_mode,
                          pins_json, review_json, aliases_revision, created_at, updated_at,
                          triage_level, triage_score_x10, triage_band, triage_reasons_json, triage_span_id, route_json, write_isolation, isolation_json, verify_profile_id, origin_json,
                          event_authority, events_schema, engine)
                         VALUES (?1, ?2, ?3, ?4, 'planning', ?5, ?6, ?7, ?8, ?9, ?10, ?10,
                                 ?11, ?12, ?13, COALESCE(?14, '[]'), ?15, ?16, ?17, ?18,
                                 (SELECT id FROM verify_profiles WHERE id=?19 AND project_id=?4),?20,
                                 CASE WHEN ?22 IS NULL THEN 'shadow' ELSE 'primary' END,?21,?22) RETURNING {COLUMNS}"),
                    params![id, run.session_id, turn.id, project_id, encode_tag(run.mode)?,
                        encode_tag(run.execution)?, encode_json(&pins)?, encode_json(&run.review)?,
                        run.aliases_revision, now, triage.map(|t| encode_tag(t.level)).transpose()?,
                        triage.map(|t| t.score_x10), triage.map(|t| encode_tag(t.band)).transpose()?,
                        triage.map(|t| encode_json(&t.reasons)).transpose()?,
                        triage.and_then(|t| t.llm_span_id.as_deref()), encode_json(&run.route)?,
                        encode_tag(write_isolation)?, encode_json(&isolation)?, verify_profile_id,origin,SCHEMA_VERSION,start.engine()],
                    decode,
                ).map_err(db_error)?;
                if record.view.verify_profile_id != verify_profile_id {
                    return Err(invalid_transition("Verify snapshot does not belong to the run project"));
                }
                if let Some(budget) = &budget {
                    crate::orchestrator::budget::store(tx, &id, budget)?;
                    record.view.budget_v2 = Some(budget.summary());
                }
                if let Some(writer) = Writer::new(tx, &id, now)? {
                    writer.append(Kind::RunStarted, start_payload, Some(&start.key))?;
                }
                Ok((record, true))
            };
            if let Some((approval, seat, isolation)) = admission {
                let mut guard = approval.guard;
                guard.transaction(conn, move |guard, tx| {
                    let dispatch = guard.action.clone();
                    guard.precheck_scope(tx, Some(&approval.project))?;
                    if let Some(record) = replay(tx)? {
                        return Ok((record, false));
                    }
                    insert_session(tx, &dispatch.target_id, &approval.project)?;
                    if let Some(seat) = seat {
                        // Companion cannot create a new unsandboxed seat grant.
                        if seat.inspect(guard, tx)?.is_some() {
                            return Err(invalid_transition("Separate seat approval required"));
                        }
                    }
                    if let Some(request) = isolation {
                        let checked = request.inspect(guard, tx)?;
                        crate::approval::service::commit_isolation(guard, tx, checked, &audit_run)?;
                    }
                    guard.action = dispatch;
                    guard.admit(tx, Some(&approval.project), &approval.payload, approval.confirm.as_ref())?;
                    create(tx)
                })
            } else {
                let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db_error)?;
                if let Some(record) = replay(&tx)? {
                    return Ok((record, false));
                }
                let record = create(&tx)?;
                tx.commit().map_err(db_error)?;
                Ok(record)
            }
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
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db_error)?;
            // A batch can introduce steps and their subjects in either order.
            tx.pragma_update(None, "defer_foreign_keys", true)
                .map_err(db_error)?;
            let now = now_utc_ms();
            let writer = Writer::new(&tx, &run_id, now)?;
            let before = writer.as_ref().map(Writer::state).transpose()?;
            let progress = writer.as_ref().map(Writer::read_progress).transpose()?.flatten();
            let workflow = patch.workflow.take();
            if steps.iter().any(|w|w.step.workflow_node_id.is_some() &&
                (w.step.state==crate::ipc::dto::StepState::Running ||
                (w.step.state==crate::ipc::dto::StepState::Pending && w.step.span_id.is_none()))) {
                crate::orchestrator::dag_runtime::check_dispatch(&tx,&run_id)?;
            }
            let verify_skips = std::mem::take(&mut patch.verify_skips);
            let review_risk_acceptances = std::mem::take(&mut patch.review_risk_acceptances);
            let record = patch_run(&tx, &run_id, expected_rev, patch, &decisions, now)?;
            if let Some(workflow) = workflow {
                tx.execute(
                    "UPDATE orchestration_runs SET pins_json = json_set(pins_json, '$.workflowProgress', json(?2)) WHERE id = ?1",
                    params![run_id, encode_json(&workflow.progress)?],
                ).map_err(db_error)?;
                if let Some(audit) = workflow.audit {
                    audit_logs::insert(&tx, audit)?;
                }
            }
            for (target_id, detail, actor) in review_risk_acceptances {
                    use super::approval_audit::{append, AuditEntry};
                    use arr_kernel_api::{ActorKind, AuditOutcome, Channel as AuditChannel, Tier};
                    let (kind, channel, tier) = match actor {
                        ReviewRiskActor::Template => (ActorKind::System, AuditChannel::System, Tier::T1),
                        ReviewRiskActor::Desktop => (ActorKind::User, AuditChannel::Desktop, Tier::T1),
                        ReviewRiskActor::ConfirmedDesktop => (ActorKind::User, AuditChannel::Desktop, Tier::T2),
                    };
                    append(&tx, &AuditEntry {
                        action: "workflow.review_risk_accepted".into(),
                        target_id,
                        tier: encode_tag(tier)?,
                        actor_kind: encode_tag(kind)?,
                        channel: encode_tag(channel)?,
                        outcome: encode_tag(AuditOutcome::Succeeded)?,
                        actor_device_id: None,
                        webauthn_used: false,
                        request_id: None,
                        occurred_at: now,
                        detail,
                    })?;
            }
            // Preserve a concurrent guarded override while the span is active.
            let mut cards = cards;
            for card in &mut cards {
                if card.verify_state == Some(crate::ipc::dto::VerifyState::Pending) {
                    if let Some(mode) = tx.query_row(
                        "SELECT verify_mode FROM task_cards WHERE run_id=?1 AND id=?2
                         AND verify_state='pending' AND attempts=?3 AND rev>?4 AND verify_mode IS NOT NULL",
                        params![run_id,card.id,card.attempts,super::bind_count(card.rev)?], |row| read_tag(row,0),
                    ).optional().map_err(db_error)? {
                        card.verify_mode = Some(mode);
                    }
                }
            }
            write_cards(&tx, &run_id, cards, now)?;
            for card in verify_skips {
                use super::approval_audit::{append, AuditEntry};
                append(&tx, &AuditEntry {
                    action: "verify.skip".into(), target_id: card,
                    tier: "t1".into(), actor_kind: "system".into(), channel: "system".into(),
                    outcome: "succeeded".into(), actor_device_id: None, webauthn_used: false,
                    request_id: None, occurred_at: now, detail: json!({"runId": run_id, "mode": "skip"}),
                })?;
            }
            for step in steps.iter().map(|write| &write.step).filter(|step|
                step.state == crate::ipc::dto::StepState::Running && step.span_id.is_some()) {
                let Some(route) = record.view.route.iter().find(|route|
                    step.workflow_node_id.is_some() && step.workflow_node_id == route.workflow_node_id) else {
                    continue;
                };
                for adjustment in &route.adjustments {
                    if let arr_types::RouteAdjustment::CrossVendorFallback { to, .. } = adjustment {
                        if route.seat.as_ref().map(arr_types::ExecutionSeat::reference).as_ref() != Some(to)
                            || tx.query_row("SELECT EXISTS(SELECT 1 FROM orchestration_steps WHERE id=?1 AND span_id=?2)",
                                params![step.id, step.span_id], |row| row.get::<_, bool>(0)).map_err(db_error)? {
                            continue;
                        }
                        super::approval_audit::append(&tx, &super::approval_audit::AuditEntry {
                            action: "route.cross_vendor_fallback".into(), target_id: step.id.clone(),
                            tier: "t0".into(), actor_kind: "system".into(), channel: "system".into(),
                            outcome: "succeeded".into(), actor_device_id: None, webauthn_used: false,
                            request_id: None, occurred_at: now,
                            detail: json!({"runId":run_id, "spanId":step.span_id, "adjustment":adjustment}),
                        })?;
                    }
                }
            }
            write_steps(&tx, &run_id, steps, now)?;
            decisions::write(&tx, &run_id, decisions, now)?;
            reviews::write(&tx, &run_id, reviews)?;
            if let Some((writer, before)) = writer.zip(before) {
                writer.record_progress(progress)?;
                let finished = writer.state_change(before)?;
                writer.append(Kind::TransitionRecorded, json!({"rev":record.view.rev}), None)?;
                writer.checkpoint(finished)?;
            }
            tx.commit().map_err(db_error)?;
            Ok(record)
        })
        .await
    }

    pub(crate) async fn run_authority(
        &self,
        id: &str,
    ) -> Result<(String, Option<String>, i64), AppError> {
        let id = id.to_owned();
        self.read(move |conn| {
            conn.query_row(
                "SELECT event_authority,engine,events_schema FROM orchestration_runs WHERE id=?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .map_err(db_error)
        })
        .await
    }

    /// W10: promote without rewriting the v1 journal, workflow or any step output.
    pub(crate) async fn import_legacy_run(
        &self,
        rev: u64,
        mut state: crate::orchestrator::events::UnifiedRunState,
    ) -> Result<(), AppError> {
        use super::run_event_blobs;
        use std::collections::BTreeMap;

        self.write(move |conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(db_error)?;
            let id = state.run_id.clone();
            let changed = tx.execute(
                "UPDATE orchestration_runs SET event_authority='primary', engine=?3, events_schema=?4
                 WHERE id=?1 AND rev=?2 AND event_authority IN ('none','shadow') AND engine IS NULL",
                params![id, i64::try_from(rev).ok(), state.engine, SCHEMA_VERSION],
            ).map_err(db_error)?;
            if changed == 0 {
                return Ok(());
            }

            let mut steps = BTreeMap::new();
            let mut outputs = BTreeMap::new();
            {
                let mut stmt = tx.prepare(
                    "SELECT id, span_id, output_json FROM orchestration_steps
                     WHERE run_id=?1 ORDER BY seq",
                ).map_err(db_error)?;
                let mut rows = stmt.query([&id]).map_err(db_error)?;
                while let Some(row) = rows.next().map_err(db_error)? {
                    let step: String = row.get(0).map_err(db_error)?;
                    steps.insert(step.clone(), row.get::<_, Option<String>>(1).map_err(db_error)?);
                    if let Some(raw) = row.get::<_, Option<String>>(2).map_err(db_error)? {
                        outputs.insert(step, run_event_blobs::put(&tx, &id, raw.as_bytes())?);
                    }
                }
            }

            let mut spans = Vec::new();
            let mut texts = BTreeMap::new();
            {
                let mut stmt = tx.prepare(
                    "SELECT e.id, e.final_text, e.state='interrupted' AND e.error_code='APP_RESTARTED'
                     FROM execution_spans e JOIN orchestration_runs r
                     ON r.turn_id=e.turn_id AND r.session_id=e.session_id
                     WHERE r.id=?1 ORDER BY e.id",
                ).map_err(db_error)?;
                let mut rows = stmt.query([&id]).map_err(db_error)?;
                while let Some(row) = rows.next().map_err(db_error)? {
                    let span: String = row.get(0).map_err(db_error)?;
                    if row.get::<_, Option<bool>>(2).map_err(db_error)? == Some(true) {
                        spans.push(span.clone());
                    }
                    if let Some(raw) = row.get::<_, Option<String>>(1).map_err(db_error)? {
                        texts.insert(span, run_event_blobs::put(&tx, &id, raw.as_bytes())?);
                    }
                }
            }
            let writer = Writer::new(&tx, &id, now_utc_ms())?
                .ok_or_else(|| invalid_transition("Missing import authority"))?;
            let snapshot = json!(state);
            let payload = json!({
                "engine": state.engine, "state": state.state, "steps": steps, "spans": spans,
                "outputs": outputs, "texts": texts,
                "inputs": snapshot["standard"]["snapshot"].as_array().map_or(0, Vec::len),
                "source": if state.graph.is_some() { "progress.v1" } else { "journal.v1" },
                "source_sha256": digest(&json!([snapshot, outputs, texts])),
            });
            state.seq = writer.append(Kind::RunImported, payload, Some("w10:import"))?;
            writer.append(Kind::Snapshot, json!(state), Some("w10:snapshot"))?;
            tx.commit().map_err(db_error)
        }).await
    }

    /// Read the legacy step outputs from one database snapshot. No checkpoint
    /// is expected until the scheduler has committed its first step.
    pub async fn legacy_run_outputs(&self, run_id: &str) -> Result<LegacyRunOutputs, AppError> {
        let run_id = run_id.to_owned();
        self.read(move |conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT seq, output_json -> '_runtime', json_extract(output_json, '$.diff')
                 FROM orchestration_steps WHERE run_id=?1 ORDER BY seq",
                )
                .map_err(db_error)?;
            let mut rows = stmt.query([run_id]).map_err(db_error)?;
            let mut outputs = LegacyRunOutputs::default();
            while let Some(row) = rows.next().map_err(db_error)? {
                let seq = row.get::<_, u32>(0).map_err(db_error)? as usize;
                if seq == 1 {
                    outputs.journal = row.get(1).map_err(db_error)?;
                }
                if let Some(diff) = row.get::<_, Option<String>>(2).map_err(db_error)? {
                    outputs.diffs.insert(seq, diff);
                }
            }
            Ok(outputs)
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

    pub(crate) async fn run_workflow(&self, run_id: &str) -> Result<WorkflowCheckpoint, AppError> {
        let run_id = run_id.to_owned();
        self.read(move |conn| run_workflow(conn, &run_id)).await
    }

    /// Tightening the fence must work even for a worker holding an old run
    /// revision. Merge only the marker into the *current* durable projection.
    pub(crate) async fn fence_workflow_cleanup(
        &self,
        run: &str,
        fence: CleanupFence,
    ) -> Result<Option<u64>, AppError> {
        let run = run.to_owned();
        self.write(move |conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db_error)?;
            let (rev, blocked, state): (u64, bool, OrchestrationState) = tx.query_row(
                "SELECT rev, COALESCE(json_type(pins_json,'$.workflowProgress.cleanup_blocked'),'null')<>'null', state
                 FROM orchestration_runs WHERE id=?1 AND json_type(pins_json,'$.workflowProgress')='object'",
                [&run], |r| Ok((read_count(r, 0)?, r.get(1)?, read_tag(r, 2)?)),
            ).map_err(db_error)?;
            let owned = matches!(fence, CleanupFence::Shutdown) && !blocked;
            let (marker, patch) = match fence {
                CleanupFence::Shutdown => ((!blocked).then(|| invalid_transition("Shutdown process tree cleanup is unconfirmed")), RunPatch::default()),
                CleanupFence::Failed(error) => {
                    // A live run can pause only with a resume_state. Preserve
                    // an existing pause (or terminal state) instead of rewriting it.
                    let pause = matches!(state, OrchestrationState::Planning | OrchestrationState::AssignTasks
                        | OrchestrationState::Execution | OrchestrationState::Reporting);
                    let patch = RunPatch {
                        state: pause.then_some(OrchestrationState::AwaitingDecision),
                        resume_state: pause.then_some(Some(state)),
                        error_code: Some(Some(error.code)),
                        error_message: Some(Some(format!("Workflow blocked: process tree cleanup failed: {}", error.message))),
                        ..RunPatch::default()
                    };
                    audit_logs::insert(&tx, audit_logs::AuditEntry {
                        actor: "orchestrator".into(), action: "workflow_cleanup_failed".into(),
                        subject_type: Some("run".into()), subject_id: Some(run.clone()),
                        payload: Some(json!({"code":error.code})),
                    })?;
                    (Some(error), patch)
                }
            };
            let now = now_utc_ms();
            let writer = Writer::new(&tx, &run, now)?;
            let progress = writer.as_ref().map(Writer::read_progress).transpose()?.flatten();
            let current = patch_run(&tx, &run, rev, patch, &[], now)?;
            if let Some(marker) = marker {
                let changed = tx.execute("UPDATE orchestration_runs SET pins_json=json_set(pins_json,'$.workflowProgress.cleanup_blocked',json(?2)) WHERE id=?1",
                    params![run, encode_json(&marker)?]).map_err(db_error)?;
                if changed != 1 {
                    return Err(invalid_transition("Workflow cleanup fence was not stored"));
                }
            }
            if let Some(writer) = writer {
                writer.record_progress(progress)?;
                writer.state_change(state)?;
                writer.checkpoint(false)?;
            }
            tx.commit().map_err(db_error)?;
            Ok(owned.then_some(current.view.rev))
        }).await
    }

    pub(crate) async fn confirm_shutdown_cleanup(
        &self,
        run: &str,
        reservation: u64,
    ) -> Result<(), AppError> {
        let run = run.to_owned();
        self.write(move |conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db_error)?;
            let now = now_utc_ms();
            let writer = Writer::new(&tx, &run, now)?;
            let progress = writer.as_ref().map(Writer::read_progress).transpose()?.flatten();
            // A competing fence always advances rev, even when it preserved an
            // existing marker. No other owner's guard can be cleared here.
            let changed = tx.execute("UPDATE orchestration_runs SET
                pins_json=json_remove(pins_json,'$.workflowProgress.cleanup_blocked'), rev=rev+1, updated_at=?3
                WHERE id=?1 AND rev=?2 AND json_type(pins_json,'$.workflowProgress.cleanup_blocked')='object'",
                params![run, i64::try_from(reservation).ok(), now]).map_err(db_error)?;
            if changed != 1 {
                return Err(invalid_transition("Shutdown cleanup reservation changed"));
            }
            if let Some(writer) = writer {
                writer.record_progress(progress)?;
                writer.checkpoint(false)?;
            }
            tx.commit().map_err(db_error)?;
            Ok(())
        }).await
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

fn run_workflow(conn: &Connection, run_id: &str) -> Result<WorkflowCheckpoint, AppError> {
    conn.query_row(
        "SELECT json_extract(pins_json, '$.workflow'), json_extract(pins_json, '$.workflowProgress'),
                json_extract(pins_json, '$.verificationPolicy'), json_extract(pins_json,'$.raceSchedule')
         FROM orchestration_runs WHERE id = ?1",
        [run_id],
        |row| Ok(WorkflowCheckpoint {
            template: read_optional_json(row, 0)?,
            progress: read_optional_json(row, 1)?,
            verification: read_optional_tag(row, 2)?,
            race_schedule:read_optional_json(row,3)?,
        }),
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
    view.queued_decision_count = conn
        .query_row(
            "SELECT count(*) FROM decisions WHERE run_id=?1 AND queued=1",
            [run_id],
            |row| row.get(0),
        )
        .map_err(db_error)?;
    view.reviews = reviews::for_run(conn, run_id).map_err(db_error)?;
    if let Some(mut budget) = crate::orchestrator::budget::load(conn, run_id)? {
        budget.observe(budget.turn_spend(conn, run_id)?, 0);
        let mut summary = budget.summary();
        if let Some(card) = view.decisions.iter().find(|d| {
            d.kind == crate::ipc::dto::DecisionKind::BudgetExceeded
                && d.state == crate::ipc::dto::DecisionState::Pending
        }) {
            if let Ok(dims) = crate::orchestrator::budget::frozen_dims(&card.context) {
                summary.exceeded_dims = dims;
            }
            if let Ok(context) = serde_json::from_str::<Value>(&card.context) {
                summary.used.cost_unknown |= context["used"]["costUnknown"] == true;
            }
        }
        view.budget_v2 = Some(summary);
    }
    Ok(view)
}

fn patch_run(
    conn: &Connection,
    id: &str,
    expected_rev: u64,
    mut patch: RunPatch,
    decisions: &[DecisionWrite],
    now: i64,
) -> Result<RunRecord, AppError> {
    // Do not persist the display projection when reusing a decoded route.
    for entry in patch.route.iter_mut().flatten() {
        if !entry.adjustments.is_empty() {
            entry.adjustment = None;
        }
    }
    let triage = patch.triage.as_ref().and_then(Option::as_ref);
    // Only a guarded decision can change an established limit.
    if patch.budget.is_some() {
        return Err(invalid_transition("Budget change requires a decision"));
    }
    // At most one card is pending. The batch settles it after writing the run,
    // cards and steps, so don't let that card keep this transition paused.
    let pending: Option<(String, Option<String>, Option<String>)> = conn
        .query_row(
            "SELECT id, step_id, task_card_id FROM decisions WHERE run_id=?1 AND state='pending'
            AND (kind='budget_exceeded' OR (kind='app_restarted' AND EXISTS(
                SELECT 1 FROM decisions WHERE run_id=?1 AND state='resolved'
                AND kind='budget_exceeded' AND choice IN ('raise_budget','unlimited_this_run','switch_seat'))))",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(db_error)?;
    let waiting = pending.is_some_and(|(pending_id, step_id, card_id)| {
        !decisions.iter().any(|decision| match decision {
            DecisionWrite::Insert(_) => false,
            DecisionWrite::Resolve { id, .. } | DecisionWrite::Supersede { id, .. } => {
                id == &pending_id
            }
            DecisionWrite::SupersedeObsolete { step_ids, card_ids } => {
                step_id.as_ref().is_some_and(|id| step_ids.contains(id))
                    || card_id.as_ref().is_some_and(|id| card_ids.contains(id))
            }
        })
    });
    if waiting
        && patch.state.is_some_and(|s| {
            !matches!(
                s,
                OrchestrationState::Cancelled | OrchestrationState::AwaitingDecision
            )
        })
    {
        patch.resume_state = Some(patch.state.filter(|s| {
            !matches!(
                s,
                OrchestrationState::Completed | OrchestrationState::Failed
            )
        }));
        if patch.resume_state == Some(None) {
            conn.execute(
                "UPDATE orchestration_runs SET pins_json=json_set(pins_json,
                '$.budget_terminal',?2) WHERE id=?1",
                params![id, patch.state.map(encode_tag).transpose()?],
            )
            .map_err(db_error)?;
            patch.resume_state = None;
        }
        patch.state = Some(OrchestrationState::AwaitingDecision);
    }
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
             external_approval_only = (external_approval_only OR :external_approval_only),
             error_message = CASE WHEN :set_error_message THEN :error_message ELSE error_message END,
             isolation_json = COALESCE(:isolation, isolation_json),
             smdp_json = CASE WHEN :set_smdp THEN :smdp ELSE smdp_json END,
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
            ":external_approval_only": patch.external_approval_only,
            ":set_error_message": patch.error_message.is_some(),
            ":error_message": patch.error_message.flatten(),
            ":isolation": patch.isolation.as_ref().map(encode_json).transpose()?,
            ":set_smdp": patch.smdp.is_some(),
            ":smdp": patch.smdp.as_ref().and_then(Option::as_ref).map(encode_json).transpose()?,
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
    let mut route: Vec<RouteEntryView> = read_json(row, 13)?;
    for entry in &mut route {
        entry.project_legacy_adjustment();
    }
    let route_adjustments = route
        .iter()
        .flat_map(|entry| entry.adjustments.iter().cloned())
        .collect();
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
            isolation: Some(read_json(row, 26)?),
            smdp: read_optional_json(row, 27)?,
            smdp_event: None,
            verify_profile_id: row.get(28)?,
            triage,
            route,
            route_adjustments,
            review: read_json(row, 15)?,
            aliases_revision: row.get(16)?,
            summary_span_id: row.get(17)?,
            replan_count: row.get(18)?,
            created_at: row.get(19)?,
            updated_at: row.get(20)?,
            ended_at: row.get(21)?,
            error_code: super::spans::read_error_code(row, 22)?,
            error_message: row.get(23)?,
            rev: read_count(row, 24)?,
            steps: vec![],
            task_cards: vec![],
            reviews: vec![],
            decisions: vec![],
            queued_decision_count: 0,
            budget_v2: None,
        },
    })
}

pub(super) fn write_cards(
    tx: &Transaction<'_>,
    run: &str,
    cards: Vec<CardWrite>,
    now: i64,
) -> Result<(), AppError> {
    let writer = Writer::new(tx, run, now)?;
    let mut starting = Vec::new();
    if writer.is_some() {
        for card in cards
            .iter()
            .filter(|c| c.verify_state == Some(crate::ipc::dto::VerifyState::Running))
        {
            let Some(round) = card.verify_round else {
                continue;
            };
            if !tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM task_cards WHERE id=?1 AND verify_state='running'
                 AND attempts=?2 AND verify_round=?3)",
                    params![card.id, card.attempts, round],
                    |row| row.get::<_, bool>(0),
                )
                .map_err(db_error)?
            {
                starting.push(json!({"card":card.id,"attempt":card.attempts,"round":round}));
            }
        }
    }
    task_cards::write(tx, run, cards, now)?;
    if let Some(writer) = writer {
        for payload in starting {
            writer.append(Kind::VerifyStarted, payload, None)?;
        }
    }
    Ok(())
}

pub(super) fn write_steps(
    conn: &Transaction<'_>,
    run_id: &str,
    steps: Vec<StepWrite>,
    now: i64,
) -> Result<(), AppError> {
    let writer = Writer::new(conn, run_id, now)?;
    let mut stmt = conn.prepare_cached(
        "INSERT INTO orchestration_steps (id, run_id, seq, phase, kind, role, round, attempt,
             task_card_id, subject_step_id, span_id, state, output_json, output_error,
             created_at, started_at, ended_at, slot)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, COALESCE(?18, ?19))
         ON CONFLICT (id) DO UPDATE SET span_id = excluded.span_id,
             state = CASE WHEN orchestration_steps.state='pending' AND excluded.state='running'
                            AND orchestration_steps.span_id=excluded.span_id
                            AND EXISTS(SELECT 1 FROM execution_spans e WHERE e.id=excluded.span_id
                                       AND e.state='interrupted' AND e.dispatched_at IS NULL)
                         THEN 'pending' ELSE excluded.state END,
             output_json = CASE WHEN json_type(excluded.output_json, '$.workflowNodeId') = 'text'
                                   THEN json_patch(COALESCE(orchestration_steps.output_json, '{}'), excluded.output_json)
                                   ELSE excluded.output_json END,
             output_error = excluded.output_error,
             slot = COALESCE(?18, orchestration_steps.slot, excluded.slot),
             started_at = excluded.started_at, ended_at = excluded.ended_at
         WHERE orchestration_steps.run_id = excluded.run_id AND orchestration_steps.seq = excluded.seq",
    ).map_err(db_error)?;
    for write in steps {
        let step = write.step;
        let old = if writer.is_some() {
            conn.query_row(
                "SELECT state, span_id FROM orchestration_steps WHERE id=?1",
                [&step.id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
            )
            .optional()
            .map_err(db_error)?
        } else {
            None
        };
        let mut output = write.output_json.or_else(|| {
            step.output_summary
                .map(|summary| json!({ "summary": summary }))
        });
        if let Some(node) = &step.workflow_node_id {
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
                crate::storage::lane::lane_code(
                    step.slot
                        .unwrap_or_else(|| crate::ipc::dto::slot_for_step(step.kind))
                ),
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
                step.slot.map(encode_tag).transpose()?,
                encode_tag(crate::ipc::dto::slot_for_step(step.kind))?,
            ])
            .map_err(db_error)?;
        require_changed(changed, "Step in this run")?;
        if let Some(span_id) = &step.span_id {
            conn.execute(
                "UPDATE execution_spans SET slot = (SELECT slot FROM orchestration_steps WHERE id = ?2),
                    role = (SELECT role FROM orchestration_steps WHERE id = ?2)
                 WHERE id = ?1",
                params![span_id, step.id],
            ).map_err(db_error)?;
        }
        if let Some(writer) = &writer {
            let stored: String = conn
                .query_row(
                    "SELECT state FROM orchestration_steps WHERE id=?1",
                    [&step.id],
                    |row| row.get(0),
                )
                .map_err(db_error)?;
            if old
                .as_ref()
                .is_none_or(|(state, span)| *state != stored || *span != step.span_id)
            {
                let kind = match stored.as_str() {
                    "pending" | "running" => Kind::StepQueued,
                    "done" => Kind::StepCompleted,
                    "failed" => Kind::StepFailed,
                    _ => Kind::StepChanged,
                };
                writer.append(
                    kind,
                    json!({
                        "step":step.id, "node":step.workflow_node_id, "span":step.span_id,
                        "seq":step.seq, "attempt":step.attempt, "state":stored,
                    }),
                    None,
                )?;
                if kind == Kind::StepCompleted && step.kind == crate::ipc::dto::StepKind::Execution
                {
                    let (count, sha): (i64, Option<String>) = conn.query_row(
                        "SELECT (SELECT count(*) FROM sandbox_outputs WHERE run_id=?1 AND step_id=?2),
                                (SELECT harvest_sha FROM card_worktrees
                                 WHERE run_id=?1 AND task_card_id=?3 AND attempt=?4)",
                        params![run_id,step.id,step.task_card_id,step.attempt],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    ).map_err(db_error)?;
                    if count != 0 || sha.is_some() {
                        writer.append(
                            Kind::HarvestRecorded,
                            json!({
                                "step":step.id,"card":step.task_card_id,"attempt":step.attempt,
                                "count":count,"harvestSha":sha,
                            }),
                            None,
                        )?;
                    }
                }
            }
        }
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
            slot: read_optional_tag(row, 17)?,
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
