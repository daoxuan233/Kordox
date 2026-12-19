use arr_cnp::node::{SandboxRequest, WireNetNeed};
use arr_kernel_api::sandbox::{FsStrength, NetEnforce, NetNeed, SandboxCaps, SandboxKind};
use arr_types::execution::{Classification, FailureClass, ProviderFailure};
use rusqlite::{params, Connection, OptionalExtension, Row, Transaction, TransactionBehavior};
use serde_json::json;

use crate::{
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ids::new_id,
    ipc::dto::{Effort, ParserCapabilities, Role, RunnerKind, SpanState, SpanView, StepRef},
    orchestrator::{
        budget::LaunchAdmission,
        events::{capacity, digest, event_payload, run_for_span, Kind, Writer},
    },
    storage::{db::db_error, Storage},
};

use super::quota_cooldowns::{self, QuotaCooldown};
use super::{
    encode_json, encode_tag, invalid_text, not_found, read_count, read_json, read_optional_tag,
    read_tag, require_changed,
};
use super::{sessions::recompute_status, span_usage, transcripts::hash_stdout};

pub(crate) enum Admission {
    Admitted,
    Weak,
    AwaitingSandbox,
    AwaitingBudget { reason: &'static str },
    AwaitingCapacity,
}

pub(crate) enum SandboxGate {
    Native,
    Ticket(arr_kernel_api::sandbox::SandboxTicket),
    Remote(Box<RemoteSandboxTicket>),
    Unavailable,
}

fn ticket_summary(raw: &str) -> serde_json::Value {
    use sha2::{Digest, Sha256};
    if let Ok(mut registration) = serde_json::from_str::<serde_json::Value>(raw) {
        if registration["remote"].is_object() {
            if let Some(fields) = registration.as_object_mut() {
                fields.remove("phase");
            }
            let mut summary = json!({
                "strength": if registration["fs"] == "strong" { "Strong" } else { "Standard" },
                "ticketSha256": hex::encode(Sha256::digest(registration.to_string())),
            });
            summary["nodeId"] = registration["remote"]["node_id"].clone();
            summary["jobId"] = registration["remote"]["job_id"].clone();
            return summary;
        }
    }
    let strength = serde_json::from_str::<serde_json::Value>(raw)
        .ok()
        .map(|v| match v["fs"].as_str() {
            Some("strong") => "Strong",
            Some("standard") => "Standard",
            _ => "Weak",
        })
        .unwrap_or("Weak");
    json!({"strength":strength,"ticketSha256":hex::encode(Sha256::digest(raw))})
}

impl From<LaunchAdmission> for Admission {
    fn from(value: LaunchAdmission) -> Self {
        match value {
            LaunchAdmission::Admitted => Self::Admitted,
            LaunchAdmission::AwaitingBudget => Self::AwaitingBudget { reason: "budget" },
        }
    }
}

pub(super) const SELECT: &str = "
    SELECT e.id, e.session_id, e.turn_id, e.parent_span_id, e.role, e.provider, e.executable,
           e.model_alias, e.cli_model, e.effort, e.exec_node, e.runner, e.state, e.queued_at,
           e.started_at, e.ended_at, e.exit_code, e.error_code, e.error_message, e.final_text,
           e.transcript_lines, e.transcript_sha256, e.parser_caps_json, e.remote_job_id,
           e.remote_state, e.rev, e.aliases_revision, e.dispatched_at, e.last_heartbeat, e.pid,
           u.span_id, u.tokens_in, u.tokens_out, u.tokens_cached, u.source_seq, u.occurred_at,
           os.id, os.run_id, os.phase, os.kind, os.round, os.attempt, c.card_key, e.slot, e.seat_json,
           e.external_approval_only, e.sandbox_json
    FROM execution_spans e
    LEFT JOIN span_usage u ON u.span_id = e.id
    LEFT JOIN orchestration_steps os ON os.span_id = e.id
    LEFT JOIN task_cards c ON c.id = os.task_card_id";

pub struct NewSpan {
    pub turn_id: String,
    pub parent_span_id: Option<String>,
    pub role: Role,
    pub slot: Option<crate::ipc::dto::Slot>,
    pub seat: Option<serde_json::Value>,
    pub provider: String,
    pub executable: String,
    pub model_alias: String,
    pub cli_model: String,
    pub effort: Effort,
    pub exec_node: String,
    pub runner: RunnerKind,
    pub aliases_revision: String,
    pub parser_caps: ParserCapabilities,
}

#[derive(Clone)]
pub struct SpanRecord {
    pub view: SpanView,
    pub(crate) external_approval_only: bool,
    pub aliases_revision: String,
    pub dispatched_at: Option<i64>,
    pub last_heartbeat: Option<i64>,
    pub pid: Option<u32>,
}

pub struct SpanCompletion {
    pub state: SpanState,
    pub exit_code: Option<i32>,
    pub error_code: Option<ErrorCode>,
    pub external_approval_only: bool,
    pub error_message: Option<String>,
    pub final_text: Option<String>,
}

pub struct SpanUsage {
    pub input: Option<u64>,
    pub output: Option<u64>,
    pub cached: Option<u64>,
    pub source_seq: u64,
    pub occurred_at: i64,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionBinding {
    pub device_id: String,
    pub driver_id: String,
    pub quota_scope: String,
    pub state_dir: String,
}

impl SessionBinding {
    pub fn canonical(&self) -> Result<String, AppError> {
        let mut value = json!(self);
        value.sort_all_objects();
        encode_json(&value)
    }
}

/// Previously committed facts only. The current seat still has to authorize reuse.
#[derive(Clone, PartialEq, Eq)]
pub struct InterruptedSession {
    pub(crate) step_id: String,
    pub(crate) span_id: String,
    pub(crate) session_ref: String,
    pub(crate) binding: String,
    pub(crate) worktree: Option<std::path::PathBuf>,
    pub(crate) checkpoint: Option<String>,
    pub(crate) automatic: bool,
}

impl Storage {
    /// Only the last interruption followed by an explicit Resume is evidence.
    /// Legacy proposal retries reuse their step id; the other hosts allocate a
    /// fresh row. Never guess between concurrent pending steps.
    pub async fn interrupted_session(
        &self,
        turn: String,
        target: Option<String>,
    ) -> Result<Option<InterruptedSession>, AppError> {
        self.read(move |conn| interrupted_session(conn, &turn, target.as_deref(), false))
            .await
    }

