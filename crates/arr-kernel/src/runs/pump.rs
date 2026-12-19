#[cfg(test)]
use crate::test_support::AssertValue as _;

use super::{
    temp::{self, Workspace},
    RunEvent, RunService,
};
use crate::{
    aliases::model::ErrorHint,
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    guard::{self, GuardHit},
    ipc::{
        dto::{SpanState, TranscriptStream},
        events::{AgentEventPayload, TranscriptTickPayload},
    },
    runner::contract::{AgentEvent, RawLine, RunProfile, RunnerEvent, ShapeType},
    sandbox::{CardAttempt, HarvestCtx, HarvestReport, SeedGate},
    storage::{
        repo::{
            audit_logs::AuditEntry,
            spans::{SpanCompletion, SpanRecord, SpanUsage},
            tool_events::ToolEvent,
            transcripts::TranscriptEntry,
        },
        Storage,
    },
};
use arr_kernel_api::exec::{StreamParser, AGY_WRITE_TOOL_NAMES};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::{
    sync::{mpsc, watch, Notify},
    time::{sleep_until, Instant},
};

const MAX_BATCH_LINES: usize = 128;
const OUTPUT_TICK: Duration = Duration::from_secs(1);
const QUIET_TICK: Duration = Duration::from_secs(5);
const LIVE_TEXT_LIMIT: usize = 64 * 1024;

pub(super) type SessionBindingCtx = crate::storage::repo::spans::SessionBinding;

pub(super) struct Pump {
    pub(super) card: Option<(CardAttempt, Result<(), AppError>)>,
    stdout: Sha256,
    service: RunService,
    db: Storage,
    id: String,
    seq: u64,
    lines: u64,
    tick_seq: u64,
    last_tick: Instant,
    last_heartbeat: Instant,
    profile: RunProfile,
    hints: Vec<ErrorHint>,
    failure: Option<(u8, AppError)>,
    provider: Option<arr_types::execution::ProviderFailure>,
    guard_error: Option<AppError>,
    pub guard_signal: Arc<Notify>,
    pub preserve_on_cancel: bool,
    archive_error: Option<AppError>,
    exit: Option<i32>,
    exited: bool,
    text: Option<String>,
    usage: Option<SpanUsage>,
    calls: HashMap<String, ToolEvent>,
    delta: Option<(u64, String)>,
    live_bytes: usize,
    pub(super) session: Option<SessionBindingCtx>,
}

impl Pump {
    pub fn new(
        service: RunService,
        db: Storage,
        id: String,
        hints: Vec<ErrorHint>,
        profile: RunProfile,
    ) -> Self {
        let now = Instant::now();
        Self {
            card: None,
            service,
            db,
            id,
            hints,
            seq: 0,
            lines: 1, // The launch audit is seq=0.
            tick_seq: 0,
            last_tick: now,
            last_heartbeat: now,
            profile,
            failure: None,
            provider: None,
            guard_error: None,
            guard_signal: Arc::new(Notify::new()),
            preserve_on_cancel: false,
            archive_error: None,
            exit: None,
            exited: false,
            text: None,
            usage: None,
            stdout: Sha256::new(),
            calls: HashMap::new(),
            delta: None,
            live_bytes: 0,
            session: None,
        }
    }

    fn fail(&mut self, priority: u8, err: AppError) {
        if self.failure.as_ref().is_none_or(|(old, _)| priority < *old) {
            self.failure = Some((priority, err));
        }
    }

    pub fn guard_triggered(&self) -> bool {
        self.guard_error.is_some()
    }

    pub fn observed_exit(&self) -> bool {
        self.exited
    }

    fn hint(&self, text: &str) -> Option<AppError> {
        self.hints
            .iter()
            .find(|h| !h.matches.is_empty() && text.contains(&h.matches))
            .map(|h| AppError::new(h.code, &h.hint))
    }

