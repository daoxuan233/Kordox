//! Transactional run stream and replay projections.
pub(crate) mod capacity;
mod fold;
pub(crate) mod recovery;
pub(crate) mod sandbox;
mod standard;
mod writer;

pub use super::kernel_events::KernelEventSink;
pub use super::race::report as race_report;
pub use fold::{fold, upcast, FoldError, GraphState, UnifiedRunState, UpcastError};
pub(super) use standard::journal_checkpoint;
pub use standard::StandardState;
pub(crate) use writer::{
    digest, event_payload, run_for_span, sqlite_error, start_run_id, StartPlan, StartRequest,
    StartTemplate, Writer,
};

use serde_json::{json, Value};

use crate::{
    ipc::dto::{DecisionChoiceKind as Choice, DecisionKind, DecisionState, OrchestrationState},
    storage::repo::run_events::RunEvent,
};

pub const SCHEMA_VERSION: i64 = 1;

macro_rules! catalog {
    ($($variant:ident => $name:literal),+ $(,)?) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        pub(crate) enum Kind { $($variant),+ }

        impl Kind {
            pub(crate) const fn as_str(self) -> &'static str {
                match self { $(Self::$variant => $name),+ }
            }

            fn parse(kind: &str) -> Option<Self> {
                match kind { $($name => Some(Self::$variant),)+ _ => None }
            }
        }
    };
}

catalog! {
    RunImported => "run.imported",
    RunStarted => "run.started",
    RunChanged => "run.changed",
    RunFinished => "run.finished",
    RunInterrupted => "run.interrupted",
    RunResumed => "run.resumed",
    ResumeTriggered => "resume.triggered",
    StepQueued => "step.queued",
    StepDispatched => "step.dispatched",
    StepWithheld => "step.withheld",
    StepCheckpointed => "step.checkpointed",
    QuotaCooled => "quota.cooled",
    QuotaCleared => "quota.cleared",
    StepCompleted => "step.completed",
    StepFailed => "step.failed",
    SeatSwitched => "seat.switched",
    StepChanged => "step.changed",
    TransitionRecorded => "transition.recorded",
    PlanEvent => "plan.event",
    StepRemote => "step.remote",
    StepSessionBound => "step.session_bound",
    DecisionOpened => "decision.opened",
    DecisionQueued => "decision.queued",
    DecisionResolved => "decision.resolved",
    DecisionSuperseded => "decision.superseded",
    UsageRecorded => "usage.recorded",
    BudgetWarned => "budget.warned",
    BudgetExceeded => "budget.exceeded",
    BudgetRaised => "budget.raised",
    BudgetUnlimited => "budget.unlimited",
    VerifyStarted => "verify.started",
    VerifyFinished => "verify.finished",
    HarvestRecorded => "harvest.recorded",
    GraphProgress => "graph.progress",
    Snapshot => "snapshot",
    MergeQueued => "merge.queued",
    MergeVerified => "merge.verified",
    MergeConflictLocated => "merge.conflict_located",
    MergeBatchReady => "merge.batch_ready",
    ContractDelta => "contract.delta",
    ContractGate => "contract.gate",
    MergeBatchApplied => "merge.batch_applied",
    MergeBatchRolledBack => "merge.batch_rolled_back",
    EvidenceSealed => "evidence.sealed",
    RaceScored => "race.scored",
    RaceReport => "race.report",
    MemoryCaptured => "memory.captured",
    MemoryProposed => "memory.proposed",
}

#[derive(Debug, PartialEq, Eq)]
pub struct OutboxRow {
    pub kind: &'static str,
    pub summary_json: String,
}

const MAX_SUMMARY_BYTES: usize = 2048;
const COMPANION_SUMMARY: &str = "companionSummary";

pub fn project(event: &RunEvent) -> Option<OutboxRow> {
    let mut row = base_projection(event)?;
    if let Some(summary) = recorded_summary(event, row.kind) {
        row.summary_json = summary;
    }
    Some(row)
}