    pub(crate) async fn automatic_session(
        &self,
        turn: String,
        target: String,
    ) -> Result<Option<InterruptedSession>, AppError> {
        self.read(move |conn| interrupted_session(conn, &turn, Some(&target), true))
            .await
    }
}

fn interrupted_session(
    conn: &Connection,
    turn: &str,
    target: Option<&str>,
    automatic: bool,
) -> Result<Option<InterruptedSession>, AppError> {
    let mut query = conn.prepare(
                "WITH pending AS (
                    SELECT s.* FROM orchestration_steps s JOIN orchestration_runs r ON r.id=s.run_id
                    WHERE r.turn_id=?1 AND (?2 IS NULL OR s.id=?2)
                      AND (s.state='pending' OR (?3 AND s.state='running'))
                      AND (NOT ?3 OR (r.state='awaiting_decision' AND r.ended_at IS NULL
                                      AND NOT r.external_approval_only))
                 )
                 SELECT p.run_id,p.id,s.id,e.id,e.cli_session_ref,e.cli_session_binding_json,w.path,w.id
                 FROM pending p JOIN orchestration_steps s ON s.run_id=p.run_id
                 JOIN run_events i ON i.run_id=p.run_id AND i.kind='run.interrupted'
                 JOIN json_each(i.payload_json,'$.running') b ON b.key=s.id
                 JOIN execution_spans e ON e.id=b.value AND e.turn_id=?1
                 LEFT JOIN card_worktrees w ON w.run_id=s.run_id AND w.task_card_id=s.task_card_id AND w.attempt=s.attempt
                 WHERE (SELECT count(*) FROM pending)=1 AND i.schema_version=1
                   AND i.seq=(SELECT max(seq) FROM run_events WHERE run_id=p.run_id AND kind='run.interrupted')
                   AND ((?3 AND s.id=p.id AND NOT e.external_approval_only
                        AND EXISTS (SELECT 1 FROM decisions d WHERE d.run_id=p.run_id
                            AND d.kind='app_restarted' AND d.state='pending' AND d.created_at>=i.created_at))
                        OR (NOT ?3 AND EXISTS (SELECT 1 FROM decisions d
                            WHERE d.run_id=p.run_id AND d.kind='app_restarted'
                            AND d.state='resolved' AND d.choice='resume' AND d.resolved_at>=i.created_at)))
                   AND e.runner='local' AND e.state='interrupted' AND e.error_code='APP_RESTARTED'
                   AND e.started_at IS NOT NULL AND e.dispatched_at IS NOT NULL
                   AND e.cli_session_ref<>'' AND e.cli_session_binding_json IS NOT NULL
                   AND (p.span_id IS NULL OR p.span_id=e.id)
                   AND (s.id=p.id OR (s.span_id=e.id AND s.state IN ('failed','cancelled') AND s.seq<p.seq
                        AND s.kind=p.kind AND s.role=p.role AND s.task_card_id IS p.task_card_id
                        AND s.subject_step_id IS p.subject_step_id
                        AND json_extract(s.output_json,'$.workflowNodeId') IS json_extract(p.output_json,'$.workflowNodeId')
                        AND (json_extract(s.output_json,'$.workflowNodeId') IS NOT NULL OR
                             (s.round=p.round AND s.kind<>'proposal'))))
                   AND NOT EXISTS(SELECT 1 FROM orchestration_steps n WHERE n.run_id=p.run_id
                        AND n.seq>s.seq AND n.seq<p.seq AND n.kind=s.kind AND n.role=s.role
                        AND n.task_card_id IS s.task_card_id
                        AND json_extract(n.output_json,'$.workflowNodeId') IS json_extract(s.output_json,'$.workflowNodeId'))
                   AND NOT EXISTS(SELECT 1 FROM execution_spans n WHERE n.resumed_from_span_id=e.id)
                   AND (w.id IS NULL OR (w.discarded_at IS NULL AND w.state<>'discarded' AND w.device_id='local'))
                 LIMIT 2",
            ).map_err(db_error)?;
    let mut rows = query
        .query(params![turn, target, automatic])
        .map_err(db_error)?;
    let Some(row) = rows.next().map_err(db_error)? else {
        return Ok(None);
    };
    let run: String = row.get(0).map_err(db_error)?;
    let old: String = row.get(2).map_err(db_error)?;
    let tree: Option<String> = row.get(7).map_err(db_error)?;
    let mut session = InterruptedSession {
        step_id: row.get(1).map_err(db_error)?,
        span_id: row.get(3).map_err(db_error)?,
        session_ref: row.get(4).map_err(db_error)?,
        binding: row.get(5).map_err(db_error)?,
        worktree: row
            .get::<_, Option<String>>(6)
            .map_err(db_error)?
            .map(Into::into),
        checkpoint: None,
        automatic,
    };
    if rows.next().map_err(db_error)?.is_some() {
        return Ok(None);
    }
    let mut checkpoints = conn.prepare(
                "SELECT seq FROM run_events WHERE run_id=?1 AND kind='step.checkpointed' ORDER BY seq DESC"
            ).map_err(db_error)?;
    let seqs = checkpoints
        .query_map([&run], |r| r.get::<_, i64>(0))
        .map_err(db_error)?;
    for seq in seqs {
        let Some(event) =
            super::run_events::list_after(conn, &run, seq.map_err(db_error)? - 1, 1)?.pop()
        else {
            return Ok(None);
        };
        let payload = event_payload(conn, &event)?;
        let step = payload["step_id"]
            .as_str()
            .or_else(|| payload["step"].as_str())
            .or_else(|| payload["stepId"].as_str());
        let span = payload["span_id"]
            .as_str()
            .or_else(|| payload["span"].as_str());
        let worktree = payload["worktree"]
            .as_str()
            .or_else(|| payload["worktree_id"].as_str());
        let matches_step = step == Some(&old) || span == Some(&session.span_id);
        if step.is_none() && span.is_none() && worktree.is_none() {
            return Ok(None);
        }
        if matches_step || (worktree.is_some() && worktree == tree.as_deref()) {
            if worktree.is_some() && worktree != tree.as_deref() {
                return Ok(None);
            }
            let Some(sha) = payload["harvest_sha"]
                .as_str()
                .or_else(|| payload["harvestSha"].as_str())
            else {
                return Ok(None);
            };
            session.checkpoint = Some(sha.into());
            break;
        }
    }
    Ok(Some(session))
}

impl Storage {
    pub async fn bind_span_session(
        &self,
        span_id: &str,
        session_ref: Option<&str>,
        binding: &SessionBinding,
    ) -> Result<bool, AppError> {
        let Some(session_ref) = session_ref.filter(|id| !id.trim().is_empty()) else {
            return Ok(false);
        };
        let (id, session_ref) = (span_id.to_owned(), session_ref.to_owned());
        let encoded = binding.canonical()?;
        let binding = json!(binding);
        self.write(move |conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(db_error)?;
            let count = tx
                .execute(
                    "UPDATE execution_spans SET cli_session_ref=?2, cli_session_binding_json=?3
                 WHERE id=?1 AND cli_session_ref IS NULL",
                    params![id, session_ref, encoded],
                )
                .map_err(db_error)?;
            if count == 0 {
                tracing::warn!(span = %id, "Ignoring duplicate or missing span session");
                return Ok(false);
            }
            let run = run_for_span(&tx, &id)?;
            if let Some(writer) = span_writer(&tx, run.as_deref(), now_utc_ms())? {
                let source: Option<String> = tx
                    .query_row(
                        "SELECT resumed_from_span_id FROM execution_spans WHERE id=?1",
                        [&id],
                        |r| r.get(0),
                    )
                    .map_err(db_error)?;
                let mut payload = json!({"span_id":id,"session_ref":session_ref,"binding":binding});
                if let Some(source) = source {
                    payload["resumed_from_span_id"] = json!(source);
                }
                writer.append(
                    Kind::StepSessionBound,
                    payload,
                    Some(&format!("session:{id}")),
                )?;
                writer.checkpoint(false)?;
            }
            tx.commit().map_err(db_error)?;
            Ok(true)
        })
        .await
    }

