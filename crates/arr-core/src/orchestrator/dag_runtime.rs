use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::PathBuf,
    sync::Arc,
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::{
    sync::{mpsc, oneshot, watch},
    task::JoinSet,
};

use crate::{
    aliases::model::AliasConfig,
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ids::new_id,
    ipc::{dto::*, events::EventEnvelope},
    policy::PolicyEngine,
    projects::write_lock::WriteLease,
    runner::contract::{AbortReason, RunProfile},
    runs::{StepOutcome, StepSpawn},
    sandbox::SandboxSeed,
    storage::repo::{
        audit_logs::AuditEntry,
        decisions::{DecisionActor, DecisionResolution, NewDecision},
        orchestration::{DecisionWrite, RunPatch, StepWrite, WorkflowTransition},
        turns::TurnRecord,
    },
};

use super::{
    core::schema::{parse_review, REVIEW_INFO},
    effects::{self, workflow_profile, workflow_role, SlotResolver},
    report,
    runtime::{actor_stopped, invalid, no_subordinates, stale, terminal, ActorHandle, Command},
    workflow::{
        Dependency, ReviewGateExhaustion, WorkflowEdgeCondition as Edge, WorkflowGraph,
        WorkflowNode, WorkflowNodeKind as Kind, WorkflowTemplateSpec, WriteScope,
    },
    Emit, Services,
};

pub(crate) fn execution_mode(
    template: &WorkflowTemplateSpec,
    requested: ExecutionMode,
) -> ExecutionMode {
    if template.isolation.execution == ExecutionMode::PlanOnly {
        ExecutionMode::PlanOnly
    } else {
        requested
    }
}

pub(crate) fn has_writes(template: &WorkflowTemplateSpec, execution: ExecutionMode) -> bool {
    execution == ExecutionMode::Sandbox
        && template
            .nodes
            .iter()
            .any(|node| node.write_permission == WriteScope::SandboxWrite)
}

#[derive(Serialize, Deserialize)]
struct Progress {
    version: u32,
    latest: Vec<Option<u32>>,
    verdicts: Vec<Option<Edge>>,
    rounds: Vec<u32>,
    feedback: BTreeMap<usize, u32>,
    failures: BTreeMap<usize, AppError>,
}

impl Progress {
    fn new(template: &WorkflowTemplateSpec) -> Self {
        Self {
            version: 1,
            latest: vec![None; template.nodes.len()],
            verdicts: vec![None; template.nodes.len()],
            rounds: vec![0; template.gates.len()],
            feedback: BTreeMap::new(),
            failures: BTreeMap::new(),
        }
    }
}

type Finished = (usize, String, Option<StepOutcome>);

pub(super) struct DagScheduler {
    services: Arc<Services>,
    emit: Emit,
    view: OrchestrationRunView,
    turn: TurnRecord,
    base: Option<Arc<AliasConfig>>,
    template: WorkflowTemplateSpec,
    graph: WorkflowGraph,
    progress: Progress,
    lease: Option<WriteLease>,
    active: HashMap<usize, String>,
    jobs: JoinSet<Finished>,
}

impl DagScheduler {
    pub async fn new(
        services: Arc<Services>,
        emit: Emit,
        view: OrchestrationRunView,
        base: Option<Arc<AliasConfig>>,
        lease: Option<WriteLease>,
    ) -> Result<Self, AppError> {
        let turn = services
            .db
            .get_turn(&view.turn_id)
            .await?
            .ok_or_else(actor_stopped)?;
        let (template, checkpoint) = services.db.run_workflow(&view.id).await?;
        let template = template.ok_or_else(|| invalid("Workflow snapshot is missing"))?;
        let graph = WorkflowGraph::build(&template)?;
        let progress = match checkpoint {
            Some(value) => serde_json::from_value::<Progress>(value)
                .map_err(|_| invalid("Could not restore workflow progress"))?,
            None => Progress::new(&template),
        };
        if progress.version != 1
            || progress.latest.len() != template.nodes.len()
            || progress.verdicts.len() != template.nodes.len()
            || progress.rounds.len() != template.gates.len()
        {
            return Err(invalid("Workflow progress does not match its template"));
        }
        Ok(Self {
            services,
            emit,
            view,
            turn,
            base,
            template,
            graph,
            progress,
            lease,
            active: HashMap::new(),
            jobs: JoinSet::new(),
        })
    }

