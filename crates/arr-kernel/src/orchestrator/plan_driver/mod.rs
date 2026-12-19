mod graph;
pub(super) mod host;
mod standard;

pub(super) use graph::{step_kind, GraphDriver, ReviewAction};
pub(super) use standard::{StandardDriver, STANDARD_NODES};

use serde::{Deserialize, Serialize};

use crate::error::AppError;

use super::{core::RunSnapshot, dag_runtime::Progress, mailbox::Logged};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Engine {
    Graph,
    Standard,
}

impl Engine {
    pub(super) const fn as_str(self) -> &'static str {
        match self {
            Self::Graph => "graph",
            Self::Standard => "standard",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) enum DriverInput {
    Advance {
        idle: bool,
    },
    RewindReview {
        node: usize,
        review_step: u32,
        reset: bool,
    },
    Replan {
        plans: Vec<usize>,
        review_step: u32,
    },
    Standard {
        entry: Box<Logged>,
        final_text: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) enum StepAction<T> {
    Graph(usize),
    Standard(T),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[non_exhaustive]
pub(super) enum DriverAction {
    Spawn(StepAction<(usize, usize)>),
    Skip(StepAction<usize>),
    PersistCards(Vec<String>),
    CreateDecision(usize),
    CancelSpans(Vec<String>),
    SetReply,
    EmitRun,
    Rewind { gates: Vec<usize>, review_step: u32 },
    Replan { nodes: Vec<usize> },
    Complete,
}

pub(super) type DriverError = AppError;

pub(super) enum DriverStateView<'a> {
    Graph(&'a Progress),
    Standard(&'a RunSnapshot),
}

/// M3-UD-01 option B extension point: GraphDriver can carry the editable
/// built-in topology and retire StandardDriver. No methods are reserved
/// for B; new implementations or input variants can be added when needed.
pub(super) trait PlanDriver {
    fn engine(&self) -> Engine;
    fn step(&mut self, input: DriverInput) -> Result<Vec<DriverAction>, DriverError>;
    fn state(&self) -> DriverStateView<'_>;
}
