use std::collections::BTreeMap;

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

use crate::{
    error::{AppError, ErrorCode},
    ipc::dto::{ExecutionMode, ReviewConfig, StepKind, StepState, TriageView},
    orchestrator::{
        core::{schema, state::DecisionScope, RunSnapshot, StepId, StepOutput},
        mailbox::{restore_triage, Action, Journal, Logged},
        plan_driver::{DriverInput, DriverStateView, PlanDriver, StandardDriver},
        workflow::invalid,
    },
};

pub(in crate::orchestrator) fn journal_checkpoint(journal: &Journal) -> Result<Value, AppError> {
    serde_json::to_value(journal).map_err(|_| {
        AppError::new(
            ErrorCode::DbError,
            "Could not restore the orchestration checkpoint",
        )
    })
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct PlanEvent {
    pub index: usize,
    #[serde(flatten)]
    pub entry: Logged,
    pub final_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub projection: Option<PlanProjection>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct PlanProjection {
    pub decision_ids: Vec<String>,
    pub diffs: BTreeMap<usize, String>,
}

#[derive(Deserialize)]
struct Replay {
    initial: TriageView,
    review: ReviewConfig,
    execution: ExecutionMode,
    entries: Vec<PlanEvent>,
}

// Restore the machine's private queues from its effective inputs, not from
// historical event envelopes, transcripts and repeated projections.
#[derive(Clone, Serialize, Deserialize)]
struct Checkpoint {
    initial: TriageView,
    review: ReviewConfig,
    execution: ExecutionMode,
    #[serde(rename = "snapshot")]
    inputs: Vec<Logged>,
    decision_ids: Vec<String>,
    diffs: BTreeMap<usize, String>,
    next_index: usize,
    #[serde(default)]
    imported_inputs: usize,
}

#[derive(Clone, Serialize)]
pub struct StandardState {
    #[serde(flatten)]
    checkpoint: Checkpoint,
    #[serde(skip)]
    snapshot: RunSnapshot,
}

impl std::fmt::Debug for StandardState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StandardState")
            .field("snapshot", &self.snapshot)
            .field("decision_ids", &self.decision_ids())
            .field("diffs", &self.diffs())
            .finish_non_exhaustive()
    }
}

impl StandardState {
    pub(super) fn new(initial: TriageView, review: ReviewConfig, execution: ExecutionMode) -> Self {
        let snapshot = RunSnapshot::new(execution, restore_triage(initial.clone()));
        Self {
            checkpoint: Checkpoint {
                initial,
                review,
                execution,
                inputs: Vec::new(),
                decision_ids: Vec::new(),
                diffs: BTreeMap::new(),
                next_index: 1,
                imported_inputs: 0,
            },
            snapshot,
        }
    }

    pub(in crate::orchestrator) fn import(
        journal: Journal,
        view: &crate::ipc::dto::OrchestrationRunView,
        spans: &std::collections::HashMap<String, Option<String>>,
        diffs: BTreeMap<usize, String>,
    ) -> Result<Self, AppError> {
        let mut state = Self::new(journal.initial, view.review.clone(), view.execution);
        for (index, entry) in journal.events.into_iter().enumerate() {
            let final_text = match &entry.action {
                Action::Finish {
                    observed: Some(span),
                    ..
                } => spans
                    .get(&span.span_id)
                    .ok_or_else(|| invalid("Missing legacy span"))?
                    .clone(),
                _ => None,
            };
            state.apply(PlanEvent {
                index: index + 1,
                entry,
                final_text,
                projection: None,
            })?;
        }
        state.checkpoint.decision_ids = journal.decision_ids;
        state.checkpoint.diffs = diffs;
        state.checkpoint.imported_inputs = state.checkpoint.inputs.len();
        Ok(state)
    }

    // Checkpoints compact successful responses into assessed inputs. When
    // projecting the journal again, keep the original entries after the checkpoint.
    pub(super) fn restore_tail(mut self, tail: Vec<Logged>) -> Option<Self> {
        let start = self.checkpoint.inputs.len().checked_sub(tail.len())?;
        self.checkpoint.inputs.truncate(start);
        self.checkpoint.inputs.extend(tail);
        Some(self)
    }

    pub(in crate::orchestrator) fn into_parts(
        self,
    ) -> (
        Journal,
        std::collections::HashMap<usize, String>,
        RunSnapshot,
    ) {
        let state = self.checkpoint;
        (
            Journal {
                version: 1,
                initial: state.initial,
                events: state.inputs,
                decision_ids: state.decision_ids,
            },
            state.diffs.into_iter().collect(),
            self.snapshot,
        )
    }

    pub(super) fn stream_index(&self) -> usize {
        self.next_index()
            .saturating_sub(self.checkpoint.imported_inputs)
    }

    pub fn snapshot(&self) -> &RunSnapshot {
        &self.snapshot
    }

    pub fn initial(&self) -> &TriageView {
        &self.checkpoint.initial
    }

    pub fn review(&self) -> &ReviewConfig {
        &self.checkpoint.review
    }

    pub fn decision_ids(&self) -> &[String] {
        &self.checkpoint.decision_ids
    }

    pub fn diffs(&self) -> &BTreeMap<usize, String> {
        &self.checkpoint.diffs
    }

