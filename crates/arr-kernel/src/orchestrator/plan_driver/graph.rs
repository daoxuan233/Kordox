use std::collections::HashSet;

use crate::{
    error::{AppError, ErrorCode},
    ipc::dto::{ExecutionMode, ReviewVerdict, StepKind, StepPhase, StepState, StepView},
};

use super::{
    DriverAction, DriverError, DriverInput, DriverStateView, Engine, PlanDriver, StepAction,
};
use crate::orchestrator::{
    dag_runtime::Progress,
    workflow::{
        Dependency, GateDecision, WorkflowEdgeCondition as Edge, WorkflowGraph, WorkflowNode,
        WorkflowNodeKind as Kind, WorkflowTemplateSpec, WriteScope,
    },
};

fn invalid(message: impl Into<String>) -> DriverError {
    AppError::new(ErrorCode::OrchInvalidTransition, message)
}

pub(in crate::orchestrator) struct GraphDriver<'a> {
    pub steps: &'a [StepView],
    pub template: &'a WorkflowTemplateSpec,
    pub graph: &'a WorkflowGraph,
    pub progress: &'a mut Progress,
    pub execution: ExecutionMode,
}

pub(in crate::orchestrator) enum ReviewAction {
    Dismissed,
    Halt(Vec<String>),
    Retry(Vec<usize>),
    Verdict(Edge),
    Approve,
}

impl PlanDriver for GraphDriver<'_> {
    fn engine(&self) -> Engine {
        Engine::Graph
    }

    fn step(&mut self, input: DriverInput) -> Result<Vec<DriverAction>, DriverError> {
        let idle = match input {
            DriverInput::Advance { idle } => idle,
            DriverInput::RewindReview {
                node,
                review_step,
                reset,
            } => {
                let gates = self.retry_review(node, review_step, reset);
                return Ok(vec![DriverAction::Rewind { gates, review_step }]);
            }
            DriverInput::Replan { plans, review_step } => {
                let mut nodes: Vec<_> = self.replan(plans, review_step).into_iter().collect();
                nodes.sort_unstable();
                return Ok(vec![DriverAction::Replan { nodes }]);
            }
            _ => {
                return Err(invalid(format!(
                    "Expected {} driver input",
                    self.engine().as_str()
                )))
            }
        };
        let DriverStateView::Graph(progress) = self.state() else {
            return Err(invalid("Expected graph driver state"));
        };
        let ready: Vec<_> = self
            .graph
            .incoming
            .iter()
            .enumerate()
            .filter_map(|(node, deps)| {
                (progress.latest[node].is_none() && deps.iter().all(|dep| self.edge_ready(dep)))
                    .then_some((
                        node,
                        deps.is_empty()
                            || deps
                                .iter()
                                .any(|dep| Self::edge_taken(self.steps, progress, dep)),
                    ))
            })
            .collect();
        if ready.is_empty() && idle {
            if progress.latest.iter().any(Option::is_none) {
                return Err(invalid("Workflow dependencies could not be resolved"));
            }
            return Ok(vec![DriverAction::Complete]);
        }
        Ok(ready
            .into_iter()
            .map(|(node, reachable)| {
                let skipped = !reachable
                    || (self.execution == ExecutionMode::PlanOnly
                        && self.template.nodes[node].write_permission == WriteScope::SandboxWrite);
                if skipped {
                    DriverAction::Skip(StepAction::Graph(node))
                } else {
                    DriverAction::Spawn(StepAction::Graph(node))
                }
            })
            .collect())
    }

    fn state(&self) -> DriverStateView<'_> {
        DriverStateView::Graph(self.progress)
    }
}