    pub async fn drain(
        &mut self,
        mut rx: mpsc::Receiver<Result<RunnerEvent, AppError>>,
        parser: &mut dyn StreamParser,
        ws: &Workspace,
        activity: &watch::Sender<Instant>,
        running: bool,
    ) {
        let mut batch = Vec::with_capacity(MAX_BATCH_LINES);
        loop {
            let received = tokio::select! {
                biased;
                _ = sleep_until(self.next_tick()), if running => {
                    self.tick().await;
                    continue;
                }
                received = rx.recv_many(&mut batch, MAX_BATCH_LINES) => received,
            };
            if received == 0 {
                return;
            }
            note_output(activity, &batch);
            let mut lines = Vec::with_capacity(batch.len());
            for item in batch.drain(..) {
                match item {
                    Ok(RunnerEvent::RawLine(raw)) => lines.push((raw, None)),
                    Ok(RunnerEvent::Parsed { raw, events }) => lines.push((raw, Some(events))),
                    // Activity was noted on receipt. Heartbeats never enter the raw archive.
                    Ok(RunnerEvent::Heartbeat { .. }) => {}
                    Ok(RunnerEvent::Exited(exit)) => {
                        self.exited = true;
                        self.exit = exit.code;
                    }
                    Err(err) => {
                        let priority = match err.code {
                            ErrorCode::CancelledByUser => 0,
                            ErrorCode::ProcessTimeout => 1,
                            _ => 2,
                        };
                        self.fail(priority, err);
                    }
                }
            }
            if !lines.is_empty() {
                if let Err(err) = self.archive(lines, parser, ws).await {
                    self.archive_error.get_or_insert_with(|| err.clone());
                    self.fail(2, err);
                }
            }
        }
    }

    pub async fn finish(
        mut self,
        mut parser: Box<dyn StreamParser>,
        mut ws: Workspace,
        seed_harvest: Option<(SeedGate, HarvestCtx)>,
        forced_error: Option<AppError>,
        remote: bool,
    ) -> Result<(SpanRecord, Option<HarvestReport>), AppError> {
        for event in parser.finish() {
            if let Err(err) = self.event(event, self.seq, now_utc_ms(), &ws).await {
                self.fail(2, err);
            }
        }
        self.flush_delta();
        self.publish_tail();
        if !self.calls.is_empty() {
            let unfinished = self.calls.drain().map(|(_, v)| v).collect();
            if let Err(err) = self.db.append_tool_events(&self.id, unfinished).await {
                self.fail(2, err);
            }
        }
        let error = self.guard_error.clone().or(forced_error);
        if error
            .as_ref()
            .or_else(|| self.failure.as_ref().map(|(_, error)| error))
            .is_some_and(|e| {
                e.code == ErrorCode::InterruptGuardTriggered
                    || (self.preserve_on_cancel && e.code == ErrorCode::CancelledByUser)
            })
        {
            ws.preserve();
        }
        let store = self.service.sandbox.clone();
        let mut harvest = None;
        if let Some((card, tree)) = self.card.take() {
            use arr_types::execution::FailureClass;
            // Failed remote jobs have no recalled workspace in CNP 0.3. The
            // controller's checkout is not evidence of what the remote wrote.
            let retain_for_quota = !remote
                && tree.is_ok()
                && self.exited
                && error.is_none()
                && self.failure.as_ref().is_none_or(|(priority, err)| {
                    *priority >= 3 && !crate::approval::confirm::external_approval_only(err)
                })
                && self.service.isolation.is_some()
                && self.provider.as_ref().is_some_and(|p| {
                    matches!(
                        p.classify(now_utc_ms()).class,
                        FailureClass::RateLimited | FailureClass::QuotaExhausted
                    )
                });
            if !retain_for_quota
                && (error.is_some()
                    || self.failure.is_some()
                    || !self.exited
                    || self.exit != Some(0))
            {
                if let Err(err) = store.fail_card(&self.db, card, tree).await {
                    self.fail(2, err);
                }
            } else if let Some(isolation) = &self.service.isolation {
                match store.harvest_card(&self.db, isolation, card, tree).await {
                    Ok(report) => harvest = Some(report),
                    Err(err) => self.fail(2, err),
                }
            }
        } else if let Some((gate, ctx)) = seed_harvest {
            if !remote
                || (error.is_none()
                    && self.failure.is_none()
                    && self.exited
                    && self.exit == Some(0))
            {
                match store
                    .harvest_seed(&self.db, &gate, ctx, ws.work.clone(), remote)
                    .await
                {
                    Ok(report) => match self.db.record_outputs(&report).await {
                        Ok(()) => harvest = Some(report),
                        Err(err) => self.fail(2, err),
                    },
                    Err(err) => self.fail(2, err),
                }
            }
        } else {
            match temp::filesystem(move || Ok(ws.changes())).await {
                Ok(changes) if !changes.is_empty() => {
                    if let Err(err) = self.warn(json!({"changed":changes})).await {
                        self.fail(2, err);
                    }
                }
                Err(err) => self.fail(2, err),
                _ => (),
            }
        }
        if let Some(report) = &harvest {
            super::contract_bus::index_attempt(&self.service, &self.db, report).await;
        }
        if !self.exited {
            self.fail(
                6,
                AppError::new(
                    ErrorCode::ProcessSpawnFailed,
                    "Runner stream closed without an exit",
                ),
            );
        } else if self.exit != Some(0) {
            self.fail(
                5,
                AppError::new(
                    ErrorCode::ProcessExitNonZero,
                    "Process exited unsuccessfully",
                ),
            );
        }
        let failure = error.clone().or_else(|| self.failure.map(|(_, e)| e));
        let fallback = error.or_else(|| {
            failure
                .clone()
                .filter(crate::approval::confirm::external_approval_only)
        });
        let outcome = completion(failure, self.exit, self.text);
        let sha = self.stdout.finalize().into();
        let result = self
            .db
            .complete_span_with_evidence(&self.id, outcome, sha, self.usage, self.provider)
            .await;
        if let Ok(record) = &result {
            if let Err(err) = self.service.publish(&self.db, record.view.clone()).await {
                (self.service.emit)(RunEvent::Error(err));
            }
        }
        let saved = match result {
            Ok(span) => span,
            Err(err) => {
                // A rejected terminal value rolls back the *entire* completion.
                // Report the fault and do not leave a still-writable span behind.
                (self.service.emit)(RunEvent::Error(err.clone()));
                self.service
                    .finish(
                        &self.db,
                        &self.id,
                        completion(fallback.or(Some(err)), self.exit, None),
                        sha,
                        None,
                    )
                    .await?
            }
        };
        if saved.view.error_code.as_deref() == Some("INTERRUPT_GUARD_TRIGGERED") {
            Ok((saved, harvest))
        } else {
            self.archive_error.map_or(Ok((saved, harvest)), Err)
        }
    }