    pub fn spawn(
        mut self,
        mut shutdown: watch::Receiver<bool>,
        ready: Option<oneshot::Sender<Result<(), AppError>>>,
    ) -> ActorHandle {
        let (tx, mut commands) = mpsc::channel(32);
        let task = tokio::spawn(async move {
            let started = if ready.is_some() {
                self.commit(
                    RunPatch::default(),
                    vec![],
                    vec![],
                    vec![],
                    vec![],
                    Some(("workflow_started", json!({"workflowId": self.template.id}))),
                )
                .await
            } else {
                self.recover().await
            };
            if let Some(ready) = ready {
                let _ = ready.send(started.clone());
            }
            let result = match started {
                Ok(()) => self.run(&mut commands, &mut shutdown).await,
                Err(error) => Err(error),
            };
            commands.close();
            let spans: Vec<_> = self.active.drain().map(|(_, id)| id).collect();
            let stopped = effects::stop(&self.services.runs, spans, AbortReason::AppShutdown).await;
            while self.jobs.join_next().await.is_some() {}
            if let Err(error) = result.and(stopped) {
                tracing::error!(run_id = %self.view.id, code = ?error.code, "Workflow scheduler stopped");
            }
        });
        ActorHandle { tx, task }
    }

    async fn run(
        &mut self,
        commands: &mut mpsc::Receiver<Command>,
        shutdown: &mut watch::Receiver<bool>,
    ) -> Result<(), AppError> {
        loop {
            if *shutdown.borrow() || terminal(self.view.state) {
                return Ok(());
            }
            self.advance().await?;
            if terminal(self.view.state) {
                return Ok(());
            }
            tokio::select! {
                biased;
                _ = async { let _ = shutdown.wait_for(|closed| *closed).await; } => return Ok(()),
                command = commands.recv() => match command {
                    Some(Command::Decide(req, config, reply)) => {
                        let _ = reply.send(self.decide(req, config).await);
                    }
                    Some(Command::Cancel(reason, reply)) => {
                        let _ = reply.send(self.cancel(reason).await);
                    }
                    Some(Command::InterruptSubordinates(reply)) => {
                        let _ = reply.send(self.interrupt().await);
                    }
                    None => return Ok(()),
                },
                result = self.jobs.join_next(), if !self.jobs.is_empty() => {
                    let (node, span_id, outcome) = result.ok_or_else(actor_stopped)?.map_err(|_| actor_stopped())?;
                    if self.active.get(&node) == Some(&span_id) {
                        self.active.remove(&node);
                        self.finish(node, &span_id, outcome).await?;
                    }
                }
            }
        }
    }

    fn step(&self, seq: u32) -> Option<&StepView> {
        seq.checked_sub(1)
            .and_then(|index| self.view.steps.get(index as usize))
    }

    fn latest(&self, node: usize) -> Option<&StepView> {
        self.progress.latest[node].and_then(|seq| self.step(seq))
    }

    fn edge_ready(&self, dep: &Dependency) -> bool {
        self.latest(dep.from)
            .is_some_and(|s| matches!(s.state, StepState::Done | StepState::Skipped))
            && dep
                .reviews
                .iter()
                .all(|&review| self.review_finished(review))
            && (self.template.nodes[dep.from].kind != Kind::Review
                || self.review_finished(dep.from))
    }

    fn review_finished(&self, node: usize) -> bool {
        self.progress.verdicts[node].is_some()
            || self
                .latest(node)
                .is_some_and(|s| s.state == StepState::Skipped)
    }

    fn edge_taken(&self, dep: &Dependency) -> bool {
        self.latest(dep.from)
            .is_some_and(|s| s.state == StepState::Done)
            && dep
                .reviews
                .iter()
                .all(|&review| self.progress.verdicts[review].is_some())
            && (dep.condition == Edge::Always
                || self.progress.verdicts[dep.from] == Some(dep.condition))
    }

    async fn advance(&mut self) -> Result<(), AppError> {
        while self.view.state != OrchestrationState::AwaitingDecision {
            if let Some((&node, error)) = self.progress.failures.iter().next() {
                if self.active.is_empty() {
                    let patch = RunPatch {
                        error_code: Some(Some(error.code)),
                        error_message: Some(Some(error.message.clone())),
                        ..RunPatch::default()
                    };
                    self.pause(
                        node,
                        DecisionKind::StepFailure,
                        error.message.clone(),
                        patch,
                    )
                    .await?;
                }
                return Ok(());
            }
            let review = (0..self.template.nodes.len()).find(|&node| {
                self.template.nodes[node].kind == Kind::Review
                    && self.progress.verdicts[node].is_none()
                    && self
                        .latest(node)
                        .is_some_and(|step| step.state == StepState::Done)
            });
            if let Some(review) = review {
                if !self.active.is_empty() {
                    // Drain the current workers before a review can rewind their dependencies.
                    return Ok(());
                }
                self.evaluate_review(review).await?;
                continue;
            }

            let ready: Vec<_> = self
                .graph
                .incoming
                .iter()
                .enumerate()
                .filter_map(|(node, deps)| {
                    (self.progress.latest[node].is_none()
                        && deps.iter().all(|dep| self.edge_ready(dep)))
                    .then_some((
                        node,
                        deps.is_empty() || deps.iter().any(|dep| self.edge_taken(dep)),
                    ))
                })
                .collect();
            if ready.is_empty() {
                if self.active.is_empty() {
                    if self.progress.latest.iter().any(Option::is_none) {
                        return Err(invalid("Workflow dependencies could not be resolved"));
                    }
                    self.complete().await?;
                }
                return Ok(());
            }
            for (node, reachable) in ready {
                let skipped = !reachable
                    || (self.view.execution == ExecutionMode::PlanOnly
                        && self.template.nodes[node].write_permission == WriteScope::SandboxWrite);
                self.dispatch(node, skipped).await?;
                if !self.progress.failures.is_empty() {
                    break;
                }
            }
        }
        Ok(())
    }