    pub(super) fn next_index(&self) -> usize {
        self.checkpoint.next_index
    }

    fn advance<'a>(
        snapshot: &RunSnapshot,
        review: &'a ReviewConfig,
        entry: &Logged,
        final_text: Option<&str>,
    ) -> Result<StandardDriver<'a>, AppError> {
        let mut driver = StandardDriver::new(snapshot.clone(), review, DecisionScope::Replay);
        driver.step(DriverInput::Standard {
            entry: Box::new(entry.clone()),
            final_text: final_text.map(str::to_owned),
        })?;
        Ok(driver)
    }

    pub(super) fn apply(&mut self, event: PlanEvent) -> Result<(), AppError> {
        if event.index != self.next_index() {
            return Err(invalid("Plan event indexes are not contiguous"));
        }
        let driver = Self::advance(
            &self.snapshot,
            self.review(),
            &event.entry,
            event.final_text.as_deref(),
        )?;
        let DriverStateView::Standard(next) = driver.state() else {
            return Err(invalid("Expected standard replay state"));
        };
        if event
            .projection
            .as_ref()
            .is_some_and(|projection| projection.decision_ids.len() < next.decisions.len())
        {
            return Err(invalid("Plan event is missing decision IDs"));
        }
        let next = driver.into_snapshot();
        if let Some(projection) = event.projection {
            // Recovery may re-present a superseded decision under a new row ID.
            self.checkpoint.decision_ids = projection.decision_ids;
            self.checkpoint.diffs.extend(projection.diffs);
        }
        self.checkpoint
            .inputs
            .push(checkpoint_input(event.entry, event.final_text, &next));
        self.checkpoint.next_index += 1;
        self.snapshot = next;
        Ok(())
    }
}

impl<'de> Deserialize<'de> for StandardState {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        use serde::de::Error;

        let wire = Value::deserialize(deserializer)?;
        if wire.get("replay").is_none() {
            let checkpoint: Checkpoint = serde_json::from_value(wire).map_err(D::Error::custom)?;
            if checkpoint.imported_inputs > checkpoint.inputs.len()
                || checkpoint.inputs.len().checked_add(1) != Some(checkpoint.next_index)
            {
                return Err(D::Error::custom("Invalid plan checkpoint index"));
            }
            let mut snapshot = RunSnapshot::new(
                checkpoint.execution,
                restore_triage(checkpoint.initial.clone()),
            );
            for input in &checkpoint.inputs {
                snapshot = Self::advance(&snapshot, &checkpoint.review, input, None)
                    .map_err(D::Error::custom)?
                    .into_snapshot();
            }
            Ok(Self {
                checkpoint,
                snapshot,
            })
        } else {
            let ReplayEnvelope { replay } =
                serde_json::from_value(wire).map_err(D::Error::custom)?;
            let mut state = Self::new(replay.initial, replay.review, replay.execution);
            for event in replay.entries {
                state.apply(event).map_err(D::Error::custom)?;
            }
            Ok(state)
        }
    }
}

#[derive(Deserialize)]
struct ReplayEnvelope {
    replay: Replay,
}

fn checkpoint_input(mut entry: Logged, final_text: Option<String>, next: &RunSnapshot) -> Logged {
    let assessed = entry.assessed.take();
    if let Action::Finish {
        step,
        failure: None,
        ..
    } = &entry.action
    {
        if let Some(step) = next.step(StepId(step.0)) {
            let mut input = assessed.or(final_text).unwrap_or_default();
            let planner = step.spawn.spec.slot() == arr_types::WorkflowSlot::Planner
                && !step.spawn.spec.subordinate();
            if planner {
                if let Some((end, _)) = input.char_indices().nth(8000) {
                    input.truncate(end);
                }
            }
            // Preserve invalid inputs (including parse error locations), but
            // discard prose and whitespace around successful parsed outputs.
            let structured = |info, body| format!("```{info}\n{body}\n```");
            let shorter = match step
                .output
                .as_ref()
                .filter(|_| step.state == StepState::Done)
            {
                Some(StepOutput::Text(text)) => Some(text.clone()),
                Some(StepOutput::Triage(review)) => serde_json::to_string(review).ok(),
                Some(StepOutput::Review(review)) => serde_json::to_string(review)
                    .ok()
                    .map(|body| structured(schema::REVIEW_INFO, body)),
                Some(StepOutput::Plan(plan)) if step.spawn.spec.kind != StepKind::Synthesis => {
                    serde_json::to_string(plan)
                        .ok()
                        .map(|body| structured(schema::PLAN_INFO, body))
                }
                // Synthesis assigns new card keys in the state machine. Replay
                // the original keys so the allocator sees the same inputs.
                Some(StepOutput::Plan(_)) => {
                    schema::parse_plan(&input, schema::PlanKind::Synthesis)
                        .ok()
                        .and_then(|plan| serde_json::to_string(&plan).ok())
                        .map(|body| structured(schema::PLAN_INFO, body))
                }
                None => None,
            };
            if let Some(shorter) = shorter.filter(|s| {
                s.len() <= input.len()
                    && s.len() <= schema::MAX_BLOCK_BYTES
                    && (!planner || s.chars().count() <= 8000)
            }) {
                input = shorter;
            }
            entry.assessed = (!input.is_empty()).then_some(input);
        }
    }
    entry
}
