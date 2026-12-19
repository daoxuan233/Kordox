use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{standard::PlanEvent, Kind, StandardState, SCHEMA_VERSION};
use crate::{
    error::AppError, ipc::dto::OrchestrationState, orchestrator::workflow::WorkflowEdgeCondition,
    storage::repo::run_events::RunEvent,
};

#[derive(Debug, PartialEq, Eq)]
pub enum UpcastError {
    UnsupportedVersion(i64),
    UnknownKind(String),
    InvalidPayload,
}

#[derive(Debug, PartialEq, Eq)]
pub enum FoldError {
    Upcast(UpcastError),
    OutOfOrder { expected: i64, actual: i64 },
    WrongRun,
    MissingStart,
    InvalidPayload { seq: i64 },
}

pub fn upcast(kind: &str, from_version: i64, payload: Value) -> Result<Value, UpcastError> {
    validate(kind, from_version, &payload)?;
    Ok(payload)
}

fn validate(kind: &str, from_version: i64, payload: &Value) -> Result<Kind, UpcastError> {
    if from_version != SCHEMA_VERSION {
        return Err(UpcastError::UnsupportedVersion(from_version));
    }
    let kind = Kind::parse(kind).ok_or_else(|| UpcastError::UnknownKind(kind.to_owned()))?;
    if !payload.is_object() || (payload.get("blob").is_some() && payload.get("bytes").is_some()) {
        return Err(UpcastError::InvalidPayload);
    }
    Ok(kind)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct GraphState {
    pub progress: GraphProgress,
}

// Deliberately mirrors the v1 Progress wire shape, with ordered sets for deterministic replay.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct GraphProgress {
    pub version: u32,
    pub latest: Vec<Option<u32>>,
    pub verdicts: Vec<Option<WorkflowEdgeCondition>>,
    pub rounds: Vec<u32>,
    pub feedback: BTreeMap<usize, u32>,
    pub failures: BTreeMap<usize, AppError>,
    #[serde(default)]
    pub integration_reset_pending: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cleanup_blocked: Option<AppError>,
    #[serde(default)]
    pub skip_verification: bool,
    #[serde(default)]
    pub heals: BTreeMap<usize, HealFeedback>,
    #[serde(default)]
    pub advisories: BTreeMap<usize, String>,
    #[serde(default)]
    pub excluded: BTreeMap<usize, Vec<arr_types::SeatRef>>,
    #[serde(default)]
    pub hypotheses: BTreeMap<usize, Vec<String>>,
    #[serde(default)]
    pub prereg_steps: BTreeSet<u32>,
    #[serde(default)]
    pub dismissed: BTreeSet<u32>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct HealFeedback {
    pub round: u32,
    pub summary: String,
    pub excerpt: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UnifiedRunState {
    pub run_id: String,
    pub seq: i64,
    pub engine: String,
    pub state: OrchestrationState,
    pub graph: Option<GraphState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub standard: Option<StandardState>,
}

pub fn fold(
    snapshot: Option<UnifiedRunState>,
    events: &[RunEvent],
) -> Result<UnifiedRunState, FoldError> {
    let mut state = snapshot;
    for event in events {
        let payload = &event.payload;
        let kind =
            validate(&event.kind, event.schema_version, payload).map_err(FoldError::Upcast)?;
        let invalid = || FoldError::InvalidPayload { seq: event.seq };
        if let Some(current) = &state {
            if event.run_id != current.run_id {
                return Err(FoldError::WrongRun);
            }
            let expected = current.seq.checked_add(1).ok_or_else(invalid)?;
            if event.seq != expected {
                return Err(FoldError::OutOfOrder {
                    expected,
                    actual: event.seq,
                });
            }
        }
        if kind == Kind::RunImported {
            // W10 establishes a new baseline: the preceding shadow stream is diagnostic only.
            state = Some(UnifiedRunState {
                run_id: event.run_id.clone(),
                seq: event.seq,
                engine: payload["engine"].as_str().ok_or_else(invalid)?.into(),
                state: serde_json::from_value(payload["state"].clone()).map_err(|_| invalid())?,
                graph: None,
                standard: None,
            });
            continue;
        }
        if kind == Kind::Snapshot {
            let mut decoded = UnifiedRunState::deserialize(payload).map_err(|_| invalid())?;
            if decoded.run_id != event.run_id {
                return Err(FoldError::WrongRun);
            }
            if Some(event.seq) != decoded.seq.checked_add(1) {
                return Err(invalid());
            }
            if decoded
                .graph
                .as_ref()
                .is_some_and(|graph| graph.progress.version != 1)
                || decoded.graph.is_some() != (decoded.engine == "graph")
                || (decoded.standard.is_some() && decoded.engine != "standard")
            {
                return Err(invalid());
            }
            if let Some(standard) = &decoded.standard {
                // The start row occupies one sequence number; other event kinds
                // may increase seq, but only plan.event advances the plan index.
                if i64::try_from(standard.stream_index()).map_or(true, |index| index > decoded.seq)
                    || state
                        .as_ref()
                        .and_then(|current| current.standard.as_ref())
                        .is_some_and(|current| current.next_index() != standard.next_index())
                {
                    return Err(invalid());
                }
            }
            decoded.seq = event.seq;
            state = Some(decoded);
            continue;
        }
        if kind == Kind::RunStarted {
            if state.is_some() || event.seq != 1 {
                return Err(invalid());
            }
            state = Some(UnifiedRunState {
                run_id: event.run_id.clone(),
                seq: event.seq,
                engine: payload["engine"].as_str().ok_or_else(invalid)?.into(),
                state: serde_json::from_value(payload["state"].clone()).map_err(|_| invalid())?,
                graph: if payload["progress"].is_null() {
                    None
                } else {
                    let progress: GraphProgress =
                        serde_json::from_value(payload["progress"].clone())
                            .map_err(|_| invalid())?;
                    if progress.version != 1 || payload["engine"] != "graph" {
                        return Err(invalid());
                    }
                    Some(GraphState { progress })
                },
                standard: if payload["engine"] == "standard" && payload.get("execution").is_some() {
                    Some(StandardState::new(
                        serde_json::from_value(payload["initial"].clone())
                            .map_err(|_| invalid())?,
                        serde_json::from_value(payload["review"].clone()).map_err(|_| invalid())?,
                        serde_json::from_value(payload["execution"].clone())
                            .map_err(|_| invalid())?,
                    ))
                } else {
                    None
                },
            });
            continue;
        }
        let current = state.as_mut().ok_or(FoldError::MissingStart)?;
        if matches!(
            kind,
            Kind::MergeQueued
                | Kind::MergeVerified
                | Kind::MergeConflictLocated
                | Kind::MergeBatchReady
                | Kind::ContractDelta
                | Kind::ContractGate
                | Kind::MergeBatchApplied
                | Kind::MergeBatchRolledBack
                | Kind::EvidenceSealed
                | Kind::RaceScored
                | Kind::RaceReport
                | Kind::MemoryCaptured
                | Kind::MemoryProposed
        ) {
            current.seq = event.seq;
            continue;
        }
        if kind == Kind::PlanEvent {
            let plan = PlanEvent::deserialize(payload).map_err(|_| invalid())?;
            current
                .standard
                .as_mut()
                .ok_or_else(invalid)?
                .apply(plan)
                .map_err(|_| invalid())?;
        }
        if matches!(
            kind,
            Kind::RunChanged | Kind::RunFinished | Kind::RunInterrupted | Kind::RunResumed
        ) {
            current.state =
                serde_json::from_value(payload["state"].clone()).map_err(|_| invalid())?;
        }
        if let Some(delta) = payload.get("progress") {
            let mut progress = match &current.graph {
                Some(graph) => serde_json::to_value(&graph.progress).map_err(|_| invalid())?,
                None => serde_json::json!({}),
            };
            let fields = progress.as_object_mut().ok_or_else(invalid)?;
            for (key, value) in delta.as_object().ok_or_else(invalid)? {
                if value.is_null() {
                    fields.remove(key);
                } else {
                    fields.insert(key.clone(), value.clone());
                }
            }
            let progress: GraphProgress =
                serde_json::from_value(progress).map_err(|_| invalid())?;
            if progress.version != 1 || current.engine != "graph" {
                return Err(invalid());
            }
            current.graph = Some(GraphState { progress });
        }
        current.seq = event.seq;
    }
    state.ok_or(FoldError::MissingStart)
}