fn recorded_summary(event: &RunEvent, kind: &str) -> Option<String> {
    if !matches!(
        kind,
        "run.state"
            | "budget.warn"
            | "budget.exceeded"
            | "decision.pending"
            | "decision.resolved"
            | "merge.ready"
            | "merge.applied"
            | "merge.rolled_back"
    ) {
        return None;
    }
    let summary = &event.payload[COMPANION_SUMMARY];
    if summary["type"] != kind || summary["runId"] != event.run_id {
        return None;
    }
    if event.kind == "memory.proposed" && summary["memoryCandidates"] != event.payload["candidates"]
    {
        return None;
    }
    if event.kind == "race.report" && summary["raceReport"] != true {
        return None;
    }
    if kind == "merge.ready"
        && (summary.as_object()?.len() != 4
            || summary["batchId"] != event.payload["batchId"]
            || summary["entries"] != event.payload["entries"])
    {
        return None;
    }
    if matches!(kind, "merge.applied" | "merge.rolled_back")
        && (summary.as_object()?.len() != 3 || summary["batchId"] != event.payload["batchId"])
    {
        return None;
    }
    // Replay only the bounded fields emitted by the transactional projection.
    let valid = summary
        .as_object()?
        .iter()
        .all(|(key, value)| match key.as_str() {
            "type" | "runId" => true,
            "raceReport" => event.kind == "race.report" && value == true,
            "memoryCandidates" => {
                event.kind == "memory.proposed" && matches!(value.as_u64(), Some(1..=2))
            }
            "batchId" => event.kind.starts_with("merge.") && value.is_string(),
            "entries" => event.kind.starts_with("merge.") && matches!(value.as_u64(), Some(1..=16)),
            "decisionId" => value.is_string(),
            "kind" => serde_json::from_value::<DecisionKind>(value.clone()).is_ok(),
            "state" => {
                serde_json::from_value::<DecisionState>(value.clone()).is_ok()
                    || serde_json::from_value::<OrchestrationState>(value.clone()).is_ok()
            }
            "rev" | "interrupted" | "consumed" | "consumedTokens" => value.is_u64(),
            "maxTokens" => value.is_null() || value.is_u64(),
            "opens" => matches!(value.as_str(), Some("budget")),
            "tier" => matches!(value.as_str(), Some("t2")),
            "reason" => event.kind == "seat.switched" && value == "seat_switched",
            "fromProvider" | "toProvider" => {
                event.kind == "seat.switched"
                    && value.as_str().is_some_and(|p| public_provider(p) == p)
            }
            "options" => value.as_array().is_some_and(|options| {
                options.len() <= 8
                    && options.iter().all(|option| {
                        option.as_object().is_some_and(|fields| fields.len() == 3)
                            && option["recommended"].is_boolean()
                            && option["title"] == option["id"]
                            && serde_json::from_value::<Choice>(option["id"].clone())
                                .is_ok_and(selectable_choice)
                    })
            }),
            _ => false,
        });
    if !valid {
        return None;
    }
    let encoded = summary.to_string();
    (encoded.len() <= MAX_SUMMARY_BYTES).then_some(encoded)
}

fn selectable_choice(choice: Choice) -> bool {
    !matches!(
        choice,
        Choice::TrustAndRun | Choice::ConfirmSeat | Choice::AcceptFindings
    )
}

