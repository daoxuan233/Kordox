use std::collections::{HashMap, HashSet, VecDeque};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{
    error::{AppError, ErrorCode},
    ipc::dto::{Effort, ExecutionMode, ReviewGate, ReviewVerdict, WriteIsolationMode},
};

pub const BUILTIN_LAYOUT_DESIGN: &str = "builtin-layout-design";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowTemplateSpec {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub builtin: bool,
    pub dispatcher: DispatcherPolicy,
    pub nodes: Vec<WorkflowNode>,
    pub edges: Vec<WorkflowEdge>,
    pub gates: Vec<ReviewGateSpec>,
    pub isolation: IsolationDefaults,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DispatcherPolicy {
    pub enabled: bool,
    pub summary_model: Option<String>,
    pub effort: Option<Effort>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct IsolationDefaults {
    pub execution: ExecutionMode,
    pub write_isolation: WriteIsolationMode,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowNode {
    pub id: String,
    pub label: String,
    pub kind: WorkflowNodeKind,
    #[serde(
        default,
        rename = "slot",
        alias = "role",
        alias = "roleSlot",
        deserialize_with = "arr_types::template::deserialize_slot",
        serialize_with = "arr_types::template::serialize_slot"
    )]
    #[ts(rename = "slot")]
    pub role_slot: Option<String>,
    pub write_permission: WriteScope,
    pub prompt_template: String,
    pub binding: Option<NodeBinding>,
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowNodeKind {
    Triage,
    Proposal,
    Synthesis,
    Review,
    Execute,
    Summarize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum WriteScope {
    ReadOnly,
    SandboxWrite,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct NodeBinding {
    pub device_id: Option<String>,
    pub driver_id: Option<String>,
    pub model_id: Option<String>,
    pub effort: Option<Effort>,
    #[serde(default)]
    pub allow_cross_vendor_fallback: bool,
    #[serde(default)]
    pub allow_unverified_models: bool,
    #[serde(default)]
    pub seats: Vec<arr_types::ExecutionSeat>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowEdge {
    pub id: String,
    pub from: String,
    pub to: String,
    pub condition: Option<WorkflowEdgeCondition>,
    pub label: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowEdgeCondition {
    Always,
    OnApprove,
    OnReject,
    OnDispute,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ReviewGateSpec {
    pub id: String,
    pub label: String,
    pub review_node_id: String,
    pub target_node_id: String,
    pub max_rounds: u32,
    #[serde(default)]
    pub on_exhausted: ReviewGateExhaustion,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub gate_kind: Option<ReviewGate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub risk_ack: Option<ReviewRiskAck>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ReviewRiskAck {
    pub acknowledged_by_user: bool,
    pub include_blocking: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub template_version: Option<u32>,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ReviewGateExhaustion {
    #[default]
    HaltForUser,
    AcceptWithRisk,
    #[serde(rename = "continue")]
    LegacyContinue,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GateDecision {
    Pass,
    Retry,
    Halt,
    AcceptWithRisk,
}

impl ReviewGateSpec {
    pub fn evaluate(&self, verdict: ReviewVerdict, round: u32) -> GateDecision {
        if verdict == ReviewVerdict::Pass {
            return GateDecision::Pass;
        }
        if self.max_rounds == 0 || round < self.max_rounds {
            return GateDecision::Retry;
        }
        match (&self.on_exhausted, &self.risk_ack) {
            (ReviewGateExhaustion::AcceptWithRisk, Some(ack))
                if ack.acknowledged_by_user
                    && (verdict == ReviewVerdict::ChangesRequested
                        || (verdict == ReviewVerdict::Blocking && ack.include_blocking)) =>
            {
                GateDecision::AcceptWithRisk
            }
            _ => GateDecision::Halt,
        }
    }

    pub(super) fn kind(&self) -> ReviewGate {
        self.gate_kind.unwrap_or_else(|| {
            [&self.id, &self.label]
                .into_iter()
                .flat_map(|s| s.split(|c: char| !c.is_ascii_alphanumeric()))
                .find_map(|word| match word.to_ascii_lowercase().as_str() {
                    "r1" => Some(ReviewGate::R1),
                    "r2" => Some(ReviewGate::R2),
                    "r3" => Some(ReviewGate::R3),
                    _ => None,
                })
                .unwrap_or(ReviewGate::R2)
        })
    }
}

pub fn builtin_layout_design_template() -> WorkflowTemplateSpec {
    use WorkflowEdgeCondition::{OnApprove, OnReject};
    use WorkflowNodeKind::*;
    let nodes = [
        (
            "dispatcher",
            "Dispatcher",
            Triage,
            "controller",
            "Assess the request and dispatch independent planning.",
            380.,
            0.,
        ),
        (
            "lead",
            "Lead",
            Proposal,
            "planner",
            "Develop the architecture and design proposal.",
            130.,
            150.,
        ),
        (
            "collaborator",
            "Collaborator",
            Proposal,
            "reviewer",
            "Develop an independent counterproposal.",
            630.,
            150.,
        ),
        (
            "r1",
            "R1",
            Review,
            "reviewer",
            "Cross-review both proposals and identify unresolved differences.",
            380.,
            300.,
        ),
        (
            "synthesis",
            "Synthesis",
            Synthesis,
            "planner",
            "Compare proposals, synthesize the design and issue task cards.",
            380.,
            450.,
        ),
        (
            "r2",
            "R2",
            Review,
            "reviewer",
            "Review each task card for scope and acceptance criteria.",
            380.,
            600.,
        ),
        (
            "executor",
            "Executor",
            Execute,
            "executor",
            "Implement the approved task cards in the sandbox, including requested image assets.",
            380.,
            750.,
        ),
        (
            "r3",
            "R3",
            Review,
            "planner",
            "Review the delivered changes against the approved task cards.",
            380.,
            900.,
        ),
        (
            "summarize",
            "Summarize",
            Summarize,
            "controller",
            "Produce a single account of the results and outstanding decisions.",
            380.,
            1050.,
        ),
    ]
    .into_iter()
    .map(|(id, label, kind, slot, prompt, x, y)| WorkflowNode {
        id: id.into(),
        label: label.into(),
        kind,
        role_slot: Some(slot.into()),
        write_permission: if kind == Execute {
            WriteScope::SandboxWrite
        } else {
            WriteScope::ReadOnly
        },
        prompt_template: prompt.into(),
        binding: None,
        x,
        y,
    })
    .collect();
    let edges = [
        ("dispatcher", "lead", None),
        ("dispatcher", "collaborator", None),
        ("lead", "r1", None),
        ("collaborator", "r1", None),
        ("r1", "lead", Some(OnReject)),
        ("r1", "collaborator", Some(OnReject)),
        ("r1", "synthesis", Some(OnApprove)),
        ("synthesis", "r2", None),
        ("r2", "synthesis", Some(OnReject)),
        ("r2", "executor", Some(OnApprove)),
        ("executor", "r3", None),
        ("r3", "executor", Some(OnReject)),
        ("r3", "summarize", Some(OnApprove)),
    ]
    .into_iter()
    .map(|(from, to, condition)| WorkflowEdge {
        id: format!("{from}-{to}"),
        from: from.into(),
        to: to.into(),
        condition,
        label: None,
    })
    .collect();
    let gates = [
        ("r1-lead", "R1", "r1", "lead"),
        ("r1-collaborator", "R1", "r1", "collaborator"),
        ("r2", "R2", "r2", "synthesis"),
        ("r3", "R3", "r3", "executor"),
    ]
    .into_iter()
    .map(|(id, label, review, target)| ReviewGateSpec {
        id: id.into(),
        label: label.into(),
        review_node_id: review.into(),
        target_node_id: target.into(),
        max_rounds: 2,
        on_exhausted: ReviewGateExhaustion::HaltForUser,
        gate_kind: None,
        risk_ack: None,
    })
    .collect();
    WorkflowTemplateSpec {
        id: BUILTIN_LAYOUT_DESIGN.into(),
        name: "Layout Design".into(),
        description: "Independent proposals, three review gates and a single dispatcher report."
            .into(),
        builtin: true,
        dispatcher: DispatcherPolicy {
            enabled: true,
            summary_model: None,
            effort: None,
        },
        nodes,
        edges,
        gates,
        isolation: IsolationDefaults {
            execution: ExecutionMode::Sandbox,
            write_isolation: WriteIsolationMode::WriteLock,
        },
        updated_at: 0,
    }
}

pub const BUILTIN_KORDOX_STANDARD: &str = "kordox-standard";

/// Display only. The standard state machine owns branching, retries and fan-out.
pub fn builtin_kordox_standard_template() -> WorkflowTemplateSpec {
    use WorkflowEdgeCondition::{OnApprove, OnReject};
    use WorkflowNodeKind::*;

    let nodes = super::plan_driver::STANDARD_NODES
        .into_iter()
        .enumerate()
        .map(|(i, (step, id))| {
            use crate::ipc::dto::StepKind;
            let (label, kind, slot) = match step {
                StepKind::TriageReview => ("Triage", Triage, "controller"),
                StepKind::Proposal => ("Proposal", Proposal, "planner"),
                StepKind::R1Review => ("R1 Review", Review, "reviewer"),
                StepKind::Synthesis => ("Synthesis", Synthesis, "synthesizer"),
                StepKind::R2Review => ("R2 Review", Review, "reviewer"),
                StepKind::CardRevision => ("Card Revision", Synthesis, "synthesizer"),
                StepKind::Execution => ("Execution", Execute, "executor"),
                StepKind::R3Review => ("R3 Review", Review, "planner"),
                StepKind::Summary => ("Summary", Summarize, "controller"),
            };
            WorkflowNode {
                id: id.into(),
                label: label.into(),
                kind,
                role_slot: Some(slot.into()),
                write_permission: if kind == Execute {
                    WriteScope::SandboxWrite
                } else {
                    WriteScope::ReadOnly
                },
                prompt_template: String::new(),
                binding: None,
                x: i as f64 * 240.0,
                y: 0.0,
            }
        })
        .collect();
    let edges = [
        ("triage", "proposal", None),
        ("proposal", "r1", None),
        ("r1", "synthesis", Some(OnApprove)),
        ("r1", "proposal", Some(OnReject)),
        ("synthesis", "r2", None),
        ("r2", "execution", Some(OnApprove)),
        ("r2", "card_revision", Some(OnReject)),
        ("card_revision", "r2", None),
        ("execution", "r3", None),
        ("r3", "summary", Some(OnApprove)),
        ("r3", "execution", Some(OnReject)),
    ]
    .into_iter()
    .map(|(from, to, condition)| WorkflowEdge {
        id: format!("{from}-{to}"),
        from: from.into(),
        to: to.into(),
        condition,
        label: None,
    })
    .collect();
    let gates = [
        (ReviewGate::R1, "r1", "proposal"),
        (ReviewGate::R2, "r2", "card_revision"),
        (ReviewGate::R3, "r3", "execution"),
    ]
    .into_iter()
    .map(|(kind, review, target)| ReviewGateSpec {
        id: format!("{review}-retry"),
        label: format!("{review} retry"),
        review_node_id: review.into(),
        target_node_id: target.into(),
        max_rounds: 0,
        on_exhausted: ReviewGateExhaustion::HaltForUser,
        gate_kind: Some(kind),
        risk_ack: None,
    })
    .collect();
    WorkflowTemplateSpec {
        id: BUILTIN_KORDOX_STANDARD.into(),
        name: "Kordox Standard".into(),
        description: "The built-in orchestration topology.".into(),
        builtin: true,
        dispatcher: DispatcherPolicy {
            enabled: true,
            summary_model: None,
            effort: None,
        },
        nodes,
        edges,
        gates,
        isolation: IsolationDefaults {
            execution: ExecutionMode::Sandbox,
            write_isolation: WriteIsolationMode::default(),
        },
        updated_at: 0,
    }
}

pub fn validate_workflow_template(template: &WorkflowTemplateSpec) -> Result<(), AppError> {
    WorkflowGraph::build(template).map(|_| ())
}

pub fn validate_workflow_template_for_save(
    template: &WorkflowTemplateSpec,
) -> Result<(), AppError> {
    for gate in &template.gates {
        match gate.on_exhausted {
            ReviewGateExhaustion::LegacyContinue => {
                return Err(invalid("The legacy continue policy cannot be saved"));
            }
            ReviewGateExhaustion::AcceptWithRisk
                if !gate
                    .risk_ack
                    .as_ref()
                    .is_some_and(|ack| ack.acknowledged_by_user) =>
            {
                return Err(invalid(
                    "Accepting review risk requires user acknowledgement",
                ));
            }
            _ => (),
        }
    }
    validate_workflow_template(template)
}

pub(crate) fn invalid(message: impl Into<String>) -> AppError {
    AppError::new(ErrorCode::InvalidArgument, message)
}

fn valid_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-'))
}

pub(super) struct Dependency {
    pub from: usize,
    pub condition: WorkflowEdgeCondition,
    pub reviews: Vec<usize>,
}

pub(super) struct GateRegion {
    pub review: usize,
    pub target: usize,
    pub members: HashSet<usize>,
}

pub(super) struct WorkflowGraph {
    pub incoming: Vec<Vec<Dependency>>,
    pub gates: Vec<GateRegion>,
}

impl WorkflowGraph {
    pub fn build(template: &WorkflowTemplateSpec) -> Result<Self, AppError> {
        use WorkflowEdgeCondition::*;
        if !valid_id(&template.id) || template.name.trim().is_empty() {
            return Err(invalid(
                "A workflow requires a valid ID and a nonempty name",
            ));
        }
        let mut ids = HashMap::new();
        for (index, node) in template.nodes.iter().enumerate() {
            if !valid_id(&node.id) || ids.insert(node.id.as_str(), index).is_some() {
                return Err(invalid(format!(
                    "Invalid or duplicate workflow node ID: {}",
                    node.id
                )));
            }
            if !node.x.is_finite() || !node.y.is_finite() || node.prompt_template.contains('\0') {
                return Err(invalid(
                    "Workflow node coordinates and prompt must be valid",
                ));
            }
        }
        if !template.nodes.iter().any(|n| {
            matches!(
                n.kind,
                WorkflowNodeKind::Execute
                    | WorkflowNodeKind::Synthesis
                    | WorkflowNodeKind::Summarize
            )
        }) {
            return Err(invalid("A workflow requires an execution or output node"));
        }
        if template
            .nodes
            .iter()
            .filter(|node| node.write_permission == WriteScope::SandboxWrite)
            .count()
            > 99
        {
            return Err(invalid(
                "Workflow exceeds the sandbox task card limit of 99",
            ));
        }
        let index = |id: &str| {
            ids.get(id)
                .copied()
                .ok_or_else(|| invalid(format!("Unknown workflow node: {id}")))
        };
        let mut gate_ids = HashSet::new();
        let mut gate_pairs = HashSet::new();
        let mut gates = Vec::new();
        for gate in &template.gates {
            let review = index(&gate.review_node_id)?;
            let target = index(&gate.target_node_id)?;
            if gate.id.is_empty()
                || !gate_ids.insert(&gate.id)
                || gate.max_rounds > 5
                || review == target
                || template.nodes[review].kind != WorkflowNodeKind::Review
                || !gate_pairs.insert((review, target))
            {
                return Err(invalid(format!("Invalid review gate: {}", gate.id)));
            }
            gates.push(GateRegion {
                review,
                target,
                members: HashSet::new(),
            });
        }

        let count = template.nodes.len();
        let mut incoming: Vec<Vec<Dependency>> = (0..count).map(|_| Vec::new()).collect();
        let mut forward = vec![Vec::new(); count];
        let mut backward = vec![Vec::new(); count];
        let mut edge_ids = HashSet::new();
        for edge in &template.edges {
            let (from, to) = (index(&edge.from)?, index(&edge.to)?);
            let condition = edge.condition.unwrap_or(Always);
            if edge.id.is_empty()
                || !edge_ids.insert(&edge.id)
                || from == to
                || (condition != Always && template.nodes[from].kind != WorkflowNodeKind::Review)
            {
                return Err(invalid(format!("Invalid workflow edge: {}", edge.id)));
            }
            if matches!(condition, OnReject | OnDispute) && gate_pairs.contains(&(from, to)) {
                continue;
            }
            forward[from].push(to);
            backward[to].push(from);
            incoming[to].push(Dependency {
                from,
                condition,
                reviews: Vec::new(),
            });
        }
        ensure_acyclic(&forward)?;
        for gate in &mut gates {
            let descendants = reachable(&forward, gate.target);
            if !descendants.contains(&gate.review) {
                return Err(invalid("A review gate target must lead to its review node"));
            }
            let ancestors = reachable(&backward, gate.review);
            gate.members = descendants.intersection(&ancestors).copied().collect();
        }

        // Work cannot leave a retry region while its review can still invalidate it.
        for (to, deps) in incoming.iter_mut().enumerate() {
            for dep in deps {
                for gate in &gates {
                    if dep.from != gate.review
                        && gate.members.contains(&dep.from)
                        && !gate.members.contains(&to)
                        && !dep.reviews.contains(&gate.review)
                    {
                        dep.reviews.push(gate.review);
                        forward[gate.review].push(to);
                    }
                }
            }
        }
        ensure_acyclic(&forward)?;
        Ok(Self { incoming, gates })
    }
}

fn reachable(graph: &[Vec<usize>], start: usize) -> HashSet<usize> {
    let mut found = HashSet::new();
    let mut pending = vec![start];
    while let Some(node) = pending.pop() {
        if found.insert(node) {
            pending.extend(&graph[node]);
        }
    }
    found
}

fn ensure_acyclic(graph: &[Vec<usize>]) -> Result<(), AppError> {
    let mut degree = vec![0; graph.len()];
    for &to in graph.iter().flatten() {
        degree[to] += 1;
    }
    let mut ready: VecDeque<_> = (0..graph.len()).filter(|&i| degree[i] == 0).collect();
    let mut visited = 0;
    while let Some(node) = ready.pop_front() {
        visited += 1;
        for &to in &graph[node] {
            degree[to] -= 1;
            if degree[to] == 0 {
                ready.push_back(to);
            }
        }
    }
    if visited != graph.len() {
        return Err(invalid(
            "Workflow dependencies contain an unbounded or interlocking review cycle",
        ));
    }
    Ok(())
}