    fn next_tick(&self) -> Instant {
        let heartbeat = self.last_heartbeat + QUIET_TICK;
        if self.seq > self.tick_seq {
            heartbeat.min(self.last_tick + OUTPUT_TICK)
        } else {
            heartbeat
        }
    }

    async fn tick(&mut self) {
        let now = Instant::now();
        if now >= self.last_heartbeat + QUIET_TICK {
            if let Err(err) = self.db.touch_span_heartbeat(&self.id).await {
                self.fail(2, err);
            }
            self.last_heartbeat = Instant::now();
        }
        if self.seq > self.tick_seq && now >= self.last_tick + OUTPUT_TICK {
            self.tick_seq = self.seq;
            (self.service.emit)(RunEvent::Transcript(TranscriptTickPayload {
                span_id: self.id.clone(),
                last_seq: self.seq,
                lines: self.lines,
            }));
            self.flush_delta();
            self.last_tick = Instant::now();
        }
    }

    fn publish_tail(&self) {
        if self.seq == self.tick_seq {
            return;
        }
        let tail = RunEvent::Transcript(TranscriptTickPayload {
            span_id: self.id.clone(),
            last_seq: self.seq,
            lines: self.lines,
        });
        let due = self.last_tick + OUTPUT_TICK;
        if self.tick_seq == 0 || due <= Instant::now() {
            (self.service.emit)(tail);
        } else {
            // A viewer that previously paged to EOF needs the final cursor.
            // Don't delay cleanup or violate the progress rate to deliver it.
            let emit = self.service.emit.clone();
            tokio::spawn(async move {
                sleep_until(due).await;
                emit(tail);
            });
        }
    }