impl GraphDriver<'_> {
    fn latest<'s>(steps: &'s [StepView], progress: &Progress, node: usize) -> Option<&'s StepView> {
        progress.latest[node]
            .and_then(|seq| seq.checked_sub(1))
            .and_then(|index| steps.get(index as usize))
    }

    fn edge_ready(&self, dep: &Dependency) -> bool {
        Self::latest(self.steps, self.progress, dep.from)
            .is_some_and(|s| matches!(s.state, StepState::Done | StepState::Skipped))
            && dep
                .reviews
                .iter()
                .all(|&review| Self::review_finished(self.steps, self.progress, review))
            && (self.template.nodes[dep.from].kind != Kind::Review
                || Self::review_finished(self.steps, self.progress, dep.from))
    }

    pub(in crate::orchestrator) fn review_finished(
        steps: &[StepView],
        progress: &Progress,
        node: usize,
    ) -> bool {
        progress.verdicts[node].is_some()
            || Self::latest(steps, progress, node).is_some_and(|s| s.state == StepState::Skipped)
    }

    pub(in crate::orchestrator) fn edge_taken(
        steps: &[StepView],
        progress: &Progress,
        dep: &Dependency,
    ) -> bool {
        Self::latest(steps, progress, dep.from).is_some_and(|s| s.state == StepState::Done)
            && dep
                .reviews
                .iter()
                .all(|&review| progress.verdicts[review].is_some())
            && (dep.condition == Edge::Always || progress.verdicts[dep.from] == Some(dep.condition))
    }

    pub(in crate::orchestrator) fn gates_for_review(
        graph: &WorkflowGraph,
        node: usize,
    ) -> Vec<usize> {
        graph
            .gates
            .iter()
            .enumerate()
            .filter_map(|(i, g)| (g.review == node).then_some(i))
            .collect()
    }

    pub(in crate::orchestrator) fn ready_review(&self) -> Option<usize> {
        (0..self.template.nodes.len()).find(|&node| {
            self.template.nodes[node].kind == Kind::Review
                && self.progress.verdicts[node].is_none()
                && Self::latest(self.steps, self.progress, node)
                    .is_some_and(|step| step.state == StepState::Done)
        })
    }

    pub(in crate::orchestrator) fn evaluate_review(
        &mut self,
        node: usize,
        seq: u32,
        verdict: ReviewVerdict,
    ) -> ReviewAction {
        let gates = Self::gates_for_review(self.graph, node);
        if !gates.is_empty() && self.progress.dismissed.contains(&seq) {
            return ReviewAction::Dismissed;
        }
        let mut retry = Vec::new();
        let mut halted = Vec::new();
        for &index in &gates {
            let spec = &self.template.gates[index];
            self.progress.rounds[index] = self.progress.rounds[index].saturating_add(1);
            match spec.evaluate(verdict, self.progress.rounds[index]) {
                GateDecision::Retry => retry.push(index),
                GateDecision::Halt => halted.push(spec.label.clone()),
                GateDecision::Pass | GateDecision::AcceptWithRisk => (),
            }
        }
        if !halted.is_empty() {
            ReviewAction::Halt(halted)
        } else if !retry.is_empty() {
            self.rewind(&retry, seq);
            ReviewAction::Retry(retry)
        } else if gates.is_empty() {
            // An ungated review is an ordinary conditional branch, not a risk waiver.
            ReviewAction::Verdict(match verdict {
                ReviewVerdict::Pass => Edge::OnApprove,
                ReviewVerdict::ChangesRequested | ReviewVerdict::Blocking => Edge::OnReject,
                ReviewVerdict::Unparsed => Edge::OnDispute,
            })
        } else {
            ReviewAction::Approve
        }
    }

    fn retry_review(&mut self, node: usize, seq: u32, reset: bool) -> Vec<usize> {
        let retry = Self::gates_for_review(self.graph, node);
        if reset {
            for &index in &retry {
                self.progress.rounds[index] = 0;
            }
        }
        self.rewind(&retry, seq);
        retry
    }

    pub(in crate::orchestrator) fn replan_targets(
        &self,
        node: usize,
        replan_count: u32,
    ) -> Result<Vec<usize>, DriverError> {
        let plans = Self::upstream_plans(self.template, self.graph, node);
        if replan_count >= 1 || plans.is_empty() {
            return Err(invalid("Replanning is unavailable"));
        }
        Ok(plans)
    }

    fn rewind(&mut self, gates: &[usize], review_step: u32) {
        for &index in gates {
            let gate = &self.graph.gates[index];
            self.progress.feedback.insert(gate.target, review_step);
            for &member in &gate.members {
                self.progress.latest[member] = None;
                self.progress.verdicts[member] = None;
            }
        }
    }

    pub(in crate::orchestrator) fn upstream_plans(
        template: &WorkflowTemplateSpec,
        graph: &WorkflowGraph,
        node: usize,
    ) -> Vec<usize> {
        let mut seen = HashSet::new();
        let mut pending = vec![node];
        let mut plans = Vec::new();
        while let Some(n) = pending.pop() {
            if seen.insert(n) {
                if matches!(template.nodes[n].kind, Kind::Proposal | Kind::Synthesis) {
                    plans.push(n);
                }
                pending.extend(graph.incoming[n].iter().map(|dep| dep.from));
            }
        }
        plans
    }

    fn replan(&mut self, mut plans: Vec<usize>, review_step: u32) -> HashSet<usize> {
        let mut downstream = vec![vec![]; self.template.nodes.len()];
        for (to, deps) in self.graph.incoming.iter().enumerate() {
            for dep in deps {
                downstream[dep.from].push(to);
                for &review in &dep.reviews {
                    downstream[review].push(to);
                }
            }
        }
        let mut invalidated = HashSet::new();
        let roots = plans.clone();
        if self.progress.integration_reset_pending {
            plans.extend(
                self.template
                    .nodes
                    .iter()
                    .enumerate()
                    .filter_map(|(node, spec)| {
                        (spec.write_permission == WriteScope::SandboxWrite).then_some(node)
                    }),
            );
        }
        while let Some(node) = plans.pop() {
            if invalidated.insert(node) {
                self.progress.latest[node] = None;
                self.progress.verdicts[node] = None;
                self.progress.feedback.remove(&node);
                self.progress.heals.remove(&node);
                self.progress.advisories.remove(&node);
                self.progress.failures.remove(&node);
                plans.extend(&downstream[node]);
            }
        }
        for node in roots {
            self.progress.feedback.insert(node, review_step);
        }
        for (i, gate) in self.graph.gates.iter().enumerate() {
            if invalidated.contains(&gate.review) {
                self.progress.rounds[i] = 0;
            }
        }
        invalidated
    }
}

pub(in crate::orchestrator) fn step_kind(node: &WorkflowNode) -> (StepPhase, StepKind) {
    if node.write_permission == WriteScope::SandboxWrite {
        return (StepPhase::Execution, StepKind::Execution);
    }
    match node.kind {
        Kind::Triage => (StepPhase::Triage, StepKind::TriageReview),
        Kind::Proposal => (StepPhase::Planning, StepKind::Proposal),
        Kind::Synthesis => (StepPhase::Planning, StepKind::Synthesis),
        // The frozen ledger reserves execution for seeded cards and R1/R3
        // reviews for a proposal or a card. The workflow defines the actual kind.
        Kind::Review => (StepPhase::AssignTasks, StepKind::R2Review),
        Kind::Execute => (StepPhase::Execution, StepKind::Proposal),
        Kind::Summarize => (StepPhase::Reporting, StepKind::Summary),
    }
}