    /// The source is part of the INSERT, never an independently mutable link.
    pub async fn create_resumed_span(
        &self,
        span: NewSpan,
        candidate: &InterruptedSession,
    ) -> Result<SpanRecord, AppError> {
        let candidate = candidate.clone();
        self.write(move |conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db_error)?;
            if interrupted_session(&tx, &span.turn_id, Some(&candidate.step_id), candidate.automatic)?.as_ref()!=Some(&candidate) {
                return Err(AppError::new(ErrorCode::RunNotActive,"Interrupted step changed before dispatch"));
            }
            let source = candidate.span_id;
            let now = now_utc_ms();
            let id = new_id();
            let changed = tx.execute(
                "INSERT INTO execution_spans
                    (id, session_id, turn_id, parent_span_id, role, provider, executable,
                     model_alias, cli_model, effort, exec_node, runner, aliases_revision,
                     parser_caps_json, state, queued_at, slot, seat_json, resumed_from_span_id)
                 SELECT ?1, session_id, turn_id, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10,
                        ?11, ?12, ?13, 'queued', ?14, ?15, ?16, id FROM execution_spans
                 WHERE id=?17 AND turn_id=?2 AND executable=?6 AND runner='local' AND ?11='local'
                   AND state='interrupted' AND error_code='APP_RESTARTED' AND started_at IS NOT NULL
                   AND dispatched_at IS NOT NULL AND cli_session_ref<>'' AND cli_session_binding_json IS NOT NULL",
                params![id, span.turn_id, span.parent_span_id, encode_tag(span.role)?, span.provider,
                    span.executable, span.model_alias, span.cli_model, encode_tag(span.effort)?,
                    span.exec_node, encode_tag(span.runner)?, span.aliases_revision,
                    encode_json(&span.parser_caps)?, now, span.slot.map(encode_tag).transpose()?,
                    span.seat.as_ref().map(encode_json).transpose()?, source],
            ).map_err(db_error)?;
            require_changed(changed, "Interrupted span")?;
            let record = fetch(&tx, &id)?;
            recompute_status(&tx, &record.view.session_id, now).map_err(db_error)?;
            record_span(&tx, &id, Kind::StepQueued, now, json!({"state":"queued","resumed_from_span_id":source}))?;
            tx.commit().map_err(db_error)?;
            Ok(record)
        }).await
    }
}

impl Storage {
    pub async fn create_span(&self, span: NewSpan) -> Result<SpanRecord, AppError> {
        self.write(move |conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(db_error)?;
            let now = now_utc_ms();
            let id = new_id();
            let changed = tx
                .execute(
                    "INSERT INTO execution_spans
                        (id, session_id, turn_id, parent_span_id, role, provider, executable,
                         model_alias, cli_model, effort, exec_node, runner, aliases_revision,
                         parser_caps_json, state, queued_at, slot, seat_json)
                     SELECT ?1, t.session_id, t.id, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10,
                            ?11, ?12, ?13, 'queued', ?14, ?15, ?16 FROM turns t WHERE t.id = ?2",
                    params![
                        id,
                        span.turn_id,
                        span.parent_span_id,
                        encode_tag(span.role)?,
                        span.provider,
                        span.executable,
                        span.model_alias,
                        span.cli_model,
                        encode_tag(span.effort)?,
                        span.exec_node,
                        encode_tag(span.runner)?,
                        span.aliases_revision,
                        encode_json(&span.parser_caps)?,
                        now,
                        span.slot.map(encode_tag).transpose()?,
                        span.seat.as_ref().map(encode_json).transpose()?,
                    ],
                )
                .map_err(db_error)?;
            require_changed(changed, "Turn")?;
            let record = fetch(&tx, &id)?;
            recompute_status(&tx, &record.view.session_id, now).map_err(db_error)?;
            record_span(&tx, &id, Kind::StepQueued, now, json!({"state":"queued"}))?;
            tx.commit().map_err(db_error)?;
            Ok(record)
        })
        .await
    }

    pub async fn get_span(&self, id: &str) -> Result<Option<SpanRecord>, AppError> {
        let id = id.to_owned();
        self.read(move |conn| find(conn, &id).map_err(db_error))
            .await
    }

    pub async fn list_spans(&self, session_id: &str) -> Result<Vec<SpanRecord>, AppError> {
        let session_id = session_id.to_owned();
        self.read(move |conn| list_for_session(conn, &session_id).map_err(db_error))
            .await
    }

    pub async fn count_active_spans(&self, executable: Option<&str>) -> Result<u32, AppError> {
        let executable = executable.map(str::to_owned);
        self.read(move |conn| {
            conn.query_row(
                "SELECT count(*) FROM execution_spans
                 WHERE state IN ('queued', 'running', 'waiting_user')
                   AND (?1 IS NULL OR executable = ?1)",
                [executable],
                |row| row.get(0),
            )
            .map_err(db_error)
        })
        .await
    }

    pub async fn set_span_remote(
        &self,
        span_id: &str,
        task_id: &str,
        state: Option<&str>,
    ) -> Result<(), AppError> {
        if task_id.is_empty() {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "Remote job ID is empty",
            ));
        }
        let (span_id, task_id, state) = (
            span_id.to_owned(),
            task_id.to_owned(),
            state.map(str::to_owned),
        );
        self.write(move |conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(db_error)?;
            let run = run_for_span(&tx, &span_id)?;
            let writer = span_writer(&tx, run.as_deref(), now_utc_ms())?;
            let mut payload = json!({"span":span_id,"task":task_id,"state":state});
            let key = if writer.is_some() {
                let attempt: Option<u32> = tx
                    .query_row(
                        "SELECT attempt FROM orchestration_steps WHERE span_id=?1",
                        [&span_id],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(db_error)?;
                Some(format!("cnp:{task_id}:{}", attempt.unwrap_or(1)))
            } else {
                None
            };
            if let Some((run, key)) = run.as_deref().zip(key.as_deref()) {
                let fp = digest(&payload);
                if let Some(event) = super::run_events::by_idempotency(&tx, run, key)? {
                    if event.kind != Kind::StepRemote.as_str()
                        || event_payload(&tx, &event)?["fp"] != fp
                    {
                        return Err(crate::approval::service::conflict());
                    }
                    return Ok(());
                }
                payload["fp"] = json!(fp);
            }
            let count = tx.execute(
                "UPDATE execution_spans SET remote_job_id = ?2, remote_state = ?3, rev = rev + 1
                 WHERE id = ?1",
                params![span_id, task_id, state],
            ).map_err(db_error)?;
            require_changed(count, "Span")?;
            if let Some(writer) = writer {
                writer.append(Kind::StepRemote, payload, key.as_deref())?;
                writer.checkpoint(false)?;
            }
            tx.commit().map_err(db_error)
        })
        .await
    }

    pub(crate) async fn admit_span(
        &self,
        span: &str,
        final_check: bool,
    ) -> Result<LaunchAdmission, AppError> {
        Ok(
            match self
                .admit_scoped_span(span, final_check, None, SandboxGate::Native)
                .await?
            {
                Admission::Admitted => LaunchAdmission::Admitted,
                Admission::AwaitingSandbox | Admission::Weak => return Err(crate::runner::denied()),
                Admission::AwaitingBudget { .. } | Admission::AwaitingCapacity => {
                    LaunchAdmission::AwaitingBudget
                }
            },
        )
    }

    pub(crate) async fn admit_scoped_span(
        &self,
        span: &str,
        final_check: bool,
        scope: Option<String>,
        sandbox: SandboxGate,
    ) -> Result<Admission, AppError> {
        let id = span.to_owned();
        self.write(move |c| Admission::admit_span(c, id, final_check, scope, sandbox))
            .await
    }
}