    async fn dispatch(&mut self, node: usize, skipped: bool) -> Result<(), AppError> {
        let definition = &self.template.nodes[node];
        let prior: Vec<_> = self.graph.incoming[node]
            .iter()
            .filter(|dep| self.edge_taken(dep))
            .filter_map(|dep| self.latest(dep.from).map(|step| (dep.from, step.clone())))
            .collect();
        let attempt = self
            .view
            .steps
            .iter()
            .filter(|step| {
                step.workflow_node_id.as_deref() == Some(definition.id.as_str())
                    && step.state != StepState::Skipped
            })
            .count() as u32
            + 1;
        let seq = self.view.steps.len() as u32 + 1;
        let now = now_utc_ms();
        let (phase, kind) = step_kind(definition);
        let card = if definition.write_permission == WriteScope::SandboxWrite {
            let ordinal = self.template.nodes[..=node]
                .iter()
                .filter(|node| node.write_permission == WriteScope::SandboxWrite)
                .count();
            let card_key = format!("TC-{ordinal:02}");
            let existing = self.view.task_cards.iter().find(|c| c.card_key == card_key);
            Some(TaskCardView {
                id: existing.map_or_else(new_id, |c| c.id.clone()),
                card_key,
                seq: existing.map_or(self.view.task_cards.len() as u32 + 1, |c| c.seq),
                revision: 1,
                title: definition.label.clone(),
                goal: definition.prompt_template.clone(),
                write_scope: self.turn.refs.clone(),
                acceptance: vec![],
                depends_on: vec![],
                effort_hint: definition
                    .binding
                    .as_ref()
                    .and_then(|binding| binding.effort),
                stage: TaskCardStage::Dispatched,
                r2_result: None,
                r2_note: None,
                exec_state: if skipped {
                    CardExecState::NotRun
                } else {
                    CardExecState::Running
                },
                attempts: if skipped {
                    existing.map_or(0, |card| card.attempts)
                } else {
                    attempt
                },
                r3_limit: R3Limit::Two,
                r3_extra_rounds: 0,
                outputs: vec![],
                updated_at: now,
                rev: 0,
            })
        } else {
            None
        };
        let subject = self
            .graph
            .gates
            .iter()
            .find(|gate| gate.review == node)
            .and_then(|gate| self.latest(gate.target))
            .filter(|s| s.span_id.is_some())
            .or_else(|| prior.first().map(|(_, step)| step));
        let parent_span = subject.and_then(|step| step.span_id.clone());
        let mut step = StepView {
            workflow_node_id: Some(definition.id.clone()),
            id: new_id(),
            seq,
            phase,
            kind,
            role: workflow_role(definition),
            round: attempt,
            attempt,
            task_card_id: card.as_ref().map(|c| c.id.clone()),
            subject_step_id: subject.map(|s| s.id.clone()),
            span_id: None,
            state: if skipped {
                StepState::Skipped
            } else {
                StepState::Pending
            },
            output_summary: None,
            output_error: None,
            created_at: now,
            started_at: None,
            ended_at: skipped.then_some(now),
        };
        let sandbox = card
            .as_ref()
            .map(|c| (c.card_key.clone(), c.write_scope.clone()));
        self.progress.latest[node] = Some(seq);
        let state = (!skipped).then_some(match phase {
            StepPhase::Execution => OrchestrationState::Execution,
            StepPhase::Reporting => OrchestrationState::Reporting,
            _ => OrchestrationState::Planning,
        });
        self.commit(
            RunPatch {
                state,
                ..RunPatch::default()
            },
            vec![write(&step, None)],
            card.into_iter().collect(),
            vec![],
            vec![],
            None,
        )
        .await?;
        if skipped {
            return Ok(());
        }
        match self.queue(node, &step, parent_span, &prior, sandbox).await {
            Ok((queued, mut route)) => {
                let mut routes = self.view.route.clone();
                if let Some(old) = routes
                    .iter_mut()
                    .find(|old| old.workflow_node_id == route.workflow_node_id)
                {
                    if old.alias == route.alias
                        && old.node == route.node
                        && old.effort == route.effort
                    {
                        route.adjustment.clone_from(&old.adjustment);
                    }
                    *old = route;
                }
                step.span_id = Some(queued.started.span_id.clone());
                step.state = StepState::Running;
                self.active.insert(node, queued.started.span_id.clone());
                self.commit(
                    RunPatch {
                        route: Some(routes),
                        ..RunPatch::default()
                    },
                    vec![write(&step, None)],
                    vec![],
                    vec![],
                    vec![],
                    None,
                )
                .await?;
                let started = queued.launch();
                self.jobs
                    .spawn(async move { (node, started.span_id, started.done.await.ok()) });
            }
            Err(error) => self.fail_step(node, step, error).await?,
        }
        Ok(())
    }

