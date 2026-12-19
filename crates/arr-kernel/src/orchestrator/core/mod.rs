//! Deterministic orchestration. Apply the next snapshot atomically, then
//! interpret effects outside this module.

#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

pub mod prompts;
pub mod rules;
pub mod schema;
pub mod state;
pub mod triage;

use std::{collections::VecDeque, path::PathBuf};

use arr_kernel_api::ConfirmGate;

use crate::{
    error::ErrorCode,
    ipc::dto::{
        CardExecState, DecisionChoiceKind, DecisionKind, DecisionState, Effort, ExecutionMode,
        OrchestrationState, R2Result, R3Limit, ReviewConfig, ReviewGate, ReviewVerdict, Role,
        StepKind, StepPhase, StepState, TaskCardStage,
    },
    runner::contract::{RunProfile, RunnerKind},
};

pub use rules::RulesConfig;
pub use state::{assert_invariants, transition};

use rules::DecisionOptions;
use schema::{PlanOutput, ReviewOutput, TaskCardDraft, TriageReview};
use triage::Triage;

/// Run-local IDs. The runtime maps them to persistent IDs when applying effects.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StepId(pub usize);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DecisionId(pub usize);

/// A proposal retry keeps its logical step but needs a new dispatch token.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StepToken {
    pub id: StepId,
    pub dispatch: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SynthesisMode {
    Combine,
    WithDispute(DecisionId),
    Adopt { role: Role, decision: DecisionId },
    Replan(DecisionId),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StepSpec {
    transport: Option<RunnerKind>,
    pub kind: StepKind,
    pub role: Role,
    pub round: u32,
    pub attempt: u32,
    pub card_key: Option<String>,
    pub subject: Option<StepId>,
    pub batch_keys: Vec<String>,
    pub synthesis: Option<SynthesisMode>,
    pub authorized_by: Option<DecisionId>,
    pub effort_override: Option<Effort>,
}

impl StepSpec {
    fn new(kind: StepKind, role: Role) -> Self {
        Self {
            transport: None,
            kind,
            role,
            round: 0,
            attempt: 1,
            card_key: None,
            subject: None,
            batch_keys: Vec::new(),
            synthesis: None,
            authorized_by: None,
            effort_override: None,
        }
    }

    pub fn phase(&self) -> StepPhase {
        match self.kind {
            StepKind::TriageReview => StepPhase::Triage,
            StepKind::Proposal | StepKind::R1Review | StepKind::Synthesis => StepPhase::Planning,
            StepKind::R2Review | StepKind::CardRevision => StepPhase::AssignTasks,
            StepKind::Execution | StepKind::R3Review => StepPhase::Execution,
            StepKind::Summary => StepPhase::Reporting,
        }
    }

    pub fn profile(&self) -> RunProfile {
        if self.kind == StepKind::Execution {
            RunProfile::SandboxWrite
        } else {
            RunProfile::ReadOnlyChat
        }
    }

    pub fn runner(&self) -> RunnerKind {
        self.transport.clone().unwrap_or(RunnerKind::Local)
    }

    pub fn gate(&self) -> Option<ReviewGate> {
        match self.kind {
            StepKind::R1Review => Some(ReviewGate::R1),
            StepKind::R2Review => Some(ReviewGate::R2),
            StepKind::R3Review => Some(ReviewGate::R3),
            _ => None,
        }
    }

    pub fn seed_attempt(&self) -> Option<u32> {
        (self.kind == StepKind::Execution && self.attempt > 1).then(|| self.attempt - 1)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpawnStep {
    pub token: StepToken,
    pub spec: StepSpec,
}

/// The runtime supplies canonical paths from the runner, not from model output.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SandboxPlacement {
    pub cwd: PathBuf,
    pub span_work_dir: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpanBinding {
    pub span_id: String,
    pub runner: RunnerKind,
    pub sandbox: Option<SandboxPlacement>,
    pub started_at: Option<i64>,
    pub remote_job_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StepFailure {
    pub code: ErrorCode,
    pub message: String,
    pub remote_job_id: Option<String>,
    pub external_approval_only: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StepOutput {
    Triage(TriageReview),
    Plan(PlanOutput),
    Review(ReviewOutput),
    Text(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Step {
    pub spawn: SpawnStep,
    pub state: StepState,
    pub spans: Vec<(StepToken, SpanBinding)>,
    pub output: Option<StepOutput>,
    pub failure: Option<StepFailure>,
    pub created_at: i64,
    pub ended_at: Option<i64>,
}

impl Step {
    pub fn current_span(&self) -> Option<&SpanBinding> {
        self.spans
            .last()
            .filter(|(token, _)| *token == self.spawn.token)
            .map(|(_, span)| span)
    }

    pub fn review_verdict(&self) -> Option<ReviewVerdict> {
        self.spawn.spec.gate()?;
        match &self.output {
            Some(StepOutput::Review(review)) => Some(review.verdict),
            _ if self
                .failure
                .as_ref()
                .is_some_and(|failure| failure.code == ErrorCode::PlanOutputInvalid) =>
            {
                Some(ReviewVerdict::Unparsed)
            }
            _ => None,
        }
    }

    fn is_active(&self) -> bool {
        matches!(self.state, StepState::Pending | StepState::Running)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskCard {
    pub draft: TaskCardDraft,
    pub plan_generation: u32,
    pub revision: u32,
    pub issuing_step: StepId,
    pub stage: TaskCardStage,
    pub r2_result: Option<R2Result>,
    pub r2_note: Option<String>,
    pub exec_state: CardExecState,
    pub attempts: u32,
    pub r3_limit: R3Limit,
    pub r3_extra_rounds: u32,
    pub last_r3_review: Option<StepId>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecisionCause {
    pub kind: DecisionKind,
    pub steps: Vec<StepId>,
    pub card_key: Option<String>,
    pub failure: Option<StepFailure>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DecisionInput {
    pub effort_max: bool,
    pub confirm: Option<ConfirmGate>,
}

// Keep the public, two-field DecisionInput literal source compatible.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BudgetDecisionInput {
    pub options: DecisionInput,
    pub new_max_tokens: Option<u64>,
    pub run_id: String,
    pub decision_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecisionResolution {
    pub choice: DecisionChoiceKind,
    pub options: DecisionInput,
    pub note: Option<String>,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Decision {
    pub id: DecisionId,
    pub cause: DecisionCause,
    pub state: DecisionState,
    pub options: DecisionOptions,
    pub guidance: Option<&'static str>,
    pub resolution: Option<DecisionResolution>,
    pub created_at: i64,
    pub rev: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Reply {
    /// The user closed the run at the budget gate without dispatching a summary.
    BudgetAccepted,
    Summary {
        step: StepId,
        text: String,
    },
    /// The runtime renders its deterministic fact template, with no reply span.
    Fallback {
        step: StepId,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Work {
    Spawn(StepSpec),
    Retry(StepId),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunSnapshot {
    pub state: OrchestrationState,
    pub resume_state: Option<OrchestrationState>,
    pub execution: ExecutionMode,
    pub review: Option<ReviewConfig>,
    pub triage: Triage,
    pub steps: Vec<Step>,
    pub cards: Vec<TaskCard>,
    pub decisions: Vec<Decision>,
    pub replan_count: u32,
    pub r2_revision_used: bool,
    pub reply: Option<Reply>,
    pub error: Option<StepFailure>,
    pub ended_at: Option<i64>,
    pub rev: u64,
    // Inactive bindings held for the restart card behind a budget decision.
    awaiting_restart: Vec<StepToken>,
    deferred: VecDeque<DecisionCause>,
    work: VecDeque<Work>,
}

impl RunSnapshot {
    /// An unstarted snapshot. The caller scores the request and validates routes
    /// before sending Start; no entries here represent observed runner activity.
    pub fn new(execution: ExecutionMode, triage: Triage) -> Self {
        Self {
            state: OrchestrationState::Planning,
            resume_state: None,
            execution,
            review: None,
            triage,
            steps: Vec::new(),
            cards: Vec::new(),
            decisions: Vec::new(),
            replan_count: 0,
            r2_revision_used: false,
            reply: None,
            error: None,
            ended_at: None,
            rev: 0,
            awaiting_restart: Vec::new(),
            deferred: VecDeque::new(),
            work: VecDeque::new(),
        }
    }

    /// Record the transport selected by the host before applying a span binding.
    pub fn assign_transport(&mut self, token: StepToken, transport: RunnerKind) {
        if let Some(step) = self.steps.iter_mut().find(|step| step.spawn.token == token) {
            step.spawn.spec.transport = Some(transport);
        }
    }

    pub fn step(&self, id: StepId) -> Option<&Step> {
        self.steps.iter().find(|step| step.spawn.token.id == id)
    }

    pub(crate) fn restart_candidate(&self, step: &Step) -> bool {
        step.is_active() || self.awaiting_restart.contains(&step.spawn.token)
    }

    pub fn card(&self, key: &str) -> Option<&TaskCard> {
        self.cards.iter().find(|card| card.draft.key == key)
    }

    pub fn current_cards(&self) -> impl Iterator<Item = &TaskCard> {
        self.cards
            .iter()
            .filter(|card| card.plan_generation == self.replan_count)
    }

    pub fn pending_decision(&self) -> Option<&Decision> {
        self.decisions
            .iter()
            .find(|decision| decision.state == DecisionState::Pending)
    }

    pub fn deferred_decisions(&self) -> impl Iterator<Item = &DecisionCause> {
        self.deferred.iter()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Event {
    AwaitingBudget {
        step: StepToken,
        at: i64,
    },
    StepInterrupted {
        step: StepToken,
        at: i64,
    },
    BudgetDecision {
        input: BudgetDecisionInput,
        choice: DecisionChoiceKind,
        rev: u64,
        note: Option<String>,
        at: i64,
    },
    Start {
        at: i64,
    },
    StepStarted {
        step: StepToken,
        span: SpanBinding,
        at: i64,
    },
    StepDone {
        step: StepToken,
        output: String,
        at: i64,
    },
    StepHarvested {
        step: StepToken,
        output: String,
        at: i64,
    },
    StepFailed {
        step: StepToken,
        failure: StepFailure,
        at: i64,
    },
    Decide {
        decision: DecisionId,
        rev: u64,
        choice: DecisionChoiceKind,
        options: DecisionInput,
        note: Option<String>,
        at: i64,
    },
    Restarted {
        at: i64,
    },
    Cancel {
        at: i64,
        reason: Option<String>,
    },
    InterruptSubordinates {
        at: i64,
        steps: Vec<StepToken>,
    },
}

impl Event {
    fn at(&self) -> i64 {
        match self {
            Self::Start { at }
            | Self::AwaitingBudget { at, .. }
            | Self::StepInterrupted { at, .. }
            | Self::BudgetDecision { at, .. }
            | Self::StepStarted { at, .. }
            | Self::StepDone { at, .. }
            | Self::StepHarvested { at, .. }
            | Self::StepFailed { at, .. }
            | Self::Decide { at, .. }
            | Self::Restarted { at }
            | Self::InterruptSubordinates { at, .. }
            | Self::Cancel { at, .. } => *at,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Effect {
    Spawn(SpawnStep),
    Skip(StepId),
    PersistCards(Vec<TaskCard>),
    CreateDecision(DecisionId),
    CancelSpans(Vec<String>),
    SetReply(Reply),
    EmitRun,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Transition {
    pub next: RunSnapshot,
    pub effects: Vec<Effect>,
}