    async fn archive(
        &mut self,
        lines: Vec<(RawLine, Option<Vec<AgentEvent>>)>,
        parser: &mut dyn StreamParser,
        ws: &Workspace,
    ) -> Result<(), AppError> {
        let first = self.seq + 1;
        let entries = lines
            .iter()
            .zip(first..)
            .map(|((raw, _), seq)| {
                TranscriptEntry::from_raw(
                    seq,
                    RawLine {
                        bytes: raw.bytes.clone(),
                        received_at: raw.received_at,
                        stream: raw.stream,
                    },
                )
            })
            .collect();
        self.seq += lines.len() as u64;
        let archived = self.db.append_transcript(&self.id, entries).await;
        if let Ok(lines) = &archived {
            self.lines = *lines;
        }
        for ((raw, normalized), seq) in lines.into_iter().zip(first..) {
            if raw.stream == TranscriptStream::Stdout {
                self.stdout.update(&raw.bytes);
            }
            if raw.stream == TranscriptStream::Stderr {
                if let Some(err) = self.hint(&String::from_utf8_lossy(&raw.bytes)) {
                    self.fail(3, err);
                }
            }
            let events = normalized.unwrap_or_else(|| parser.feed(&raw));
            if let Some(hit) = parser.take_tool_operands().into_iter().find_map(|operand| {
                use arr_kernel_api::exec::ToolOperand;
                match operand {
                    ToolOperand::Command(cmd) => guard::scan_command(&cmd, &ws.work),
                    ToolOperand::WritePath(path) => guard::scan_path(&path, true, &ws.work),
                }
            }) {
                self.interrupt(hit, seq).await;
                continue;
            }
            for mut event in events {
                if raw.stream != TranscriptStream::Stdout {
                    if let AgentEvent::Error { provider, .. } = &mut event {
                        *provider = None;
                    }
                }
                if let Err(err) = self.event(event, seq, raw.received_at, ws).await {
                    self.fail(2, err);
                }
            }
        }
        archived.map(|_| ())
    }

    async fn interrupt(&mut self, hit: GuardHit, seq: u64) {
        if self.guard_error.is_some() {
            return;
        }
        let error = hit.error();
        self.guard_error = Some(error.clone());
        // Wake the owner before awaiting storage; it aborts while we drain.
        self.guard_signal.notify_one();
        let audit = self
            .db
            .append_audit_log(AuditEntry {
                actor: "guard".into(),
                action: "interrupt_guard_triggered".into(),
                subject_type: Some("span".into()),
                subject_id: Some(self.id.clone()),
                payload: Some(json!({"rule": hit.rule, "summary": hit.summary, "sourceSeq": seq})),
            })
            .await;
        if let Err(error) = audit {
            (self.service.emit)(RunEvent::Error(error));
        }
        (self.service.emit)(RunEvent::Error(error));
    }

    async fn warn(&self, payload: Value) -> Result<(), AppError> {
        tracing::warn!(span_id = %self.id, "Read-only run warning");
        self.db
            .append_audit_log(AuditEntry {
                actor: "runner".into(),
                action: "readonly_warning".into(),
                subject_type: Some("span".into()),
                subject_id: Some(self.id.clone()),
                payload: Some(payload),
            })
            .await?;
        Ok(())
    }