impl Admission {
    fn admit_span(
        c: &mut Connection,
        id: String,
        final_check: bool,
        scope: Option<String>,
        sandbox: SandboxGate,
    ) -> Result<Self, AppError> {
        use crate::orchestrator::budget::gate;
        let tx = c
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let now = now_utc_ms();
        let mut cleared = false;
        let mut weak = false;
        let mut registration = match &sandbox {
            SandboxGate::Ticket(ticket) if ticket.attempt == id => Some(encode_json(ticket)?),
            SandboxGate::Ticket(_) => return Err(crate::runner::denied()),
            SandboxGate::Remote(ticket)
                if final_check && !ticket.verifier && ticket.job_id == id =>
            {
                let node: String = tx
                    .query_row(
                        "SELECT exec_node FROM execution_spans WHERE id=?1",
                        [&id],
                        |row| row.get(0),
                    )
                    .map_err(db_error)?;
                if node != ticket.node_id {
                    return Err(crate::runner::denied());
                }
                Some(ticket.registration()?)
            }
            SandboxGate::Remote(_) => return Err(crate::runner::denied()),
            _ => None,
        };
        let run: Option<String> = tx.query_row(
                "SELECT r.id FROM orchestration_runs r JOIN execution_spans e ON e.turn_id=r.turn_id
                 WHERE e.id=?1", [&id], |r| r.get(0)).optional().map_err(db_error)?;
        if let Some(run) = run {
            let (step, model): (String, String) = tx.query_row(
                    "SELECT s.id,e.cli_model FROM orchestration_steps s JOIN execution_spans e ON e.id=s.span_id
                     JOIN orchestration_runs r ON s.run_id=r.id AND r.session_id=e.session_id
                     WHERE s.run_id=?1 AND e.id=?2 AND s.state='running' AND e.state='queued'
                     AND e.dispatched_at IS NULL AND r.ended_at IS NULL",
                    params![run,id], |r| Ok((r.get(0)?,r.get(1)?))).optional().map_err(db_error)?
                    .ok_or_else(|| AppError::new(ErrorCode::RunNotActive, "Step is no longer dispatchable"))?;
            let budget = gate(&tx, &run, &id, &model)?;
            let mut blocked = false;
            if final_check {
                let span = update_span(
                    &tx,
                    &id,
                    "quota_scope=COALESCE(?2,quota_scope,'unknown:'||provider)",
                    "state='queued' AND dispatched_at IS NULL",
                    params![id, scope],
                )?;
                if budget.is_none() {
                    let scope: String = tx
                        .query_row(
                            "SELECT quota_scope FROM execution_spans WHERE id=?1",
                            [&id],
                            |r| r.get(0),
                        )
                        .map_err(db_error)?;
                    cleared = quota_cooldowns::clear_probed(&tx, &scope, now)?;
                    blocked = capacity::withheld(&tx, &run, &step, &span.view, &scope, now)?;
                }
            }
            let mut withheld = false;
            if budget.is_none() && !blocked && matches!(sandbox, SandboxGate::Unavailable) {
                // A weak exception is valid only for the exact parked step, attempt
                // and seat. Removing its marker below consumes it in the W5 CAS.
                let approved:Option<String>=tx.query_row(
                    "SELECT d.id FROM orchestration_runs r JOIN json_each(r.pins_json,'$.awaiting_sandbox') m
                     JOIN decisions d ON d.run_id=r.id AND d.step_id=m.key AND d.anchor_span_id=m.value
                     JOIN orchestration_steps s ON s.id=d.step_id AND s.run_id=r.id
                     JOIN execution_spans old ON old.id=m.value JOIN execution_spans next ON next.id=?3
                     WHERE r.id=?1 AND m.key=?2 AND d.state='resolved' AND d.kind='sandbox_unavailable'
                     AND d.choice='run_weak_isolation' AND d.actor_channel='desktop'
                     AND json_extract(d.choice_json,'$.attempt')=s.attempt
                     AND json_extract(d.choice_json,'$.confirm.reason')='run_weak_isolation'
                     AND old.executable=next.executable AND old.model_alias=next.model_alias
                     AND old.exec_node=next.exec_node AND old.runner=next.runner AND next.runner='local'
                     AND old.quota_scope=next.quota_scope AND old.aliases_revision=next.aliases_revision
                     AND EXISTS (SELECT 1 FROM approval_audit a WHERE a.request_id=d.request_id
                     AND a.target_id=d.id AND a.outcome='succeeded' AND a.channel='desktop' AND a.tier='t3')",
                     params![run,step,id],|r|r.get(0)).optional().map_err(db_error)?;
                if let Some(decision) = approved {
                    registration=Some(json!({"attempt":id,"fs":"weak","net":"none","weak_isolation":true,"decision":decision}).to_string());
                    weak = true;
                } else {
                    let changed = tx
                        .execute(
                            "UPDATE orchestration_runs SET pins_json=json_patch(pins_json,
                        json_object('awaiting_sandbox',json_object(?2,?3))) WHERE id=?1
                        AND json_type(pins_json,'$.workflowProgress')='object'",
                            params![run, step, id],
                        )
                        .map_err(db_error)?;
                    if changed == 0 {
                        return Err(crate::runner::denied());
                    }
                    withheld = true;
                }
            }
            if budget.is_some() || blocked || withheld {
                let span = update_span(
                    &tx,
                    &id,
                    "state='interrupted',ended_at=?2",
                    "state='queued' AND dispatched_at IS NULL",
                    params![id, now],
                )?;
                tx.execute(
                    "UPDATE orchestration_steps SET state='pending',started_at=NULL,ended_at=NULL
                        WHERE id=?1 AND span_id=?2",
                    params![step, id],
                )
                .map_err(db_error)?;
                if final_check {
                    // No writer was launched. Snapshot the *unfenced* checkout
                    // in the same commit as its interrupted span and marker.
                    tx.execute("UPDATE card_worktrees AS w SET integrity_json=json_set(integrity_json,
                            '$.treeUnconfirmed',json('false'),'$.budgetWithdrawn',json('true')),updated_at=?2
                            WHERE state='executing' AND EXISTS (SELECT 1 FROM orchestration_steps s
                            WHERE s.id=?1 AND w.run_id=s.run_id AND w.task_card_id=s.task_card_id
                            AND w.attempt=s.attempt)", params![step,now]).map_err(db_error)?;
                }
                // A scalar subquery loses its JSON subtype. Restore it so the
                // marker contains a card object, not a quoted JSON string.
                // The sandbox requires the existing checkout fence for both
                // kinds of withdrawal. Capacity itself has its own marker.
                tx.execute("UPDATE orchestration_runs SET pins_json=json_patch(pins_json,
                        json_object('awaiting_budget',json_object(?2,json_object(
                        'step_id',?2,'span_id',?3,'awaiting_budget',json('true'),'reason',?5,'card',
                        json((SELECT json_object('id',w.id,'attempt',w.attempt,'base',w.base_sha,'path',w.path,
                          'integrity',w.integrity_json) FROM card_worktrees w JOIN orchestration_steps s
                          ON w.run_id=s.run_id AND w.task_card_id=s.task_card_id AND w.attempt=s.attempt
                          WHERE s.id=?2 AND w.state='executing')))))) WHERE id=?1 AND (?4 OR EXISTS(
                          SELECT 1 FROM card_worktrees w JOIN orchestration_steps s ON w.run_id=s.run_id
                          AND w.task_card_id=s.task_card_id AND w.attempt=s.attempt WHERE s.id=?2 AND w.state='executing'))",
                        params![run,step,id,budget.is_some(),budget]).map_err(db_error)?;
                if blocked {
                    let removals = capacity::marker_removals(&tx, &run, &step)?;
                    tx.execute("UPDATE orchestration_runs SET pins_json=json_patch(json_patch(pins_json,?4),
                            json_object('awaiting_capacity',json_object(?2,json_object('step_id',?2,'span_id',?3,
                            'decision_id',NULL)))) WHERE id=?1",params![run,step,id,removals]).map_err(db_error)?;
                }
                recompute_status(&tx, &span.view.session_id, now).map_err(db_error)?;
                let reason = if withheld {
                    "sandbox"
                } else if blocked {
                    "cooldown"
                } else {
                    budget.unwrap_or("budget")
                };
                record_span(
                    &tx,
                    &id,
                    Kind::StepWithheld,
                    now,
                    json!({"step":step,"reason":reason}),
                )?;
                tx.commit().map_err(db_error)?;
                if cleared {
                    capacity::notify();
                }
                return Ok(if withheld {
                    Admission::AwaitingSandbox
                } else if blocked {
                    Admission::AwaitingCapacity
                } else {
                    Admission::AwaitingBudget { reason }
                });
            }
            if final_check {
                tx.execute(
                    "UPDATE orchestration_runs SET pins_json=json_patch(pins_json,
                    json_object('awaiting_sandbox',json_object(?2,NULL))) WHERE id=?1
                    AND json_type(pins_json,'$.awaiting_sandbox') IS NOT NULL",
                    params![run, step],
                )
                .map_err(db_error)?;
                // Re-arm the writer fence only at the launch linearization point.
                let saved: Option<String> = tx
                    .query_row(
                        "SELECT json_extract(m.value,'$.card.id') FROM orchestration_runs r,
                         json_each(r.pins_json,'$.awaiting_budget') m WHERE r.id=?1 AND m.key=?2",
                        params![run, step],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(db_error)?
                    .flatten();
                if let Some(tree) = saved {
                    let count = tx.execute("UPDATE card_worktrees SET integrity_json=json_remove(
                            json_set(integrity_json,'$.treeUnconfirmed',json('true')),'$.budgetWithdrawn'),
                            updated_at=?3 WHERE id=?1 AND run_id=?2 AND state='executing'
                            AND json_extract(integrity_json,'$.budgetWithdrawn')=1
                            AND json_extract(integrity_json,'$.treeUnconfirmed')=0",
                            params![tree,run,now]).map_err(db_error)?;
                    require_changed(count, "Withdrawn checkout")?;
                }
                tx.execute(
                    "UPDATE orchestration_runs SET pins_json=json_patch(pins_json,
                        json_object('awaiting_budget',json_object(?2,NULL))) WHERE id=?1
                        AND json_type(pins_json,'$.awaiting_budget') IS NOT NULL",
                    params![run, step],
                )
                .map_err(db_error)?;
            }
        } else if matches!(sandbox, SandboxGate::Unavailable) {
            return Err(crate::runner::denied());
        }
        if final_check {
            update_span(
                &tx,
                &id,
                "dispatched_at=?2,sandbox_json=?3",
                "state='queued' AND dispatched_at IS NULL",
                params![id, now, registration],
            )?;
            let mut payload = json!({});
            if let Some(raw) = registration {
                payload["sandbox"] = ticket_summary(&raw);
            }
            if weak {
                payload["weak_isolation"] = json!(true);
            }
            record_span(&tx, &id, Kind::StepDispatched, now, payload)?;
        }
        tx.commit().map_err(db_error)?;
        if cleared {
            capacity::notify();
        }
        Ok(if weak {
            Admission::Weak
        } else {
            Admission::Admitted
        })
    }
}

