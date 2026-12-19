use std::{
    cell::OnceCell,
    collections::{BTreeMap, BTreeSet},
    io::{self, Write},
};

use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::{
    base_projection, fold,
    fold::GraphProgress,
    standard::{PlanEvent, PlanProjection},
    GraphState, Kind, OutboxRow, UnifiedRunState, COMPANION_SUMMARY, SCHEMA_VERSION,
};
use crate::{
    approval::service::conflict,
    companion::outbox,
    error::{AppError, ErrorCode},
    ipc::dto::{ExecutionMode, OrchStartRes, OrchestrationState, ReviewConfig},
    orchestrator::mailbox::{Action, Journal},
    storage::repo::{
        approval_audit::db_error,
        companion_outbox, run_event_blobs,
        run_events::{self, AppendError, RunEvent, MAX_PAYLOAD_BYTES},
    },
};

// Matches the storage cap in run_event_blobs::put.
const MAX_BLOB_BYTES: usize = 8 * 1024 * 1024;

fn encoded_size(value: &impl Serialize, limit: usize) -> Result<Option<usize>, AppError> {
    struct Budget(Option<usize>);
    impl Write for Budget {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.0 = self.0.and_then(|left| left.checked_sub(bytes.len()));
            self.0
                .map(|_| bytes.len())
                .ok_or_else(|| io::Error::other("JSON exceeds byte budget"))
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    // Measure without allocating a second copy of an oversized checkpoint.
    let mut budget = Budget(Some(limit));
    match serde_json::to_writer(&mut budget, value) {
        Ok(()) => Ok(budget.0.map(|left| limit - left)),
        Err(_) if budget.0.is_none() => Ok(None),
        Err(_) => Err(invalid("Could not encode run event payload")),
    }
}

fn sha256(value: &Value) -> String {
    hex::encode(Sha256::digest(value.to_string().as_bytes()))
}

pub(crate) fn digest(value: &Value) -> StartFingerprint {
    StartFingerprint::Digest(sha256(value))
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub(crate) enum StartFingerprint {
    Digest(String),
    WithPlan { digest: String, plan: StartPlan },
}

impl StartFingerprint {
    fn as_str(&self) -> &str {
        match self {
            Self::Digest(digest) | Self::WithPlan { digest, .. } => digest,
        }
    }
}

impl PartialEq<StartFingerprint> for Value {
    fn eq(&self, fingerprint: &StartFingerprint) -> bool {
        self.as_str() == Some(fingerprint.as_str())
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct StartPlan {
    pub engine: String,
    pub host: String,
    pub template: Option<StartTemplate>,
    pub execution: ExecutionMode,
    pub review: ReviewConfig,
}

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct StartTemplate {
    id: String,
    sha256: String,
    builtin: bool,
}

impl StartTemplate {
    pub fn builtin(template: &crate::orchestrator::workflow::WorkflowTemplateSpec) -> Self {
        Self {
            id: template.id.clone(),
            sha256: sha256(&json!(template)),
            builtin: true,
        }
    }
}

pub(crate) fn start_run_id(actor: &arr_kernel_api::ActorContext, key: &str) -> String {
    let namespace = json!({
        "operation": "orch.start", "key": key, "actor": actor.kind(),
        "channel": actor.channel(), "device": actor.device_id(),
    });
    let hash = Sha256::digest(namespace.to_string().as_bytes());
    let mut bytes = [0; 16];
    bytes.copy_from_slice(&hash[..16]);
    uuid::Builder::from_custom_bytes(bytes)
        .into_uuid()
        .to_string()
}

fn invalid(message: &str) -> AppError {
    AppError::new(ErrorCode::DbError, message)
}

pub(crate) fn sqlite_error(error: AppError) -> rusqlite::Error {
    rusqlite::Error::ToSqlConversionFailure(Box::new(error))
}

#[derive(Clone)]
pub(crate) struct StartRequest {
    pub key: String,
    pub fp: StartFingerprint,
}

impl StartRequest {
    pub(crate) fn engine(&self) -> Option<&str> {
        match &self.fp {
            StartFingerprint::WithPlan { plan, .. } => Some(&plan.engine),
            StartFingerprint::Digest(_) => None,
        }
    }

    pub(crate) fn with_plan(mut self, plan: StartPlan) -> Self {
        self.fp = StartFingerprint::WithPlan {
            digest: self.fp.as_str().into(),
            plan,
        };
        self
    }

    pub(crate) fn receipt(
        &self,
        tx: &Transaction<'_>,
        run: &str,
    ) -> Result<Option<OrchStartRes>, AppError> {
        if Writer::new(tx, run, 0)?.is_none() {
            return Ok(None);
        }
        let Some(event) = run_events::by_idempotency(tx, run, &self.key)? else {
            return Ok(None);
        };
        let payload = event_payload(tx, &event)?;
        if event.kind != Kind::RunStarted.as_str()
            || payload["fp"].as_str() != Some(self.fp.as_str())
        {
            return Err(conflict());
        }
        serde_json::from_value(payload["receipt"].clone())
            .map(Some)
            .map_err(|_| invalid("Invalid start receipt"))
    }
}

pub(crate) fn event_payload(conn: &Connection, event: &RunEvent) -> Result<Value, AppError> {
    if event.schema_version != SCHEMA_VERSION {
        return Err(invalid("Unsupported run event version"));
    }
    let Some(sha) = event.payload["blob"].as_str() else {
        return Ok(event.payload.clone());
    };
    let body = run_event_blobs::get(conn, &event.run_id, sha)?
        .filter(|body| Some(body.len() as u64) == event.payload["bytes"].as_u64())
        .ok_or_else(|| invalid("Missing or invalid run event blob"))?;
    serde_json::from_slice(&body).map_err(|_| invalid("Invalid run event blob JSON"))
}

pub(crate) struct Writer<'tx, 'conn> {
    tx: &'tx Transaction<'conn>,
    run: &'tx str,
    project: String,
    now: i64,
    start: OnceCell<Option<Value>>,
}

impl<'tx, 'conn> Writer<'tx, 'conn> {
    pub(crate) fn new(
        tx: &'tx Transaction<'conn>,
        run: &'tx str,
        now: i64,
    ) -> Result<Option<Self>, AppError> {
        tx.query_row(
            "SELECT project_id, event_authority, events_schema FROM orchestration_runs WHERE id=?1",
            [run],
            |row| Ok((row.get(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)?)),
        )
        .optional()
        .map_err(db_error)?
        .map_or(Ok(None), |(project, authority, schema)| {
            match authority.as_str() {
                "none" => Ok(None),
                "shadow" | "primary" if schema == SCHEMA_VERSION => Ok(Some(Self {
                    tx,
                    run,
                    project,
                    now,
                    start: OnceCell::new(),
                })),
                _ => Err(invalid("Unsupported run event authority or schema")),
            }
        })
    }

    pub(crate) fn append(
        &self,
        kind: Kind,
        mut payload: Value,
        key: Option<&str>,
    ) -> Result<i64, AppError> {
        if matches!(
            kind,
            Kind::MergeQueued
                | Kind::MergeVerified
                | Kind::MergeBatchReady
                | Kind::ContractDelta
                | Kind::ContractGate
                | Kind::MergeBatchApplied
                | Kind::MergeBatchRolledBack
                | Kind::RaceReport
                | Kind::MemoryCaptured
                | Kind::MemoryProposed
        ) {
            let key = key.ok_or_else(|| invalid("Missing event key"))?;
            if let Some(previous) = run_events::by_idempotency(self.tx, self.run, key)? {
                return Ok(previous.seq);
            }
        }
        if matches!(
            kind,
            Kind::RunStarted | Kind::RunImported | Kind::RunInterrupted | Kind::StepDispatched
        ) {
            super::recovery::stamp(self.tx, self.run, &mut payload)?;
        }
        if kind == Kind::DecisionResolved && payload["kind"] == "capacity_exhausted" {
            super::capacity::resolved(self.tx, self.run, &mut payload)?;
        }
        if kind == Kind::RunStarted && payload["fp"].is_object() {
            // The W1 repository carries the start context in its existing envelope.
            // The persisted fingerprint stays a string, independent of host choice.
            let StartFingerprint::WithPlan { digest, plan } =
                serde_json::from_value(payload["fp"].take())
                    .map_err(|_| invalid("Invalid start event context"))?
            else {
                return Err(invalid("Missing start event context"));
            };
            let template = plan.template.map_or_else(
                || {
                    json!({
                        "id": payload["templateId"],
                        "sha256": payload["templateDigest"],
                        "builtin": false,
                    })
                },
                |template| json!(template),
            );
            payload["templateId"] = template["id"].clone();
            payload["templateDigest"] = template["sha256"].clone();
            payload["template"] = template;
            payload["fp"] = json!(digest);
            payload["engine"] = json!(plan.engine);
            payload["host"] = json!(plan.host);
            payload["review"] = json!(plan.review);
            payload["execution"] = json!(plan.execution);
        }
        if kind == Kind::RunStarted
            && payload["templateId"] == crate::orchestrator::memory::distill::TEMPLATE
        {
            crate::orchestrator::memory::distill::attach(self.tx, self.run, self.now)?;
        }
        let mut event = RunEvent {
            run_id: self.run.to_owned(),
            seq: 0,
            kind: kind.as_str().into(),
            schema_version: SCHEMA_VERSION,
            payload,
            idempotency_key: key.map(str::to_owned),
            created_at: self.now,
        };
        let projection = if let Some(row) = base_projection(&event) {
            let summary = self.companion_summary(kind, &event.payload, &row)?;
            if let Some(fields) = event.payload.as_object_mut() {
                fields.remove(COMPANION_SUMMARY);
            }
            if summary != row.summary_json {
                // Capture the write-time decision and budget values for pure replay.
                let fields = event
                    .payload
                    .as_object_mut()
                    .ok_or_else(|| invalid("Invalid companion event payload"))?;
                let mut recorded: Value = serde_json::from_str(&summary)
                    .map_err(|_| invalid("Invalid companion event summary"))?;
                if matches!(kind, Kind::BudgetWarned | Kind::BudgetExceeded) {
                    // Preserve replay's existing allowlist while enriching the live outbox.
                    let recorded = recorded
                        .as_object_mut()
                        .ok_or_else(|| invalid("Invalid budget event summary"))?;
                    for key in [
                        "dims",
                        "exceededDims",
                        "costUnknown",
                        "consumedCostMicroUsd",
                        "maxCostMicroUsd",
                    ] {
                        recorded.remove(key);
                    }
                }
                fields.insert(COMPANION_SUMMARY.into(), recorded);
            }
            Some((row.kind, summary))
        } else {
            None
        };
        let seq = self.store(kind, &event.payload, &event.payload.to_string(), key)?;
        if let Some((kind, summary)) = projection {
            companion_outbox::append(
                self.tx,
                &self.project,
                Some(self.run),
                kind,
                &summary,
                self.now,
            )?;
            companion_outbox::prune(self.tx, self.now)?;
        }
        if kind == Kind::StepDispatched {
            if let Some(span) = event.payload["span"].as_str() {
                crate::storage::repo::contracts::deliver(self.tx, self.run, span, self.now)?;
                self.seat_switched(span)?;
            }
        }
        Ok(seq)
    }

    fn seat_switched(&self, span: &str) -> Result<(), AppError> {
        let switch: Option<String> = self
            .tx
            .query_row(
                "SELECT json_extract(output_json,'$.seatSwitch') FROM orchestration_steps
             WHERE run_id=?1 AND span_id=?2",
                params![self.run, span],
                |row| row.get(0),
            )
            .optional()
            .map_err(db_error)?
            .flatten();
        let Some(switch) = switch else { return Ok(()) };
        let switch: Value =
            serde_json::from_str(&switch).map_err(|_| invalid("Invalid seat switch intent"))?;
        let from_span = switch["fromSpan"]
            .as_str()
            .ok_or_else(|| invalid("Missing switch source"))?;
        let failed_at = self
            .tx
            .query_row(
                "SELECT created_at FROM run_events WHERE run_id=?1 AND kind='step.failed'
             AND json_extract(payload_json,'$.span')=?2
             AND json_extract(payload_json,'$.failure_class') IN ('quota_exhausted','rate_limited')
             ORDER BY seq DESC LIMIT 1",
                params![self.run, from_span],
                |row| row.get::<_, i64>(0),
            )
            .optional()
            .map_err(db_error)?;
        self.append(
            Kind::SeatSwitched,
            json!({
                "from":switch["from"], "to":switch["to"],
                "latency_ms":failed_at.map_or(0, |at| self.now.saturating_sub(at).max(0)),
            }),
            Some(&format!("seat-switch:{span}")),
        )?;
        Ok(())
    }

    pub(crate) fn put_blob(&self, bytes: &[u8]) -> Result<String, AppError> {
        run_event_blobs::put(self.tx, self.run, bytes)
    }

    fn store(
        &self,
        kind: Kind,
        payload: &Value,
        encoded: &str,
        key: Option<&str>,
    ) -> Result<i64, AppError> {
        let stored;
        let body = if encoded.len() > MAX_PAYLOAD_BYTES {
            let blob = self.put_blob(encoded.as_bytes())?;
            stored = json!({"blob": blob, "bytes": encoded.len()});
            &stored
        } else {
            payload
        };
        run_events::append(
            self.tx,
            self.run,
            kind.as_str(),
            SCHEMA_VERSION,
            body,
            key,
            self.now,
        )
        .map_err(|error| match error {
            AppendError::Storage(error) => error,
            AppendError::PayloadTooLarge { .. } => invalid("Could not store run event payload"),
        })
    }

    fn companion_summary(
        &self,
        kind: Kind,
        payload: &Value,
        row: &OutboxRow,
    ) -> Result<String, AppError> {
        let mut summary = match row.kind {
            "merge.ready" => json!({"batchId":payload["batchId"],"entries":payload["entries"]}),
            "merge.applied" | "merge.rolled_back" => json!({"batchId":payload["batchId"]}),
            "budget.warn" | "budget.exceeded" => {
                return outbox::budget_summary(self.tx, self.run, row.kind, payload);
            }
            "decision.pending" | "decision.resolved" => {
                // Only the guarded database projection may expose decision fields.
                let mut summary = json!({});
                if let Some(id) = payload["decision"].as_str() {
                    outbox::decision_fields(self.tx, self.run, id, &mut summary)?;
                }
                summary
            }
            "run.state" => {
                // The companion keeps only the highest seq per run.
                let pending: Option<String> = self
                    .tx
                    .query_row(
                        "SELECT id FROM decisions WHERE run_id=?1 AND state='pending' LIMIT 1",
                        [self.run],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(db_error)?;
                let Some(id) = pending else {
                    return Ok(row.summary_json.clone());
                };
                let mut summary = if kind == Kind::RaceReport {
                    json!({"raceReport":true})
                } else if kind == Kind::MemoryProposed {
                    json!({"memoryCandidates":payload["candidates"]})
                } else {
                    serde_json::from_str(&row.summary_json)
                        .map_err(|_| invalid("Invalid companion event summary"))?
                };
                outbox::decision_fields(self.tx, self.run, &id, &mut summary)?;
                summary
            }
            _ => return Ok(row.summary_json.clone()),
        };
        if summary["opens"] == "budget" {
            summary["maxTokens"] =
                json!(super::super::budget::load(self.tx, self.run)?
                    .map(|state| state.limits.max_tokens));
        }
        outbox::bounded(summary, row.kind, self.run)
    }

    pub(crate) fn state(&self) -> Result<OrchestrationState, AppError> {
        let tag: String = self
            .tx
            .query_row(
                "SELECT state FROM orchestration_runs WHERE id=?1",
                [self.run],
                |row| row.get(0),
            )
            .map_err(db_error)?;
        serde_json::from_value(json!(tag)).map_err(|_| invalid("Invalid run state"))
    }

    pub(crate) fn state_change(&self, before: OrchestrationState) -> Result<bool, AppError> {
        let state = self.state()?;
        let finished = before != state && super::super::mailbox::terminal(state);
        if before != state {
            self.append(
                if finished {
                    Kind::RunFinished
                } else if before == OrchestrationState::AwaitingDecision {
                    Kind::RunResumed
                } else {
                    Kind::RunChanged
                },
                json!({"state": state}),
                None,
            )?;
        }
        Ok(finished)
    }

    fn progress(before: Option<Value>, after: Value) -> Result<Option<Value>, AppError> {
        let canonical = |value| {
            let progress: GraphProgress =
                serde_json::from_value(value).map_err(|_| invalid("Invalid graph progress"))?;
            serde_json::to_value(progress).map_err(|_| invalid("Could not encode graph progress"))
        };
        let before = before
            .map(canonical)
            .transpose()?
            .unwrap_or_else(|| json!({}));
        let mut delta = canonical(after)?;
        let removed_cleanup =
            before.get("cleanup_blocked").is_some() && delta.get("cleanup_blocked").is_none();
        let fields = delta
            .as_object_mut()
            .ok_or_else(|| invalid("Invalid graph progress"))?;
        fields.retain(|key, value| before.get(key) != Some(value));
        if removed_cleanup {
            delta["cleanup_blocked"] = Value::Null;
        }
        Ok((delta != json!({})).then_some(delta))
    }

    pub(crate) fn read_progress(&self) -> Result<Option<Value>, AppError> {
        let raw: Option<String> = self
            .tx
            .query_row(
                "SELECT CASE WHEN json_type(pins_json,'$.workflow')='object'
                    THEN json_extract(pins_json,'$.workflowProgress') END
             FROM orchestration_runs WHERE id=?1",
                [self.run],
                |row| row.get(0),
            )
            .map_err(db_error)?;
        raw.map(|raw| {
            serde_json::from_str(&raw).map_err(|_| invalid("Invalid stored graph progress"))
        })
        .transpose()
    }

    pub(crate) fn record_progress(&self, before: Option<Value>) -> Result<(), AppError> {
        if let Some(after) = self.read_progress()? {
            if let Some(progress) = Self::progress(before, after)? {
                self.append(Kind::GraphProgress, json!({"progress": progress}), None)?;
            }
        }
        // The journal and its span bodies are visible in the same transaction
        // after both ordinary and guarded step updates.
        self.record_standard()
    }

    fn start_payload(&self) -> Result<Option<&Value>, AppError> {
        if self.start.get().is_none() {
            let first = run_events::list_after(self.tx, self.run, 0, 1)?;
            let payload = first
                .first()
                .filter(|event| event.kind == Kind::RunStarted.as_str())
                .map(|event| event_payload(self.tx, event))
                .transpose()?;
            let _ = self.start.set(payload);
        }
        Ok(self.start.get().and_then(Option::as_ref))
    }

    fn standard_start(&self) -> Result<bool, AppError> {
        if self.tx.query_row("SELECT engine='standard' AND event_authority='primary' FROM orchestration_runs WHERE id=?1",[self.run],|row|row.get::<_,Option<bool>>(0)).map_err(db_error)? == Some(true) {
            return Ok(true);
        }
        Ok(self
            .start_payload()?
            .is_some_and(|start| start["engine"] == "standard" && start.get("execution").is_some()))
    }

    fn standard_diff_delta(&self) -> Result<BTreeMap<usize, String>, AppError> {
        let mut stmt = self
            .tx
            .prepare_cached(
                "SELECT seq, json_extract(output_json,'$.diff') FROM orchestration_steps
             WHERE run_id=?1 AND json_type(output_json,'$.diff')='text'",
            )
            .map_err(db_error)?;
        let mut diffs: BTreeMap<usize, String> = stmt
            .query_map([self.run], |row| {
                Ok((row.get::<_, u32>(0)? as usize, row.get(1)?))
            })
            .map_err(db_error)?
            .collect::<rusqlite::Result<_>>()
            .map_err(db_error)?;
        if diffs.is_empty() {
            return Ok(diffs);
        }
        let mut history = self
            .tx
            .prepare_cached(
                "SELECT d.key, d.value FROM run_events e
             LEFT JOIN run_event_blobs b
               ON b.run_id=e.run_id AND b.sha256=json_extract(e.payload_json,'$.blob')
             JOIN json_each(COALESCE(CAST(b.body AS TEXT),e.payload_json),'$.projection.diffs') d
             WHERE e.run_id=?1 AND e.kind='plan.event' ORDER BY e.seq DESC",
            )
            .map_err(db_error)?;
        let mut rows = history.query([self.run]).map_err(db_error)?;
        let mut seen = BTreeSet::new();
        let count = diffs.len();
        while seen.len() < count {
            let Some(row) = rows.next().map_err(db_error)? else {
                break;
            };
            let key: String = row.get(0).map_err(db_error)?;
            let step = key
                .parse()
                .map_err(|_| invalid("Invalid projected step sequence"))?;
            if let Some(diff) = diffs.get(&step).filter(|_| seen.insert(step)) {
                let previous = row
                    .get_ref(1)
                    .map_err(db_error)?
                    .as_str()
                    .map_err(|_| invalid("Invalid projected diff"))?;
                if diff == previous {
                    diffs.remove(&step);
                }
            }
        }
        Ok(diffs)
    }

    fn record_standard(&self) -> Result<(), AppError> {
        let raw: Option<String> = self
            .tx
            .query_row(
                "SELECT json_extract(output_json, '$._runtime')
             FROM orchestration_steps WHERE run_id=?1 AND seq=1",
                [self.run],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()
            .map_err(db_error)?
            .flatten();
        let Some(raw) = raw else { return Ok(()) };
        if !self.standard_start()? {
            return Ok(());
        }
        let journal: Journal =
            serde_json::from_str(&raw).map_err(|_| invalid("Invalid standard checkpoint"))?;
        if journal.version != 1 {
            return Err(invalid("Unsupported standard checkpoint version"));
        }
        let count: usize = self
            .tx
            .query_row(
                "SELECT COALESCE((
                  SELECT json_extract(COALESCE(CAST(b.body AS TEXT),e.payload_json),
                      CASE e.kind WHEN 'run.imported' THEN '$.inputs' ELSE '$.index' END)
                  FROM run_events e LEFT JOIN run_event_blobs b ON e.run_id=b.run_id
                      AND b.sha256=json_extract(e.payload_json,'$.blob')
                  WHERE e.run_id=?1 AND e.kind IN ('plan.event','run.imported') ORDER BY seq DESC LIMIT 1
                ),0)",
                [self.run],
                |row| Ok(row.get::<_, u32>(0)? as usize),
            )
            .map_err(db_error)?;
        if count == journal.events.len() {
            return Ok(());
        }
        if count > journal.events.len() {
            return Err(invalid(
                "Standard checkpoint is older than its event stream",
            ));
        }
        let mut diffs = Some(self.standard_diff_delta()?);
        let mut projection = Some(PlanProjection {
            decision_ids: journal.decision_ids,
            diffs: BTreeMap::new(),
        });
        let last = journal.events.len() - 1;
        for (index, entry) in journal.events.into_iter().enumerate().skip(count) {
            let final_text = match &entry.action {
                Action::Finish {
                    observed: Some(observed),
                    ..
                } => self
                    .tx
                    .query_row(
                        "SELECT e.final_text FROM execution_spans e
                     JOIN orchestration_runs r ON r.turn_id=e.turn_id WHERE r.id=?1 AND e.id=?2",
                        params![self.run, observed.span_id],
                        |row| row.get(0),
                    )
                    .map_err(db_error)?,
                _ => None,
            };
            let mut payload = serde_json::to_value(PlanEvent {
                index: index + 1,
                entry,
                final_text,
                projection: (index == last).then(|| projection.take()).flatten(),
            })
            .map_err(|_| invalid("Could not encode plan event"))?;
            payload
                .as_object_mut()
                .ok_or_else(|| invalid("Invalid plan event"))?
                .entry("assessed")
                .or_insert(Value::Null);
            let mut encoded = payload.to_string();
            if encoded.len() > MAX_BLOB_BYTES {
                if self
                    .tx
                    .query_row(
                        "SELECT event_authority='primary' FROM orchestration_runs WHERE id=?1",
                        [self.run],
                        |r| r.get::<_, bool>(0),
                    )
                    .map_err(db_error)?
                {
                    return Err(invalid("Standard plan event exceeds the blob limit"));
                }
                tracing::warn!(
                    run_id = self.run,
                    index = index + 1,
                    bytes = encoded.len(),
                    "Skipping oversized shadow plan event and its tail"
                );
                return Ok(());
            }
            if index == last {
                let mut remaining = MAX_BLOB_BYTES - encoded.len();
                let fields = payload["projection"]["diffs"]
                    .as_object_mut()
                    .ok_or_else(|| invalid("Invalid plan diff projection"))?;
                for (step, diff) in diffs.take().into_iter().flatten() {
                    let key = step.to_string();
                    // JSON object key quotes, colon, and (after the first item) comma.
                    let overhead = key.len() + 3 + usize::from(!fields.is_empty());
                    let available = remaining.saturating_sub(overhead);
                    let bytes = if diff.len() <= available {
                        encoded_size(&diff, available)?
                    } else {
                        None
                    };
                    if let Some(bytes) = bytes {
                        fields.insert(key, Value::String(diff));
                        remaining -= bytes + overhead;
                    } else {
                        tracing::warn!(
                            run_id = self.run,
                            step,
                            bytes = diff.len(),
                            "Deferring shadow step diff that does not fit in a plan event"
                        );
                    }
                }
                if !fields.is_empty() {
                    encoded = payload.to_string();
                }
            }
            self.store(Kind::PlanEvent, &payload, &encoded, None)?;
        }
        Ok(())
    }

    pub(crate) fn checkpoint(&self, terminal: bool) -> Result<(), AppError> {
        let (seq, last_snapshot): (i64, i64) = self
            .tx
            .query_row(
                "SELECT
                COALESCE((SELECT MAX(seq) FROM run_events WHERE run_id=?1),0),
                COALESCE((SELECT MAX(seq) FROM run_events WHERE run_id=?1 AND kind='snapshot'),0)",
                [self.run],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(db_error)?;
        if !terminal && seq - last_snapshot < 200 {
            return Ok(());
        }
        let progress = match self.read_progress()? {
            Some(progress) => Some(progress),
            None => self
                .start_payload()?
                .and_then(|payload| payload.get("progress").cloned()),
        };
        if let Some(progress) = progress.filter(|progress| !progress.is_null()) {
            let progress =
                serde_json::from_value(progress).map_err(|_| invalid("Invalid graph snapshot"))?;
            self.snapshot(UnifiedRunState {
                run_id: self.run.into(),
                seq,
                engine: "graph".into(),
                state: self.state()?,
                graph: Some(GraphState { progress }),
                standard: None,
            })?;
        // B11's Standard stream has no terminal snapshot for a short run.
        // The periodic replay checkpoint does not replace the v1 journal.
        } else if seq - last_snapshot >= 200 && self.standard_start()? {
            let mut after = last_snapshot.saturating_sub(1);
            let mut folded = None;
            while after < seq {
                let mut events = run_events::list_after(self.tx, self.run, after, 32)?;
                after = events
                    .last()
                    .ok_or_else(|| invalid("Missing standard checkpoint events"))?
                    .seq;
                for event in &mut events {
                    event.payload = event_payload(self.tx, event)?;
                }
                folded = Some(fold(folded, &events).map_err(|error| {
                    invalid(&format!("Could not fold standard checkpoint: {error:?}"))
                })?);
            }
            self.snapshot(folded.ok_or_else(|| invalid("Missing standard checkpoint state"))?)?;
        }
        Ok(())
    }

    fn snapshot(&self, state: UnifiedRunState) -> Result<(), AppError> {
        if state.standard.is_some() && encoded_size(&state, MAX_BLOB_BYTES)?.is_none() {
            tracing::warn!(
                run_id = self.run,
                limit = MAX_BLOB_BYTES,
                "Skipping oversized standard shadow checkpoint"
            );
            return Ok(());
        }
        let payload =
            serde_json::to_value(state).map_err(|_| invalid("Could not encode run snapshot"))?;
        self.append(Kind::Snapshot, payload, None)?;
        Ok(())
    }
}

pub(crate) fn run_for_span(conn: &Connection, span: &str) -> Result<Option<String>, AppError> {
    conn.query_row(
        "SELECT r.id FROM orchestration_runs r JOIN execution_spans e ON r.turn_id=e.turn_id WHERE e.id=?1",
        params![span],
        |row| row.get(0),
    ).optional().map_err(db_error)
}