    async fn event(
        &mut self,
        mut event: AgentEvent,
        seq: u64,
        at: i64,
        ws: &Workspace,
    ) -> Result<(), AppError> {
        if let Some(hit) = guard::scan_tool_call(&event, &ws.work) {
            self.interrupt(hit, seq).await;
            return Ok(());
        }
        match &mut event {
            AgentEvent::ToolCall {
                shape,
                name,
                target,
                call_id,
                detail,
            } => {
                let command = matches!(name.as_str(), "run_command" | "command_execution");
                if self.profile == RunProfile::ReadOnlyChat && is_write_tool(*shape, name, command)
                {
                    self.warn(json!({"tool":name, "sourceSeq":seq})).await?;
                }
                *target = target
                    .as_deref()
                    .filter(|_| !command)
                    .and_then(|p| ws.chip(p));
                let mut tool = tool(*shape, name.clone(), seq, at);
                tool.target = target.clone();
                let mut trace = json!({"callId":call_id});
                if let Some(detail) = detail {
                    trace["call"] = detail.clone();
                }
                tool.detail_text = Some(trace.to_string());
                let flush = match call_id {
                    Some(id) => self.calls.insert(id.clone(), tool),
                    None => Some(tool),
                };
                if let Some(tool) = flush {
                    self.db.append_tool_events(&self.id, vec![tool]).await?;
                }
            }
            AgentEvent::ToolResult {
                call_id,
                ok,
                duration_ms,
                shape,
                name,
                detail,
            } => {
                let mut tool = call_id
                    .as_ref()
                    .and_then(|id| self.calls.remove(id))
                    .unwrap_or_else(|| {
                        tool(
                            shape.unwrap_or(ShapeType::Tool),
                            name.clone().unwrap_or_else(|| "ToolResult".into()),
                            seq,
                            at,
                        )
                    });
                tool.duration_ms = *duration_ms;
                let mut trace = tool
                    .detail_text
                    .as_deref()
                    .and_then(|text| serde_json::from_str::<Value>(text).ok())
                    .unwrap_or_else(|| json!({"callId":call_id}));
                trace["ok"] = json!(ok);
                trace["resultSeq"] = json!(seq);
                if let Some(detail) = detail {
                    trace["result"] = detail.clone();
                }
                tool.detail_text = Some(trace.to_string());
                self.db.append_tool_events(&self.id, vec![tool]).await?;
            }
            AgentEvent::RemoteJob { task_id, state } => {
                self.db
                    .set_span_remote(&self.id, task_id, state.as_deref())
                    .await?;
                let span = self
                    .db
                    .get_span(&self.id)
                    .await?
                    .ok_or_else(|| AppError::new(ErrorCode::NotFound, "Span disappeared"))?;
                (self.service.emit)(RunEvent::Span(Box::new(span.view)));
            }
            AgentEvent::Result {
                final_text,
                is_error,
                ..
            } => {
                self.text.clone_from(final_text);
                if *is_error {
                    self.fail(
                        4,
                        AppError::new(
                            ErrorCode::ProcessExitNonZero,
                            "CLI reported an unsuccessful result",
                        ),
                    );
                }
            }
            AgentEvent::Usage {
                input,
                output,
                cached,
            } => {
                self.usage = Some(SpanUsage {
                    input: *input,
                    output: *output,
                    cached: *cached,
                    source_seq: seq,
                    occurred_at: at,
                });
            }
            AgentEvent::Error {
                code,
                message,
                provider,
            } => {
                if self.provider.is_none() {
                    self.provider.clone_from(provider);
                }
                let wire_error = AppError::from_wire(code, message.as_str());
                if crate::approval::confirm::external_approval_only(&wire_error) {
                    self.fail(3, wire_error);
                } else if let Some(err) = self.hint(message) {
                    if let Ok(Value::String(mapped)) = serde_json::to_value(err.code) {
                        *code = mapped;
                    }
                    message.clone_from(&err.message);
                    self.fail(3, err);
                } else {
                    self.fail(4, wire_error);
                }
            }
            AgentEvent::TextDelta { text } => {
                // Coalesce live preview text; the full response and raw lines
                // are not truncated by this IPC budget.
                let end =
                    text.floor_char_boundary(text.len().min(LIVE_TEXT_LIMIT - self.live_bytes));
                if end > 0 {
                    let pending = self.delta.get_or_insert_with(|| (seq, String::new()));
                    pending.0 = seq;
                    pending.1.push_str(&text[..end]);
                    self.live_bytes += end;
                }
                return Ok(());
            }
            AgentEvent::Unknown | AgentEvent::Malformed => return Ok(()),
            AgentEvent::SessionStarted { session_ref } => {
                if let Some(binding) = &self.session {
                    if let Err(error) = self
                        .db
                        .bind_span_session(&self.id, session_ref.as_deref(), binding)
                        .await
                    {
                        tracing::warn!(span = %self.id, code = ?error.code, "CLI session binding not persisted");
                        // A later record cannot stand in for the lost first session.
                        self.session = None;
                    }
                }
            }
            _ => (),
        }
        // Keep sourceSeq ordered when a semantic event follows buffered text.
        self.flush_delta();
        self.emit_agent(seq, event);
        Ok(())
    }

    fn emit_agent(&self, seq: u64, event: AgentEvent) {
        (self.service.emit)(RunEvent::Agent(AgentEventPayload {
            span_id: self.id.clone(),
            source_seq: seq,
            event,
        }));
    }

    fn flush_delta(&mut self) {
        if let Some((seq, text)) = self.delta.take() {
            self.emit_agent(seq, AgentEvent::TextDelta { text });
        }
    }
}

fn is_write_tool(shape: ShapeType, name: &str, command: bool) -> bool {
    shape == ShapeType::File
        || command
        || AGY_WRITE_TOOL_NAMES.contains(&name)
        || matches!(
            name,
            "replace_file_content" | "multi_replace_file_content" | "sed_file" | "notebook_edit"
        )
}

fn note_output(activity: &watch::Sender<Instant>, items: &[Result<RunnerEvent, AppError>]) {
    if items.iter().any(|item| {
        matches!(
            item,
            Ok(RunnerEvent::RawLine(_)
                | RunnerEvent::Parsed { .. }
                | RunnerEvent::Heartbeat { .. })
        )
    }) {
        activity.send_replace(Instant::now());
    }
}