    async fn queue(
        &self,
        node: usize,
        step: &StepView,
        parent_span_id: Option<String>,
        prior: &[(usize, StepView)],
        sandbox: Option<(String, Vec<String>)>,
    ) -> Result<(crate::runs::QueuedStep, RouteEntryView), AppError> {
        let base = self
            .base
            .as_ref()
            .ok_or_else(|| invalid("Workflow execution configuration is unavailable"))?;
        let config = PolicyEngine::runtime_config(&self.services.db, base).await?;
        let definition = &self.template.nodes[node];
        let profile = workflow_profile(definition);
        let resolver = SlotResolver {
            db: &self.services.db,
            config: &config,
        };
        let (route, _) = resolver.resolve(&self.template, definition).await?;
        let seed = if let Some((card_key, write_scope)) = sandbox {
            if self.view.execution != ExecutionMode::Sandbox
                || (self.view.write_isolation == WriteIsolationMode::WriteLock
                    && self.lease.is_none())
            {
                return Err(AppError::new(
                    ErrorCode::ExecutionModeForbidden,
                    "Workflow write isolation is missing",
                ));
            }
            let project = self
                .services
                .db
                .get_project(&self.view.project_id)
                .await?
                .ok_or_else(actor_stopped)?;
            let root = PathBuf::from(project.project.root_path);
            crate::preflight::check_write_git(&root, self.view.write_isolation)?;
            Some(SandboxSeed {
                project_root: root,
                run_id: self.view.id.clone(),
                card_key,
                attempt: step.attempt,
                write_scope,
            })
        } else {
            None
        };
        let prompt = self
            .prompt(node, prior, config.limits.max_prompt_bytes as usize)
            .await?;
        let queued = self
            .services
            .runs
            .queue_step(
                &self.services.db,
                config,
                &self.services.runners,
                StepSpawn {
                    turn_id: self.turn.id.clone(),
                    parent_span_id,
                    target: RunTarget {
                        role: route.role,
                        alias: Some(route.alias.clone()),
                        node: Some(route.node.clone()),
                        effort: Some(route.effort),
                    },
                    prompt,
                    refs: if profile == RunProfile::ReadOnlyChat {
                        self.turn.refs.clone()
                    } else {
                        vec![]
                    },
                    profile,
                    seed,
                },
            )
            .await?;
        Ok((queued, route))
    }

    async fn prompt(
        &self,
        node: usize,
        prior: &[(usize, StepView)],
        limit: usize,
    ) -> Result<String, AppError> {
        let def = &self.template.nodes[node];
        let mut prompt = format!(
            "{}\n\nUser request:\n{}",
            def.prompt_template, self.turn.user_prompt
        );
        if def.write_permission == WriteScope::SandboxWrite {
            prompt.push_str("\n\nEdit only the explicitly supplied scope files in the sandbox. Changes require human confirmation before merge.");
        }
        if def.kind == Kind::Review {
            prompt.push_str(&format!("\n\nReturn a fenced {REVIEW_INFO} block with verdict (pass, changes_requested, or blocking), points, and revisedPosition. Judge the supplied work and its sandbox diff."));
        }
        let mut inputs: Vec<_> = self
            .graph
            .gates
            .iter()
            .filter(|gate| gate.review == node)
            .filter_map(|gate| {
                self.latest(gate.target)
                    .map(|step| (self.template.nodes[gate.target].label.as_str(), step))
            })
            .collect();
        inputs.extend(
            prior
                .iter()
                .map(|(i, step)| (self.template.nodes[*i].label.as_str(), step)),
        );
        if let Some(step) = self
            .progress
            .feedback
            .get(&node)
            .and_then(|seq| self.step(*seq))
        {
            inputs.insert(0, ("Review feedback for this retry", step));
        }
        let mut seen = HashSet::new();
        inputs.retain(|(_, step)| seen.insert(&step.id));
        let allowance = (limit / 2).saturating_sub(prompt.len()) / inputs.len().max(1);
        for (label, step) in inputs {
            let Some(id) = &step.span_id else { continue };
            let span = self
                .services
                .db
                .get_span(id)
                .await?
                .ok_or_else(actor_stopped)?
                .view;
            let diff = self
                .services
                .db
                .workflow_step_diff(&self.view.id, &step.id)
                .await?;
            let text = span.final_text.as_deref().unwrap_or_default();
            let budget = allowance.saturating_sub(label.len() + 48);
            let text = clip(text, if diff.is_some() { budget / 2 } else { budget });
            if budget > 0 {
                prompt.push_str(&format!("\n\nUpstream output from {label}:\n{text}"));
                if let Some(diff) = diff {
                    prompt.push_str(&format!(
                        "\nSandbox diff:\n{}",
                        clip(&diff, budget - text.len())
                    ));
                }
            }
        }
        Ok(prompt)
    }