/// The exact remote execution target and policy registered before dispatch.
#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RemoteSandboxTicket {
    pub(crate) node_id: String,
    pub(crate) job_id: String,
    pub(crate) verifier: bool,
    pub(crate) fs: FsStrength,
    pub(crate) net: NetEnforce,
    request: SandboxRequest,
}

impl RemoteSandboxTicket {
    pub fn run(node: &str, id: &str, caps: SandboxCaps, net: NetNeed) -> Result<Self, AppError> {
        Self::new(node, id, false, caps, FsStrength::Standard, net, false)
    }

    pub fn verifier(
        node: &str,
        id: &str,
        caps: SandboxCaps,
        min_fs: FsStrength,
        net: NetNeed,
        local_sockets: bool,
    ) -> Result<Self, AppError> {
        Self::new(node, id, true, caps, min_fs, net, local_sockets)
    }

    pub(crate) fn supports(
        caps: SandboxCaps,
        min_fs: FsStrength,
        net: NetEnforce,
        local_sockets: bool,
    ) -> bool {
        matches!(caps.kind, SandboxKind::Landlock | SandboxKind::Seatbelt)
            && caps.fs >= min_fs.max(FsStrength::Standard)
            && caps.net >= net
            && (!local_sockets || caps.local_sockets)
    }

    fn new(
        node: &str,
        id: &str,
        verifier: bool,
        caps: SandboxCaps,
        min_fs: FsStrength,
        net: NetNeed,
        local_sockets: bool,
    ) -> Result<Self, AppError> {
        if !Self::supports(caps, min_fs, net.required(), local_sockets) {
            return Err(crate::runner::denied());
        }
        let min_fs = min_fs.max(FsStrength::Standard);
        let net_enforce = net.required();
        let mut request = SandboxRequest {
            policy_sha256: String::new(),
            min_fs: match min_fs {
                FsStrength::Strong => "strong",
                _ => "standard",
            }
            .into(),
            net_need: match net {
                NetNeed::Offline => WireNetNeed::Offline {},
                NetNeed::Proxy { allow_hosts } => WireNetNeed::Proxy { allow_hosts },
            },
            local_sockets,
            attempt: id.into(),
            nonce: hex::encode(arr_cnp::crypto::random::<32>()?),
        };
        request.policy_sha256 = request.policy_digest()?;
        Ok(Self {
            node_id: node.into(),
            job_id: id.into(),
            verifier,
            fs: caps.fs,
            net: net_enforce,
            request,
        })
    }

    pub fn request(&self) -> &SandboxRequest {
        &self.request
    }

    fn registration(&self) -> Result<String, AppError> {
        encode_json(&json!({"fs":self.fs,"remote":self,"phase":"registered"}))
    }

    fn setting_key(&self) -> String {
        format!("cnp.verify-ticket.{}", self.job_id)
    }
}

impl Storage {
    pub async fn admit_remote_run(
        &self,
        span: &str,
        scope: Option<String>,
        ticket: RemoteSandboxTicket,
    ) -> Result<bool, AppError> {
        match self
            .admit_scoped_span(span, true, scope, SandboxGate::Remote(Box::new(ticket)))
            .await?
        {
            Admission::Admitted => Ok(true),
            Admission::AwaitingBudget { .. } | Admission::AwaitingCapacity => Ok(false),
            Admission::AwaitingSandbox | Admission::Weak => Err(crate::runner::denied()),
        }
    }

    pub(crate) async fn remote_run_ticket(
        &self,
        id: &str,
    ) -> Result<Option<RemoteSandboxTicket>, AppError> {
        let id = id.to_owned();
        self.read(move |c| {
            c.query_row(
                "SELECT json_extract(sandbox_json,'$.remote') FROM execution_spans WHERE id=?1",
                [&id],
                |row| super::read_optional_json(row, 0),
            )
            .optional()
            .map(Option::flatten)
            .map_err(db_error)
        })
        .await
    }