fn base_projection(event: &RunEvent) -> Option<OutboxRow> {
    if event.schema_version != SCHEMA_VERSION {
        return None;
    }
    let payload = &event.payload;
    let mut summary = json!({});
    let kind = match event.kind.as_str() {
        "evidence.sealed" | "race.scored" => return None,
        "memory.proposed" => {
            let count = payload["candidates"]
                .as_u64()
                .filter(|n| (1..=2).contains(n))?;
            summary = json!({"runId":event.run_id, "memoryCandidates":count});
            "run.state"
        }
        "race.report" => {
            summary = json!({"runId":event.run_id, "raceReport":true});
            "run.state"
        }
        "merge.batch_ready" => {
            let batch = payload["batchId"].as_str()?;
            let entries = payload["entries"].as_u64()?;
            if !(1..=16).contains(&entries) || !(1..=64).contains(&batch.len()) {
                return None;
            }
            summary = json!({"runId": event.run_id, "batchId": batch, "entries": entries});
            "merge.ready"
        }
        "seat.switched" => {
            summary["reason"] = json!("seat_switched");
            summary["fromProvider"] = json!(public_provider(payload["from"]["provider"].as_str()?));
            summary["toProvider"] = json!(public_provider(payload["to"]["provider"].as_str()?));
            "run.state"
        }
        name if name.starts_with("run.") => {
            if let Ok(state) =
                serde_json::from_value::<OrchestrationState>(payload["state"].clone())
            {
                summary["state"] = json!(state);
            }
            if let Some(spans) = payload["spans"].as_array() {
                summary["interrupted"] = json!(spans.len());
            }
            "run.state"
        }
        "decision.opened" | "decision.resolved" => {
            if let Some(id) = payload["decision"].as_str() {
                summary["decisionId"] = json!(&id[..id.floor_char_boundary(MAX_SUMMARY_BYTES)]);
            }
            if let Ok(kind) = serde_json::from_value::<DecisionKind>(payload["kind"].clone()) {
                summary["kind"] = json!(kind);
            }
            if let Ok(state) = serde_json::from_value::<DecisionState>(payload["state"].clone()) {
                summary["state"] = json!(state);
            }
            if let Some(rev) = payload["rev"].as_u64() {
                summary["rev"] = json!(rev);
            }
            if let Some(options) = payload["options"].as_array() {
                summary["options"] = Value::Array(
                    options
                        .iter()
                        .filter_map(|option| {
                            let id = option["id"]
                                .as_str()
                                .or_else(|| option["choice"].as_str())?;
                            let choice: Choice = serde_json::from_value(json!(id)).ok()?;
                            if !option["disabledReason"].is_null() || !selectable_choice(choice) {
                                return None;
                            }
                            let recommended = option["recommended"].as_bool().unwrap_or(false);
                            Some(json!({"id":choice,"title":choice,"recommended":recommended}))
                        })
                        .take(8)
                        .collect(),
                );
            }
            if let Some(opens @ ("decision" | "budget" | "diff" | "boundary")) =
                payload["opens"].as_str()
            {
                summary["opens"] = json!(opens);
            }
            if let Some(tier @ ("t0" | "t1" | "t2" | "t3")) = payload["tier"].as_str() {
                summary["tier"] = json!(tier);
            }
            if event.kind == "decision.opened" {
                "decision.pending"
            } else {
                "decision.resolved"
            }
        }
        "budget.warned" | "budget.exceeded" => {
            summary["opens"] = json!("budget");
            for field in ["consumed", "consumedTokens", "maxTokens"] {
                if let Some(count) = payload[field].as_u64() {
                    summary[field] = json!(count);
                }
            }
            if event.kind == "budget.warned" {
                "budget.warn"
            } else {
                "budget.exceeded"
            }
        }
        "verify.finished" => {
            use arr_kernel_api::verify::{VerifyCheckStatus, VerifyLevel};
            if let Ok(status) =
                serde_json::from_value::<VerifyCheckStatus>(payload["status"].clone())
            {
                summary["status"] = json!(status);
            }
            if let Ok(level) = serde_json::from_value::<VerifyLevel>(payload["level"].clone()) {
                summary["level"] = json!(level);
            }
            for field in ["attempt", "round"] {
                if let Some(count) = payload[field].as_u64() {
                    summary[field] = json!(count);
                }
            }
            "verify.result"
        }
        "merge.batch_applied" | "merge.batch_rolled_back" => {
            let batch = payload["batchId"].as_str()?;
            if !(1..=64).contains(&batch.len()) {
                return None;
            }
            summary = json!({"runId":event.run_id,"batchId":batch});
            if event.kind == "merge.batch_applied" {
                "merge.applied"
            } else {
                "merge.rolled_back"
            }
        }
        _ => return None,
    };
    summary["type"] = json!(kind);
    let mut summary_json = summary.to_string();
    if summary_json.len() > MAX_SUMMARY_BYTES {
        if let Some(Value::String(id)) = summary.get_mut("decisionId") {
            id.truncate(id.floor_char_boundary(512));
        }
        summary_json = summary.to_string();
        if summary_json.len() > MAX_SUMMARY_BYTES {
            summary_json = json!({"type":kind}).to_string();
        }
    }
    Some(OutboxRow { kind, summary_json })
}