    async fn finish(
        &mut self,
        node: usize,
        id: &str,
        outcome: Option<StepOutcome>,
    ) -> Result<(), AppError> {
        let mut step = self.latest(node).ok_or_else(actor_stopped)?.clone();
        let (span, diff) = match outcome {
            Some(outcome) => (outcome.span, outcome.harvest.map(|report| report.diff)),
            None => (
                self.services
                    .db
                    .get_span(id)
                    .await?
                    .ok_or_else(actor_stopped)?
                    .view,
                None,
            ),
        };
        step.started_at = span.started_at;
        step.ended_at = span.ended_at.or_else(|| Some(now_utc_ms()));
        if span.state != SpanState::Done {
            return self
                .fail_step(node, step, super::runtime::span_error(&span))
                .await;
        }
        step.state = StepState::Done;
        let text = span.final_text.as_deref().unwrap_or_default();
        step.output_summary = Some(clip(text, 4096).into());
        let reviews = (self.template.nodes[node].kind == Kind::Review)
            .then(|| {
                let (verdict, points) = parse_review(text).map_or_else(
                    |_| (ReviewVerdict::Unparsed, Vec::new()),
                    |output| {
                        (
                            output.verdict,
                            output.points.into_iter().map(Into::into).collect(),
                        )
                    },
                );
                ReviewRoundView {
                    id: new_id(),
                    gate: ReviewGate::R2,
                    round: step.round,
                    reviewer_role: if step.role == Role::Claude {
                        Role::Claude
                    } else {
                        Role::Gemini
                    },
                    reviewer_step_id: step.id.clone(),
                    subject_step_id: step.subject_step_id.clone(),
                    task_card_id: None,
                    verdict: Some(verdict),
                    points,
                    authorized_by_decision_id: None,
                    created_at: step.created_at,
                    decided_at: step.ended_at,
                }
            })
            .into_iter()
            .collect();
        let cards = self.update_card(&step, CardExecState::Passed);
        self.commit(
            RunPatch::default(),
            vec![write(&step, diff)],
            cards,
            vec![],
            reviews,
            None,
        )
        .await
    }

    async fn fail_step(
        &mut self,
        node: usize,
        mut step: StepView,
        error: AppError,
    ) -> Result<(), AppError> {
        step.state = StepState::Failed;
        step.ended_at.get_or_insert_with(now_utc_ms);
        step.output_error = Some(error.message.clone());
        let cards = self.update_card(&step, CardExecState::Failed);
        let payload =
            json!({"nodeId": self.template.nodes[node].id, "stepId": step.id, "code": error.code});
        self.progress.failures.insert(node, error);
        self.commit(
            RunPatch::default(),
            vec![write(&step, None)],
            cards,
            vec![],
            vec![],
            Some(("workflow_step_failed", payload)),
        )
        .await
    }

    fn update_card(&self, step: &StepView, state: CardExecState) -> Vec<TaskCardView> {
        self.view
            .task_cards
            .iter()
            .find(|card| Some(&card.id) == step.task_card_id.as_ref())
            .map(|card| TaskCardView {
                exec_state: state,
                ..card.clone()
            })
            .into_iter()
            .collect()
    }

