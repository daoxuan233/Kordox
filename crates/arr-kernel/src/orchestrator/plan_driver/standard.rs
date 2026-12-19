use crate::ipc::dto::{ReviewConfig, StepKind};

use super::{
    DriverAction, DriverError, DriverInput, DriverStateView, Engine, PlanDriver, StepAction,
};
use crate::orchestrator::{
    core::{assert_invariants, state::DecisionScope, Effect, RunSnapshot},
    workflow::invalid,
};

pub(in crate::orchestrator) const STANDARD_NODES: [(StepKind, &str); 9] = [
    (StepKind::TriageReview, "triage"),
    (StepKind::Proposal, "proposal"),
    (StepKind::R1Review, "r1"),
    (StepKind::Synthesis, "synthesis"),
    (StepKind::R2Review, "r2"),
    (StepKind::CardRevision, "card_revision"),
    (StepKind::Execution, "execution"),
    (StepKind::R3Review, "r3"),
    (StepKind::Summary, "summary"),
];

pub(in crate::orchestrator) struct StandardDriver<'a> {
    snapshot: RunSnapshot,
    review: &'a ReviewConfig,
    live: Option<Option<&'a str>>,
}

impl<'a> StandardDriver<'a> {
    pub fn new(snapshot: RunSnapshot, review: &'a ReviewConfig, scope: DecisionScope<'a>) -> Self {
        let live = match scope {
            DecisionScope::Replay => None,
            DecisionScope::Live(target) => Some(target),
        };
        Self {
            snapshot,
            review,
            live,
        }
    }

    pub fn into_snapshot(self) -> RunSnapshot {
        self.snapshot
    }
}

impl PlanDriver for StandardDriver<'_> {
    fn engine(&self) -> Engine {
        Engine::Standard
    }

    fn step(&mut self, input: DriverInput) -> Result<Vec<DriverAction>, DriverError> {
        let DriverInput::Standard { entry, final_text } = input else {
            return Err(invalid(format!(
                "Expected {} driver input",
                self.engine().as_str()
            )));
        };
        let scope = self.live.map_or(DecisionScope::Replay, DecisionScope::Live);
        let transition =
            entry.apply_scoped(&self.snapshot, self.review, final_text.as_deref(), scope)?;
        assert_invariants(&transition.next)?;
        self.snapshot = transition.next;
        // Action identifiers address the next snapshot, not storage rows.
        Ok(transition
            .effects
            .into_iter()
            .map(|effect| match effect {
                Effect::Spawn(spawn) => DriverAction::Spawn(StepAction::Standard((
                    spawn.token.id.0,
                    spawn.token.dispatch,
                ))),
                Effect::Skip(id) => DriverAction::Skip(StepAction::Standard(id.0)),
                Effect::PersistCards(cards) => DriverAction::PersistCards(
                    cards.into_iter().map(|card| card.draft.key).collect(),
                ),
                Effect::CreateDecision(id) => DriverAction::CreateDecision(id.0),
                Effect::CancelSpans(spans) => DriverAction::CancelSpans(spans),
                Effect::SetReply(_) => DriverAction::SetReply,
                Effect::EmitRun => DriverAction::EmitRun,
            })
            .collect())
    }

    fn state(&self) -> DriverStateView<'_> {
        DriverStateView::Standard(&self.snapshot)
    }
}