pub(super) fn public_provider(provider: &str) -> &str {
    match provider {
        "openai" | "anthropic" | "google" | "deepseek" | "mistral" | "xai" | "openrouter"
        | "custom" => provider,
        _ => "other",
    }
}

pub(super) fn timeline(event: RunEvent) -> crate::ipc::dto::RunEventView {
    let mut summary = json!({});
    let kind = Kind::parse(&event.kind);
    let data = &event.payload;
    if event.schema_version == SCHEMA_VERSION {
        match kind {
            Some(Kind::SeatSwitched) => {
                for (field, side) in [("fromProvider", "from"), ("toProvider", "to")] {
                    if let Some(provider) = data[side]["provider"].as_str() {
                        summary[field] = json!(public_provider(provider));
                    }
                }
                if let Some(ms) = data["latency_ms"].as_u64() {
                    summary["latency_ms"] = json!(ms);
                }
            }
            Some(Kind::StepFailed) => {
                if let Ok(class) = serde_json::from_value::<arr_types::execution::FailureClass>(
                    data["failure_class"].clone(),
                ) {
                    summary["failure_class"] = json!(class);
                }
            }
            Some(
                Kind::RunStarted
                | Kind::RunChanged
                | Kind::RunInterrupted
                | Kind::RunResumed
                | Kind::RunFinished,
            ) => {
                if let Ok(state) =
                    serde_json::from_value::<OrchestrationState>(data["state"].clone())
                {
                    summary["state"] = json!(state);
                }
            }
            Some(
                Kind::DecisionOpened
                | Kind::DecisionResolved
                | Kind::DecisionQueued
                | Kind::DecisionSuperseded,
            ) => {
                if let Ok(kind) = serde_json::from_value::<DecisionKind>(data["kind"].clone()) {
                    summary["kind"] = json!(kind);
                }
                if let Ok(choice) = serde_json::from_value::<Choice>(data["choice"].clone()) {
                    summary["choice"] = json!(choice);
                }
            }
            Some(Kind::BudgetWarned | Kind::BudgetExceeded | Kind::BudgetRaised) => {
                for field in ["consumed", "consumedTokens", "maxTokens"] {
                    if let Some(count) = data[field].as_u64() {
                        summary[field] = json!(count);
                    }
                }
            }
            _ => {}
        }
        if matches!(
            kind,
            Some(
                Kind::StepFailed
                    | Kind::StepQueued
                    | Kind::StepChanged
                    | Kind::StepCompleted
                    | Kind::StepDispatched
            )
        ) {
            for field in ["seq", "attempt"] {
                if let Some(value) = data[field].as_u64() {
                    summary[field] = json!(value);
                }
            }
        }
    }
    crate::ipc::dto::RunEventView {
        seq: event.seq,
        kind: kind.map_or("unknown", Kind::as_str).into(),
        schema_version: event.schema_version,
        created_at: event.created_at,
        summary,
    }
}