    pub async fn admit_remote_verifier(
        &self,
        ticket: &RemoteSandboxTicket,
    ) -> Result<(), AppError> {
        if !ticket.verifier {
            return Err(crate::runner::denied());
        }
        let key = ticket.setting_key();
        let registered = ticket.registration()?;
        self.write(move |c| {
            let count = c
                .execute(
                    "INSERT OR IGNORE INTO app_settings(key,value_json,updated_at)
                 VALUES (?1,json_set(?2,'$.phase','dispatched'),?3)",
                    params![key, registered, now_utc_ms()],
                )
                .map_err(db_error)?;
            require_changed(count, "Remote verifier ticket")
        })
        .await
    }

    pub async fn claim_remote_sandbox(&self, ticket: &RemoteSandboxTicket) -> Result<(), AppError> {
        self.advance_remote_sandbox(ticket, "registered", "dispatched")
            .await
    }

    pub(crate) async fn consume_remote_sandbox(
        &self,
        ticket: &RemoteSandboxTicket,
    ) -> Result<(), AppError> {
        self.advance_remote_sandbox(ticket, "dispatched", "consumed")
            .await
    }

    pub(crate) async fn reject_remote_sandbox(
        &self,
        ticket: &RemoteSandboxTicket,
    ) -> Result<(), AppError> {
        self.advance_remote_sandbox(ticket, "dispatched", "rejected")
            .await
    }

    pub(crate) async fn require_remote_harvest(&self, id: &str) -> Result<(), AppError> {
        let id = id.to_owned();
        self.read(move |c| {
            let blocked: bool = c
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM execution_spans WHERE id=?1
                 AND json_type(sandbox_json,'$.remote') IS NOT NULL
                 AND json_extract(sandbox_json,'$.phase') IS NOT 'consumed')",
                    [&id],
                    |row| row.get(0),
                )
                .map_err(db_error)?;
            if blocked {
                Err(crate::runner::denied())
            } else {
                Ok(())
            }
        })
        .await
    }

    pub(crate) async fn withdraw_rejected_remote_span(&self, id: &str) -> Result<bool, AppError> {
        let id = id.to_owned();
        self.write(move |c| {
            let tx = c
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(db_error)?;
            let Some((run, step)) = tx
                .query_row(
                    "SELECT r.id,s.id FROM execution_spans e
                 JOIN orchestration_steps s ON s.span_id=e.id
                 JOIN orchestration_runs r ON r.id=s.run_id
                 WHERE e.id=?1 AND e.state IN ('queued','running')
                 AND e.dispatched_at IS NOT NULL AND s.state='running' AND r.ended_at IS NULL
                 AND json_type(r.pins_json,'$.workflowProgress')='object'
                 AND json_extract(e.sandbox_json,'$.phase')='rejected'",
                    [&id],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
                )
                .optional()
                .map_err(db_error)?
            else {
                return Ok(false);
            };
            let now = now_utc_ms();
            let span = update_span(
                &tx,
                &id,
                "state='interrupted',ended_at=?2",
                "state IN ('queued','running')",
                params![id, now],
            )?;
            tx.execute(
                "UPDATE orchestration_steps SET state='pending',started_at=NULL,ended_at=NULL
                 WHERE id=?1 AND span_id=?2",
                params![step, id],
            )
            .map_err(db_error)?;
            crate::orchestrator::events::sandbox::withdraw_remote_sandbox(
                &tx, &run, &step, &id, now,
            )?;
            recompute_status(&tx, &span.view.session_id, now).map_err(db_error)?;
            record_span(
                &tx,
                &id,
                Kind::StepWithheld,
                now,
                json!({"step":step,"reason":"sandbox","sandboxReceipt":"rejected"}),
            )?;
            tx.commit().map_err(db_error)?;
            Ok(true)
        })
        .await
    }

    async fn advance_remote_sandbox(
        &self,
        ticket: &RemoteSandboxTicket,
        from: &'static str,
        to: &'static str,
    ) -> Result<(), AppError> {
        let verifier = ticket.verifier;
        let id = if verifier {
            ticket.setting_key()
        } else {
            ticket.job_id.clone()
        };
        let registered = ticket.registration()?;
        self.write(move |c| {
            let sql = if verifier {
                "UPDATE app_settings SET value_json=json_set(value_json,'$.phase',?4)
                 WHERE key=?1 AND value_json=json_set(?2,'$.phase',?3)"
            } else {
                "UPDATE execution_spans SET sandbox_json=json_set(sandbox_json,'$.phase',?4)
                 WHERE id=?1 AND sandbox_json=json_set(?2,'$.phase',?3)"
            };
            let count = c
                .execute(sql, params![id, registered, from, to])
                .map_err(db_error)?;
            if count == 1 {
                Ok(())
            } else {
                Err(crate::runner::denied())
            }
        })
        .await
    }
}

impl Storage {
    pub async fn mark_span_dispatched(&self, id: &str) -> Result<SpanRecord, AppError> {
        self.change_span(id, |conn, id, now| {
            let old = fetch(conn, id)?.dispatched_at;
            let span = update_span(
                conn,
                id,
                "dispatched_at = COALESCE(dispatched_at, ?2)",
                "state = 'queued'",
                params![id, now],
            )?;
            if old.is_none() {
                record_span(conn, id, Kind::StepDispatched, now, json!({}))?;
            }
            Ok((span, false))
        })
        .await
    }

    pub async fn mark_span_running(
        &self,
        id: &str,
        pid: Option<u32>,
    ) -> Result<SpanRecord, AppError> {
        self.change_span(id, move |conn, id, now| {
            let span = update_span(
                conn,
                id,
                "state = 'running', started_at = COALESCE(started_at, ?2),
                 last_heartbeat = ?2, pid = COALESCE(?3, pid)",
                "state IN ('queued', 'waiting_user')",
                params![id, now, pid],
            )?;
            record_span(conn, id, Kind::StepChanged, now, json!({"state":"running"}))?;
            Ok((span, false))
        })
        .await
    }

    pub async fn mark_span_waiting_user(&self, id: &str) -> Result<SpanRecord, AppError> {
        self.change_span(id, |conn, id, now| {
            let span = update_span(
                conn,
                id,
                "state = 'waiting_user'",
                "state = 'running'",
                [id],
            )?;
            record_span(
                conn,
                id,
                Kind::StepChanged,
                now,
                json!({"state":"waiting_user"}),
            )?;
            Ok((span, false))
        })
        .await
    }

    pub async fn touch_span_heartbeat(&self, id: &str) -> Result<(), AppError> {
        let id = id.to_owned();
        self.write(move |conn| {
            let count = conn
                .execute(
                    "UPDATE execution_spans SET last_heartbeat = ?2
                 WHERE id = ?1 AND state IN ('running', 'waiting_user')",
                    params![id, now_utc_ms()],
                )
                .map_err(db_error)?;
            if count == 0 {
                return Err(inactive_or_missing(conn, &id));
            }
            Ok(())
        })
        .await
    }