    async fn evaluate_review(&mut self, node: usize) -> Result<(), AppError> {
        let step = self.latest(node).ok_or_else(actor_stopped)?;
        let verdict = self
            .view
            .reviews
            .iter()
            .find(|review| review.reviewer_step_id == step.id)
            .and_then(|review| review.verdict)
            .unwrap_or(ReviewVerdict::Unparsed);
        let seq = step.seq;
        let mut retry = Vec::new();
        let mut halted = Vec::new();
        let mut exhausted = Vec::new();
        if verdict != ReviewVerdict::Pass {
            for (index, _) in self
                .graph
                .gates
                .iter()
                .enumerate()
                .filter(|(_, gate)| gate.review == node)
            {
                let spec = &self.template.gates[index];
                self.progress.rounds[index] += 1;
                if self.progress.rounds[index] < spec.max_rounds {
                    retry.push(index);
                } else {
                    exhausted.push(spec.id.clone());
                    if spec.on_exhausted == ReviewGateExhaustion::HaltForUser {
                        halted.push(spec.label.clone());
                    }
                }
            }
        }
        if !halted.is_empty() {
            return self
                .pause(
                    node,
                    DecisionKind::D4PlanDispute,
                    format!("{} reached the configured review limit.", halted.join(", ")),
                    RunPatch::default(),
                )
                .await;
        }
        let audit = if retry.is_empty() {
            self.progress.verdicts[node] = Some(match verdict {
                ReviewVerdict::Pass => Edge::OnApprove,
                _ if !exhausted.is_empty() => Edge::OnApprove,
                ReviewVerdict::ChangesRequested | ReviewVerdict::Blocking => Edge::OnReject,
                ReviewVerdict::Unparsed => Edge::OnDispute,
            });
            (!exhausted.is_empty()).then(|| {
                (
                    "workflow_review_continued",
                    json!({"gates": exhausted, "reviewStep": seq}),
                )
            })
        } else {
            self.rewind(&retry, seq);
            Some((
                "workflow_review_retried",
                json!({"gates": retry.iter().map(|&i| &self.template.gates[i].id).collect::<Vec<_>>(), "reviewStep": seq}),
            ))
        };
        self.commit(RunPatch::default(), vec![], vec![], vec![], vec![], audit)
            .await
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

    async fn pause(
        &mut self,
        node: usize,
        kind: DecisionKind,
        context: String,
        mut patch: RunPatch,
    ) -> Result<(), AppError> {
        let step = self.latest(node).ok_or_else(actor_stopped)?;
        let mut retry = option(DecisionChoiceKind::RetryStep, "Retry");
        retry.requires_confirm = step.span_id.is_some()
            && self.view.route.iter().any(|r| {
                r.workflow_node_id == step.workflow_node_id && r.runner != RunnerKind::Local
            });
        let mut options = vec![retry, option(DecisionChoiceKind::Stop, "Stop")];
        if kind == DecisionKind::D4PlanDispute {
            options.insert(0, option(DecisionChoiceKind::AcceptCurrent, "Continue"));
        }
        let decision = NewDecision {
            id: new_id(),
            kind,
            task_card_id: step.task_card_id.clone(),
            step_id: Some(step.id.clone()),
            anchor_span_id: step.span_id.clone(),
            title: self.template.nodes[node].label.clone(),
            context,
            options,
        };
        patch.resume_state = Some(Some(self.view.state));
        patch.state = Some(OrchestrationState::AwaitingDecision);
        self.commit(
            patch,
            vec![],
            vec![],
            vec![DecisionWrite::Insert(decision)],
            vec![],
            Some((
                "workflow_awaiting_decision",
                json!({"nodeId": self.template.nodes[node].id, "kind": kind}),
            )),
        )
        .await
    }

    async fn decide(
        &mut self,
        req: OrchDecideReq,
        base: Option<Arc<AliasConfig>>,
    ) -> Result<OrchestrationRunView, AppError> {
        use DecisionChoiceKind::*;
        let decision = self
            .view
            .decisions
            .iter()
            .find(|d| {
                d.state == DecisionState::Pending && d.id == req.decision_id && d.rev == req.rev
            })
            .cloned()
            .ok_or_else(stale)?;
        let choice = decision
            .options
            .iter()
            .find(|o| o.choice == req.choice)
            .ok_or_else(|| invalid("Decision choice is unavailable"))?;
        if choice.requires_confirm
            && !req
                .options
                .as_ref()
                .and_then(|o| o.confirm_new_remote_task)
                .unwrap_or(false)
        {
            return Err(AppError::new(
                ErrorCode::BridgeConfirmRequired,
                "Confirm dispatch of a new remote task",
            ));
        }
        if req
            .note
            .as_ref()
            .is_some_and(|note| note.chars().count() > 2000)
        {
            return Err(super::workflow::invalid(
                "Decision note exceeds 2000 characters",
            ));
        }
        let mut state = self
            .view
            .resume_state
            .unwrap_or(OrchestrationState::Planning);
        if req.choice == Stop {
            state = OrchestrationState::Cancelled;
        } else if self.base.is_none() && base.is_none() {
            return Err(invalid("Workflow execution configuration is unavailable"));
        } else if self.lease.is_none() && has_writes(&self.template, self.view.execution) {
            self.lease = self.services.write_locks.acquire_run(
                &self.view.project_id,
                &self.view.id,
                self.view.execution,
                self.view.write_isolation,
            )?;
        }
        if let Some(base) = base {
            self.base = Some(base);
        }
        if let Some(step) = self
            .view
            .steps
            .iter()
            .find(|s| Some(&s.id) == decision.step_id.as_ref())
        {
            let node = self
                .template
                .nodes
                .iter()
                .position(|node| Some(&node.id) == step.workflow_node_id.as_ref())
                .ok_or_else(stale)?;
            match req.choice {
                AcceptCurrent => self.progress.verdicts[node] = Some(Edge::OnApprove),
                RetryStep if decision.kind == DecisionKind::D4PlanDispute => {
                    let retry: Vec<_> = self
                        .graph
                        .gates
                        .iter()
                        .enumerate()
                        .filter(|(_, gate)| gate.review == node)
                        .map(|(i, _)| i)
                        .collect();
                    for &index in &retry {
                        self.progress.rounds[index] = 0;
                    }
                    self.rewind(&retry, step.seq);
                }
                RetryStep => {
                    self.progress.failures.remove(&node);
                    self.progress.latest[node] = None;
                }
                _ => (),
            }
        }
        let resolution = DecisionWrite::Resolve {
            id: decision.id.clone(),
            expected_rev: decision.rev,
            resolution: DecisionResolution {
                choice: req.choice,
                choice_json: None,
                note: req.note,
                actor: DecisionActor::User,
            },
        };
        self.commit(
            RunPatch {
                state: Some(state),
                error_code: (req.choice != Stop).then_some(None),
                error_message: (req.choice != Stop).then_some(None),
                ..RunPatch::default()
            },
            vec![],
            vec![],
            vec![resolution],
            vec![],
            Some((
                "workflow_decision_resolved",
                json!({"decisionId": decision.id, "choice": req.choice}),
            )),
        )
        .await?;
        Ok(self.view.clone())
    }

    async fn stop_nodes(
        &mut self,
        nodes: &[usize],
    ) -> Result<(Vec<StepWrite>, Vec<TaskCardView>), AppError> {
        effects::stop(
            &self.services.runs,
            nodes
                .iter()
                .filter_map(|node| self.active.get(node).cloned()),
            AbortReason::UserCancel,
        )
        .await?;
        let mut updates = Vec::new();
        let mut cards = Vec::new();
        for &node in nodes {
            self.active.remove(&node);
            let mut step = self.latest(node).ok_or_else(actor_stopped)?.clone();
            if let Some(span) = match &step.span_id {
                Some(id) => self.services.db.get_span(id).await?,
                None => None,
            } {
                step.started_at = span.view.started_at;
                step.ended_at = span.view.ended_at;
            }
            step.ended_at.get_or_insert_with(now_utc_ms);
            step.state = StepState::Cancelled;
            cards.extend(self.update_card(&step, CardExecState::Cancelled));
            updates.push(write(&step, None));
        }
        Ok((updates, cards))
    }

    async fn cancel(&mut self, reason: Option<String>) -> Result<(), AppError> {
        let nodes: Vec<_> = self.active.keys().copied().collect();
        let (steps, cards) = self.stop_nodes(&nodes).await?;
        let decisions = self
            .view
            .decisions
            .iter()
            .filter(|d| d.state == DecisionState::Pending)
            .map(|d| DecisionWrite::Supersede {
                id: d.id.clone(),
                expected_rev: d.rev,
            })
            .collect();
        self.commit(
            RunPatch {
                state: Some(OrchestrationState::Cancelled),
                error_code: Some(Some(ErrorCode::CancelledByUser)),
                error_message: reason.map(Some),
                ..RunPatch::default()
            },
            steps,
            cards,
            decisions,
            vec![],
            Some(("workflow_cancelled", json!({"spanCount": nodes.len()}))),
        )
        .await
    }

    async fn interrupt(&mut self) -> Result<(), AppError> {
        let nodes: Vec<_> = self
            .active
            .keys()
            .copied()
            .filter(|&node| {
                matches!(
                    workflow_role(&self.template.nodes[node]),
                    Role::Codex | Role::Gemini
                ) || self.template.nodes[node].write_permission == WriteScope::SandboxWrite
            })
            .collect();
        if nodes.is_empty() {
            return Err(no_subordinates());
        }
        let (steps, cards) = self.stop_nodes(&nodes).await?;
        for &node in &nodes {
            self.progress.failures.insert(
                node,
                AppError::new(
                    ErrorCode::CancelledByUser,
                    "Workflow step interrupted by the user",
                ),
            );
        }
        self.commit(
            RunPatch::default(),
            steps,
            cards,
            vec![],
            vec![],
            Some(("interrupt_subordinates", json!({"spanCount": nodes.len()}))),
        )
        .await
    }

    async fn recover(&mut self) -> Result<(), AppError> {
        let mut steps = Vec::new();
        let mut cards = Vec::new();
        for node in 0..self.template.nodes.len() {
            let Some(mut step) = self
                .latest(node)
                .filter(|s| matches!(s.state, StepState::Pending | StepState::Running))
                .cloned()
            else {
                continue;
            };
            if let Some(id) = &step.span_id {
                let span = self
                    .services
                    .db
                    .get_span(id)
                    .await?
                    .ok_or_else(actor_stopped)?
                    .view;
                if span.state == SpanState::Done {
                    self.finish(node, id, None).await?;
                    continue;
                }
                step.started_at = span.started_at;
                step.ended_at = span.ended_at;
            }
            self.progress.latest[node] = None;
            step.state = StepState::Cancelled;
            step.output_error = Some("Workflow step interrupted by application restart".into());
            step.ended_at.get_or_insert_with(now_utc_ms);
            cards.extend(self.update_card(&step, CardExecState::Cancelled));
            steps.push(write(&step, None));
        }
        let mut patch = RunPatch::default();
        let mut decisions = Vec::new();
        if self.view.state != OrchestrationState::AwaitingDecision {
            patch.state = Some(OrchestrationState::AwaitingDecision);
            patch.resume_state = Some(Some(self.view.state));
            let mut resume = option(DecisionChoiceKind::Resume, "Resume");
            resume.requires_confirm = self
                .view
                .route
                .iter()
                .any(|r| r.runner != RunnerKind::Local);
            decisions.push(DecisionWrite::Insert(NewDecision {
                id: new_id(),
                kind: DecisionKind::AppRestarted,
                task_card_id: None,
                step_id: None,
                anchor_span_id: None,
                title: "Workflow interrupted".into(),
                context: "Resume from the last committed workflow step.".into(),
                options: vec![resume, option(DecisionChoiceKind::Stop, "Stop")],
            }));
        }
        if !steps.is_empty() || !decisions.is_empty() {
            self.commit(patch, steps, cards, decisions, vec![], None)
                .await?;
        }
        Ok(())
    }

    async fn complete(&mut self) -> Result<(), AppError> {
        let final_step = (0..self.template.nodes.len())
            .filter_map(|node| {
                let step = self
                    .latest(node)
                    .filter(|step| step.state == StepState::Done)?;
                let kind = self.template.nodes[node].kind;
                (kind != Kind::Review).then_some((kind == Kind::Summarize, step))
            })
            .max_by_key(|(summary, step)| (*summary, step.seq))
            .map(|(_, step)| step);
        let span = match final_step.and_then(|step| step.span_id.as_deref()) {
            Some(id) => self.services.db.get_span(id).await?,
            None => None,
        };
        let summary = span.as_ref().and_then(|s| {
            s.view
                .final_text
                .as_deref()
                .map(|text| (text, s.view.id.as_str()))
        });
        let id = report::publish(&self.services.db, &self.view, summary).await?;
        self.commit(
            RunPatch {
                state: Some(OrchestrationState::Completed),
                summary_span_id: Some(id),
                ..RunPatch::default()
            },
            vec![],
            vec![],
            vec![],
            vec![],
            Some((
                "workflow_completed",
                json!({"workflowId": self.template.id}),
            )),
        )
        .await
    }

    async fn commit(
        &mut self,
        mut patch: RunPatch,
        steps: Vec<StepWrite>,
        cards: Vec<TaskCardView>,
        decisions: Vec<DecisionWrite>,
        reviews: Vec<ReviewRoundView>,
        audit: Option<(&str, Value)>,
    ) -> Result<(), AppError> {
        patch.workflow = Some(WorkflowTransition {
            progress: serde_json::to_value(&self.progress)
                .map_err(|_| invalid("Could not encode workflow progress"))?,
            audit: audit.map(|(action, payload)| AuditEntry {
                actor: if matches!(
                    action,
                    "workflow_cancelled" | "interrupt_subordinates" | "workflow_decision_resolved"
                ) {
                    "user"
                } else {
                    "orchestrator"
                }
                .into(),
                action: action.into(),
                subject_type: Some("run".into()),
                subject_id: Some(self.view.id.clone()),
                payload: Some(payload),
            }),
        });
        self.services
            .db
            .apply_transition(
                &self.view.id,
                self.view.rev,
                patch,
                steps,
                cards,
                decisions,
                reviews,
            )
            .await?;
        self.view = self.services.db.get_run_view(&self.view.id).await?;
        if terminal(self.view.state) && self.active.is_empty() {
            self.lease.take();
        }
        (self.emit)(EventEnvelope::new(self.view.clone()));
        Ok(())
    }
}

fn write(step: &StepView, diff: Option<String>) -> StepWrite {
    StepWrite {
        step: step.clone(),
        output_json: diff.map(|diff| json!({"summary": step.output_summary, "diff": diff})),
    }
}

fn option(choice: DecisionChoiceKind, label: &str) -> DecisionOption {
    DecisionOption {
        choice,
        label: label.into(),
        recommended: false,
        requires_confirm: false,
        disabled_reason: None,
    }
}

fn step_kind(node: &WorkflowNode) -> (StepPhase, StepKind) {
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

fn clip(value: &str, limit: usize) -> &str {
    &value[..value.floor_char_boundary(limit.min(value.len()))]
}