pub(super) fn completion(
    error: Option<AppError>,
    exit_code: Option<i32>,
    final_text: Option<String>,
) -> SpanCompletion {
    SpanCompletion {
        state: match error.as_ref().map(|e| e.code) {
            None => SpanState::Done,
            Some(ErrorCode::CancelledByUser) => SpanState::Interrupted,
            Some(_) => SpanState::Failed,
        },
        exit_code,
        error_code: error.as_ref().map(|e| e.code),
        external_approval_only: error
            .as_ref()
            .is_some_and(crate::approval::confirm::external_approval_only),
        error_message: error.map(|e| e.message),
        final_text,
    }
}

fn tool(shape_type: ShapeType, title: String, seq: u64, occurred_at: i64) -> ToolEvent {
    ToolEvent {
        shape_type,
        title,
        target: None,
        duration_ms: None,
        tokens_in: None,
        tokens_out: None,
        usage_raw: None,
        detail_text: None,
        source_seq: Some(seq),
        occurred_at,
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::{
        ipc::dto::{Effort, RunnerKind},
        paths::AppPaths,
        runner::contract::ExitInfo,
        storage::repo::spans::NewSpan,
    };

    struct Remote;
    impl StreamParser for Remote {
        fn parse_line(&mut self, _: &[u8]) -> Vec<AgentEvent> {
            vec![AgentEvent::RemoteJob {
                task_id: "task:42".into(),
                state: Some("running".into()),
            }]
        }
        fn finish(&mut self) -> Vec<AgentEvent> {
            vec![]
        }
    }

    #[tokio::test]
    async fn remote_job_is_visible_while_stream_is_open() {
        let home = tempfile::tempdir().assert_value();
        let root = home.path();
        let paths = AppPaths {
            data_dir: root.into(),
            db_path: root.join("db"),
            log_dir: root.into(),
            config_dir: root.into(),
            aliases_path: root.into(),
            temp_dir: root.join("spans"),
            sandbox_work_dir: root.join("sandbox-work"),
        };
        let (events, mut observed) = mpsc::unbounded_channel();
        let service = RunService::new(&paths, move |e| {
            let _ = events.send(e);
        });
        let db = Storage::init(&paths).assert_value();
        let project = db
            .create_project("test".into(), root.to_string_lossy().into_owned())
            .await
            .assert_value();
        let session = db
            .create_session(&project.id, "test".into())
            .await
            .assert_value();
        let turn = db
            .append_turn(&session.id, "q".into(), vec![])
            .await
            .assert_value();
        let id = db
            .create_span(NewSpan {
                slot: None,
                seat: None,
                turn_id: turn.id,
                parent_span_id: None,
                role: crate::storage::lane::planner(0),
                provider: "anthropic".into(),
                executable: "remote".into(),
                model_alias: "test".into(),
                cli_model: "test".into(),
                effort: Effort::High,
                exec_node: "remote-a".into(),
                runner: RunnerKind::from("test-remote"),
                aliases_revision: "1".into(),
                parser_caps: Default::default(),
            })
            .await
            .assert_value()
            .view
            .id;
        db.mark_span_running(&id, None).await.assert_value();
        let ws = Workspace::create(&paths.temp_dir, &id, "q", vec![]).assert_value();
        let (tx, rx) = mpsc::channel(2);
        let mut pump = Pump::new(
            service,
            db.clone(),
            id.clone(),
            vec![],
            RunProfile::ReadOnlyChat,
        );
        let task = tokio::spawn(async move {
            let (activity, _) = watch::channel(Instant::now());
            pump.drain(rx, &mut Remote, &ws, &activity, true).await;
            pump.finish(Box::new(Remote), ws, None, None, false)
                .await
                .assert_value();
        });
        tx.send(Ok(RunnerEvent::RawLine(RawLine {
            stream: TranscriptStream::Stdout,
            bytes: b"remote\n".to_vec(),
            received_at: now_utc_ms(),
        })))
        .await
        .assert_value();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let RunEvent::Span(s) = observed.recv().await.assert_value() {
                    assert_eq!(s.state, SpanState::Running);
                    assert_eq!(s.remote_job_id.as_deref(), Some("task:42"));
                    let stored = db.get_span(&id).await.assert_value().assert_value().view;
                    assert_eq!(stored.remote_job_id, s.remote_job_id);
                    assert!(stored.ended_at.is_none());
                    break;
                }
            }
        })
        .await
        .assert_value();
        tx.send(Ok(RunnerEvent::Exited(ExitInfo { code: Some(0) })))
            .await
            .assert_value();
        drop(tx);
        task.await.assert_value();
        assert_eq!(
            db.get_span(&id)
                .await
                .assert_value()
                .assert_value()
                .view
                .state,
            SpanState::Done
        );
    }
}