    /// Persist the terminal state, exact stdout hash and session status in one transaction.
    pub async fn finish_span(
        &self,
        id: &str,
        completion: SpanCompletion,
    ) -> Result<SpanRecord, AppError> {
        if !matches!(
            completion.state,
            SpanState::Done | SpanState::Failed | SpanState::Interrupted
        ) {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "Expected a terminal span state",
            ));
        }
        self.change_span(id, move |conn, id, now| {
            let sha = hash_stdout(conn, id).map_err(db_error)?;
            let error_code = completion.error_code.map(encode_tag).transpose()?;
            let span = update_span(
                conn,
                id,
                "state = ?2, ended_at = ?3, exit_code = ?4, error_code = ?5,
                 error_message = ?6, final_text = ?7, transcript_sha256 = ?8, external_approval_only = ?9",
                "state IN ('queued', 'running', 'waiting_user')",
                params![
                    id,
                    encode_tag(completion.state)?,
                    now,
                    completion.exit_code,
                    error_code,
                    completion.error_message,
                    completion.final_text,
                    sha,
                    completion.external_approval_only
                ],
            )?;
            let cooled = record_failure(conn, &span, now, None)?;
            Ok((span, cooled))
        })
        .await
    }

    /// Publish the turn reply and its single terminal usage observation with
    /// the span. change_span recomputes the session before committing.
    pub async fn complete_span(
        &self,
        id: &str,
        completion: SpanCompletion,
        stdout_sha256: [u8; 32],
        usage: Option<SpanUsage>,
    ) -> Result<SpanRecord, AppError> {
        self.complete_span_with_evidence(id, completion, stdout_sha256, usage, None)
            .await
    }

    pub async fn complete_span_with_evidence(
        &self,
        id: &str,
        completion: SpanCompletion,
        stdout_sha256: [u8; 32],
        usage: Option<SpanUsage>,
        evidence: Option<ProviderFailure>,
    ) -> Result<SpanRecord, AppError> {
        if !matches!(
            completion.state,
            SpanState::Done | SpanState::Failed | SpanState::Interrupted
        ) {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "Expected a terminal span state",
            ));
        }
        self.change_span(id, move |conn, id, now| {
            let span = update_span(
                conn,
                id,
                "state = ?2, ended_at = ?3, exit_code = ?4, error_code = ?5,
                 error_message = ?6, final_text = ?7, transcript_sha256 = ?8, external_approval_only = ?9",
                "state IN ('queued', 'running', 'waiting_user')",
                params![
                    id,
                    encode_tag(completion.state)?,
                    now,
                    completion.exit_code,
                    completion.error_code.map(encode_tag).transpose()?,
                    completion.error_message,
                    completion.final_text,
                    hex::encode(stdout_sha256),
                    completion.external_approval_only
                ],
            )?;
            conn.execute(
                "UPDATE turns SET reply_text = ?2, reply_span_id = ?3 WHERE id = ?1
                   AND NOT EXISTS (SELECT 1 FROM orchestration_runs WHERE turn_id = ?1)",
                params![span.view.turn_id, completion.final_text, id],
            )
            .map_err(db_error)?;
            if let Some(u) = usage {
                span_usage::upsert(conn, id, &u)?;
                record_span(conn, id, Kind::UsageRecorded, now, json!({
                    "input":u.input, "output":u.output, "cached":u.cached,
                    "sourceSeq":u.source_seq, "occurredAt":u.occurred_at,
                }))?;
                crate::orchestrator::budget::after_usage(conn, id)?;
            }
            let cooled = record_failure(conn, &span, now, evidence.as_ref())?;
            Ok((fetch(conn, id)?, cooled))
        })
        .await
    }

    async fn change_span(
        &self,
        id: &str,
        change: impl FnOnce(&Transaction<'_>, &str, i64) -> Result<(SpanRecord, bool), AppError>
            + Send
            + 'static,
    ) -> Result<SpanRecord, AppError> {
        let id = id.to_owned();
        self.write(move |conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(db_error)?;
            let now = now_utc_ms();
            let (span, cooled) = change(&tx, &id, now)?;
            let mut cleared = false;
            if span.view.state == SpanState::Done {
                let run = run_for_span(&tx, &id)?;
                if let Some(writer) = span_writer(&tx, run.as_deref(), now)? {
                    cleared = capacity::clear_success(&tx, &id, &writer)?;
                    if cleared {
                        writer.checkpoint(false)?;
                    }
                }
            }
            recompute_status(&tx, &span.view.session_id, now).map_err(db_error)?;
            tx.commit().map_err(db_error)?;
            if cooled || cleared {
                capacity::notify();
            }
            Ok(span)
        })
        .await
    }
}

fn span_writer<'tx, 'conn>(
    tx: &'tx Transaction<'conn>,
    run: Option<&'tx str>,
    now: i64,
) -> Result<Option<Writer<'tx, 'conn>>, AppError> {
    run.map(|run| Writer::new(tx, run, now))
        .transpose()
        .map(Option::flatten)
}

fn record_span(
    tx: &Transaction<'_>,
    id: &str,
    kind: Kind,
    now: i64,
    mut payload: serde_json::Value,
) -> Result<(), AppError> {
    let run = run_for_span(tx, id)?;
    if let Some(writer) = span_writer(tx, run.as_deref(), now)? {
        let (scope, failure,evidence): (Option<String>, Option<String>,Option<String>) = tx
            .query_row(
                "SELECT quota_scope, failure_class,failure_evidence_json FROM execution_spans WHERE id=?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?,row.get(2)?)),
            )
            .map_err(db_error)?;
        payload["span"] = json!(id);
        payload["quota_scope"] = json!(scope);
        if kind == Kind::StepFailed {
            payload["failure_class"] = json!(failure);
            payload["class"] = json!(failure);
            payload["evidence"] = evidence
                .map(|v| serde_json::from_str(&v))
                .transpose()
                .map_err(|_| AppError::new(ErrorCode::DbError, "Invalid provider evidence"))?
                .unwrap_or_default();
        }
        writer.append(kind, payload, None)?;
        writer.checkpoint(false)?;
    }
    Ok(())
}

fn record_failure(
    tx: &Transaction<'_>,
    span: &SpanRecord,
    now: i64,
    evidence: Option<&ProviderFailure>,
) -> Result<bool, AppError> {
    let view = &span.view;
    let id = &view.id;
    let class = evidence.map_or(Classification::UNKNOWN, |e| e.classify(now));
    let failed = view.state == SpanState::Failed;
    if failed {
        update_span(tx,id,"failure_class=?2,failure_evidence_json=?3,quota_scope=COALESCE(quota_scope,'unknown:'||provider)",
            "state='failed'",params![id,encode_tag(class.class)?,evidence.map(encode_json).transpose()?])?;
    }
    record_completion(tx, id, span, now)?;
    let run = run_for_span(tx, id)?;
    let Some(writer) = span_writer(tx, run.as_deref(), now)? else {
        return Ok(false);
    };
    if !failed
        || !matches!(
            class.class,
            FailureClass::RateLimited | FailureClass::QuotaExhausted
        )
    {
        return Ok(false);
    }
    let scope: String = tx
        .query_row(
            "SELECT quota_scope FROM execution_spans WHERE id=?1",
            [id],
            |r| r.get(0),
        )
        .map_err(db_error)?;
    let previous = quota_cooldowns::get(tx, &scope)?;
    let strikes = previous
        .as_ref()
        .map_or(1, |row| row.strikes.saturating_add(1));
    let until_ms = if previous.as_ref().is_some_and(|r| r.until_ms.is_none()) {
        // A subsequent finite error is not proof of recovery.
        None
    } else {
        const DEFAULT_RATE_LIMIT_MS: i64 = 60_000;
        let provider_reset = class
            .reset_at_ms
            .or_else(|| class.retry_after_ms.map(|ms| now.saturating_add(ms.max(0))));
        let reset = provider_reset.or_else(|| {
            (class.class == FailureClass::RateLimited)
                .then(|| now.saturating_add(DEFAULT_RATE_LIMIT_MS))
        });
        reset.map(|reset| {
            let doubled = previous.as_ref().and_then(|row| {
                // A short prior reset must not shrink the default backoff on a repeat hit.
                let floor = if provider_reset.is_none() {
                    DEFAULT_RATE_LIMIT_MS
                } else {
                    0
                };
                let delay = row.until_ms?.saturating_sub(row.observed_at).max(floor);
                Some(now.saturating_add(delay.saturating_mul(2)))
            });
            doubled.map_or(reset, |backoff| reset.max(backoff))
        })
    };
    let row = QuotaCooldown {
        scope_key: scope,
        provider: view.provider.clone(),
        class: encode_tag(class.class)?,
        until_ms,
        strikes,
        observed_at: now,
        source_span_id: Some(id.clone()),
    };
    quota_cooldowns::upsert(tx, &row)?;
    writer.append(
        Kind::QuotaCooled,
        json!({"span":id,"scope_key":row.scope_key,"provider":row.provider,
        "class":class.class,"until_ms":until_ms,"strikes":strikes}),
        None,
    )?;
    // A failed checkout may have no confirmed harvest. Never substitute the
    // base commit or infer retention from the host filesystem.
    let checkpoint = tx
        .query_row(
            "SELECT s.id,w.id,w.path,w.state,w.harvest_sha,e.transcript_lines,
            (SELECT max(seq) FROM agent_transcripts t WHERE t.span_id=e.id)
         FROM execution_spans e LEFT JOIN orchestration_steps s ON s.span_id=e.id
         LEFT JOIN card_worktrees w ON w.run_id=s.run_id AND w.task_card_id=s.task_card_id
            AND w.attempt=s.attempt AND w.discarded_at IS NULL
            AND w.state IN ('ready','executing','failed','harvesting','harvested')
         WHERE e.id=?1",
            [id],
            |r| {
                let lines: i64 = r.get(5)?;
                let seq: Option<i64> = r.get(6)?;
                Ok(json!({"step_id":r.get::<_,Option<String>>(0)?,"span_id":id,
                "worktree":r.get::<_,Option<String>>(1)?,"path":r.get::<_,Option<String>>(2)?,
                "state":r.get::<_,Option<String>>(3)?,"harvest_sha":r.get::<_,Option<String>>(4)?,
                "transcript_lines":lines,"transcript_seq":seq}))
            },
        )
        .map_err(db_error)?;
    writer.append(Kind::StepCheckpointed, checkpoint, None)?;
    writer.checkpoint(false)?;
    Ok(true)
}

fn record_completion(
    tx: &Transaction<'_>,
    id: &str,
    span: &SpanRecord,
    now: i64,
) -> Result<(), AppError> {
    record_span(
        tx,
        id,
        if span.view.state == SpanState::Done {
            Kind::StepCompleted
        } else {
            Kind::StepFailed
        },
        now,
        json!({"state":span.view.state,"error":span.view.error_code,"step":span.view.step}),
    )
}

fn update_span(
    conn: &Connection,
    id: &str,
    assignment: &str,
    state_filter: &str,
    params: impl rusqlite::Params,
) -> Result<SpanRecord, AppError> {
    let changed = conn
        .execute(
            &format!(
                "UPDATE execution_spans SET {assignment}, rev = rev + 1
             WHERE id = ?1 AND {state_filter}"
            ),
            params,
        )
        .map_err(db_error)?;
    if changed == 0 {
        return Err(inactive_or_missing(conn, id));
    }
    fetch(conn, id)
}

fn find(conn: &Connection, id: &str) -> rusqlite::Result<Option<SpanRecord>> {
    conn.query_row(&format!("{SELECT} WHERE e.id = ?1"), [id], decode)
        .optional()
}

fn fetch(conn: &Connection, id: &str) -> Result<SpanRecord, AppError> {
    find(conn, id)
        .map_err(db_error)?
        .ok_or_else(|| not_found("Span"))
}

pub(super) fn inactive_or_missing(conn: &Connection, id: &str) -> AppError {
    match conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM execution_spans WHERE id = ?1)",
        [id],
        |row| row.get(0),
    ) {
        Ok(true) => AppError::new(
            ErrorCode::RunNotActive,
            "Span is not in the expected run state",
        ),
        Ok(false) => not_found("Span"),
        Err(err) => db_error(err),
    }
}

pub(super) fn list_for_session(
    conn: &Connection,
    session_id: &str,
) -> rusqlite::Result<Vec<SpanRecord>> {
    let mut stmt = conn.prepare(&format!(
        "{SELECT} WHERE e.session_id = ?1 ORDER BY e.queued_at, e.id"
    ))?;
    let rows = stmt.query_map([session_id], decode)?;
    rows.collect()
}

pub(super) fn read_error_code(row: &Row<'_>, index: usize) -> rusqlite::Result<Option<String>> {
    Ok(row
        .get::<_, Option<String>>(index)?
        .map(ErrorCode::normalize_wire))
}

pub(super) fn decode(row: &Row<'_>) -> rusqlite::Result<SpanRecord> {
    let caps: serde_json::Value = read_json(row, 22)?;
    let parser_caps = if caps.as_object().is_some_and(serde_json::Map::is_empty) {
        ParserCapabilities::default()
    } else {
        serde_json::from_value(caps).map_err(|err| invalid_text(22, err))?
    };
    let dispatched_at = row.get(27)?;
    let step = if let Some(step_id) = row.get(36)? {
        Some(StepRef {
            step_id,
            run_id: row.get(37)?,
            phase: read_tag(row, 38)?,
            kind: read_tag(row, 39)?,
            round: row.get(40)?,
            attempt: row.get(41)?,
            task_card_key: row.get(42)?,
        })
    } else {
        None
    };
    Ok(SpanRecord {
        external_approval_only: row.get(45)?,
        view: SpanView {
            sandbox: row
                .get::<_, Option<String>>(46)?
                .as_deref()
                .map(ticket_summary),
            id: row.get(0)?,
            session_id: row.get(1)?,
            turn_id: row.get(2)?,
            parent_span_id: row.get(3)?,
            role: read_tag(row, 4)?,
            slot: read_optional_tag(row, 43)?,
            seat: super::read_optional_json(row, 44)?,
            provider: row.get(5)?,
            executable: row.get(6)?,
            model_alias: row.get(7)?,
            cli_model: row.get(8)?,
            effort: read_tag(row, 9)?,
            exec_node: row.get(10)?,
            runner: read_tag(row, 11)?,
            state: read_tag(row, 12)?,
            queued_at: row.get(13)?,
            started_at: row.get(14)?,
            ended_at: row.get(15)?,
            exit_code: row.get(16)?,
            error_code: read_error_code(row, 17)?,
            error_message: row.get(18)?,
            final_text: row.get(19)?,
            transcript_lines: read_count(row, 20)?,
            transcript_sha256: row.get(21)?,
            parser_caps,
            remote_job_id: row.get(23)?,
            remote_state: row.get(24)?,
            rev: read_count(row, 25)?,
            dispatched_at,
            usage: row
                .get::<_, Option<String>>(30)?
                .map(|_| span_usage::decode(row, 31))
                .transpose()?,
            step,
        },
        aliases_revision: row.get(26)?,
        dispatched_at,
        last_heartbeat: row.get(28)?,
        pid: row.get(29)?,
    })
}
