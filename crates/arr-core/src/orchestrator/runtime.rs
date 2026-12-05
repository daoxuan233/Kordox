//! Per-run mailbox and the transactional projection of the core state machine.

use std::{
    collections::{HashMap, VecDeque},
    path::PathBuf,
    sync::Arc,
};

use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::{
    sync::{mpsc, oneshot, watch},
    task::{JoinHandle, JoinSet},
};

use crate::{
    aliases::model::AliasConfig,
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ids::new_id,
    ipc::{
        dto::{
            DecisionChoiceKind, DecisionKind, DecisionState, DecisionView, ExecutionMode,
            OrchDecideReq, OrchestrationRunView, OrchestrationState as State, ReviewConfig,
            ReviewRoundView, ReviewVerdict, Role, RouteEntryView, RoutePins, SpanState, SpanView,
            StepKind, StepState, StepView, TaskCardView, TriageView, VerifiedLevel,
        },
        events::EventEnvelope,
    },
    projects::write_lock::WriteLease,
    runner::contract::{AbortReason, RunProfile, RunnerKind},
    runs::{StepOutcome, StepStarted},
    storage::repo::{
        audit_logs::AuditEntry,
        decisions::{DecisionActor, DecisionResolution, NewDecision},
        orchestration::{DecisionWrite, RunPatch, RunRecord, StepWrite},
        turns::TurnRecord,
    },
};

use super::{
    core::{
        self, rules::EffortMax, schema::CardVerdict, triage::Triage, Decision, DecisionId,
        DecisionInput, Effect, Event, Reply, RulesConfig, RunSnapshot, SandboxPlacement,
        SpanBinding, Step, StepFailure, StepId, StepOutput, StepToken, Transition,
    },
    effects, report, Emit, Services,
};

pub(super) enum Command {
    Decide(
        OrchDecideReq,
        Option<Arc<AliasConfig>>,
        oneshot::Sender<Result<OrchestrationRunView, AppError>>,
    ),
    Cancel(Option<String>, oneshot::Sender<Result<(), AppError>>),
    InterruptSubordinates(oneshot::Sender<Result<(), AppError>>),
}

pub(super) struct ActorHandle {
    pub tx: mpsc::Sender<Command>,
    pub task: JoinHandle<()>,
}

type StepKey = (usize, usize);
type Finished = (StepToken, String, Option<StepOutcome>);

pub(super) struct Actor {
    services: Arc<Services>,
    emit: Emit,
    config: Option<Arc<AliasConfig>>,
    view: OrchestrationRunView,
    pins: RoutePins,
    turn: TurnRecord,
    snapshot: RunSnapshot,
    journal: Journal,
    diffs: HashMap<usize, String>,
    recovery: Option<DecisionView>,
    jobs: JoinSet<Finished>,
    active: HashMap<StepKey, String>,
    write_lease: Option<WriteLease>,
}

impl Actor {
    pub async fn new(
        services: Arc<Services>,
        emit: Emit,
        record: RunRecord,
        config: Option<Arc<AliasConfig>>,
        triage: Triage,
        write_lease: Option<WriteLease>,
    ) -> Result<Self, AppError> {
        let turn = services
            .db
            .get_turn(&record.view.turn_id)
            .await?
            .ok_or_else(|| {
                AppError::new(ErrorCode::NotFound, "Orchestration turn was not found")
            })?;
        let journal = Journal::new(triage.clone());
        let snapshot = RunSnapshot::new(record.view.execution, triage);
        Ok(Self {
            services,
            emit,
            config,
            view: record.view,
            pins: record.pins,
            turn,
            snapshot,
            journal,
            diffs: HashMap::new(),
            recovery: None,
            jobs: JoinSet::new(),
            active: HashMap::new(),
            write_lease,
        })
    }

    pub async fn take_over(
        services: Arc<Services>,
        emit: Emit,
        view: OrchestrationRunView,
        config: Option<Arc<AliasConfig>>,
    ) -> Result<Self, AppError> {
        let recovered = view
            .decisions
            .iter()
            .find(|d| d.state == DecisionState::Pending && d.kind == DecisionKind::AppRestarted)
            .ok_or_else(actor_stopped)?
            .clone();
        let mut record = services
            .db
            .active_runs()
            .await?
            .into_iter()
            .find(|r| r.view.id == view.id)
            .ok_or_else(actor_stopped)?;
        let initial = view.triage.clone().ok_or_else(recovery_error)?;
        record.view = view;
        let config = config.filter(|c| c.revision == record.view.aliases_revision);
        let lease = services.write_locks.acquire_run(
            &record.view.project_id,
            &record.view.id,
            record.view.execution,
            record.view.write_isolation,
        )?;
        let mut actor = Self::new(
            services,
            emit,
            record,
            config,
            restore_triage(initial),
            lease,
        )
        .await?;
        if !actor.view.steps.is_empty() {
            let (journal, diffs) =
                read_checkpoint(actor.services.runs.db_path.clone(), actor.view.id.clone()).await?;
            let spans: HashMap<_, _> = actor
                .services
                .db
                .list_spans(&actor.view.session_id)
                .await?
                .into_iter()
                .filter(|s| s.view.turn_id == actor.view.turn_id)
                .map(|s| (s.view.id.clone(), s.view.final_text))
                .collect();
            actor.snapshot = RunSnapshot::new(
                actor.view.execution,
                restore_triage(journal.initial.clone()),
            );
            for entry in &journal.events {
                let text = match &entry.action {
                    Action::Finish {
                        observed: Some(observed),
                        ..
                    } => spans
                        .get(&observed.span_id)
                        .ok_or_else(recovery_error)?
                        .as_deref(),
                    _ => None,
                };
                actor.snapshot = entry.apply(&actor.snapshot, &actor.view.review, text)?.next;
            }
            actor.journal = journal;
            actor.diffs = diffs;
        }
        // Storage's restart card wraps the last committed state; it may
        // supersede an unresolved human decision. Do not lose that decision.
        let already_projected = actor
            .snapshot
            .pending_decision()
            .and_then(|d| actor.journal.decision_ids.get(d.id.0 - 1))
            .is_some_and(|id| id == &recovered.id);
        actor.recovery = (!already_projected).then_some(recovered);
        Ok(actor)
    }

    pub fn spawn(
        mut self,
        mut shutdown: watch::Receiver<bool>,
        ready: Option<oneshot::Sender<Result<(), AppError>>>,
    ) -> ActorHandle {
        let (tx, mut rx) = mpsc::channel(32);
        let task = tokio::spawn(async move {
            let result = self.run(&mut rx, &mut shutdown, ready).await;
            rx.close();
            let spans: Vec<_> = self.active.drain().map(|(_, id)| id).collect();
            let stopped = effects::stop(&self.services.runs, spans, AbortReason::AppShutdown).await;
            // Job notifications own no actor state. Drain them after the
            // workers release their process and storage handles.
            while self.jobs.join_next().await.is_some() {}
            if let Err(err) = result.and(stopped) {
                tracing::error!(run_id = %self.view.id, code = ?err.code, "Orchestration actor stopped");
            }
        });
        ActorHandle { tx, task }
    }

    async fn run(
        &mut self,
        rx: &mut mpsc::Receiver<Command>,
        shutdown: &mut watch::Receiver<bool>,
        ready: Option<oneshot::Sender<Result<(), AppError>>>,
    ) -> Result<(), AppError> {
        if let Some(ready) = ready {
            let result = self.apply(Action::Start, None).await;
            let _ = ready.send(result.as_ref().map(|_| ()).map_err(Clone::clone));
            self.drive(result?).await?;
        }
        while !terminal(self.view.state) {
            tokio::select! {
                biased;
                _ = async { let _ = shutdown.wait_for(|closed| *closed).await; } => break,
                command = rx.recv() => match command {
                    Some(Command::Decide(req, config, reply)) => {
                        let result = self.decide(req, config).await;
                        if result.is_ok() {
                            self.release_if_terminal();
                        }
                        let _ = reply.send(result);
                    }
                    Some(Command::Cancel(reason, reply)) => {
                        let result = self.cancel(reason).await;
                        if result.is_ok() {
                            self.release_if_terminal();
                        }
                        let _ = reply.send(result);
                    }
                    Some(Command::InterruptSubordinates(reply)) => {
                        let result = self.interrupt_subordinates().await;
                        let _ = reply.send(result);
                    }
                    None => break,
                },
                result = self.jobs.join_next(), if !self.jobs.is_empty() => {
                    let (step, id, outcome) = result.ok_or_else(actor_stopped)?.map_err(|_| actor_stopped())?;
                    self.active.remove(&key(step));
                    if self.snapshot.step(step.id).is_some_and(|s| s.spawn.token == step && active(s)) {
                        let effects = self.finish(step, &id, outcome).await?;
                        self.drive(effects).await?;
                    }
                }
            }
        }
        Ok(())
    }

    fn release_if_terminal(&mut self) {
        if terminal(self.view.state) {
            self.write_lease.take();
        }
    }

    async fn finish(
        &mut self,
        step: StepToken,
        id: &str,
        outcome: Option<StepOutcome>,
    ) -> Result<Vec<Effect>, AppError> {
        let span = match outcome {
            Some(StepOutcome { span, harvest, .. }) => {
                if let Some(harvest) = harvest {
                    self.diffs.insert(step.id.0, harvest.diff);
                }
                span
            }
            None => {
                self.services
                    .db
                    .get_span(id)
                    .await?
                    .ok_or_else(actor_stopped)?
                    .view
            }
        };
        let failure = if span.state == SpanState::Done {
            None
        } else {
            Some(span_error(&span))
        };
        self.apply(
            Action::Finish {
                step: key(step),
                observed: Some(Observed::new(step, &span)),
                failure,
            },
            span.final_text.as_deref(),
        )
        .await
    }

    async fn drive(&mut self, effects: Vec<Effect>) -> Result<(), AppError> {
        let mut effects: VecDeque<_> = effects.into();
        while let Some(effect) = effects.pop_front() {
            match effect {
                Effect::Spawn(spawn) => {
                    let config = self.config.clone().ok_or_else(config_changed)?;
                    let token = key(spawn.token);
                    let queued = effects::spawn(
                        &self.services,
                        config,
                        &spawn,
                        effects::StepContext {
                            view: &self.view,
                            turn: &self.turn,
                            run: &self.snapshot,
                            diffs: &self.diffs,
                            pins: &self.pins,
                        },
                    )
                    .await;
                    match queued {
                        Ok(queued) => {
                            let started = &queued.started;
                            self.snapshot
                                .assign_transport(spawn.token, started.runner.clone());
                            self.active.insert(token, started.span_id.clone());
                            effects.extend(
                                self.apply(
                                    Action::Bind {
                                        step: token,
                                        span_id: started.span_id.clone(),
                                        runner: started.runner.clone(),
                                        work: (spawn.spec.profile() == RunProfile::SandboxWrite)
                                            .then(|| started.work_dir.clone()),
                                    },
                                    None,
                                )
                                .await?,
                            );
                            let StepStarted { span_id, done, .. } = queued.launch();
                            self.jobs
                                .spawn(async move { (spawn.token, span_id, done.await.ok()) });
                        }
                        Err(failure) => effects.extend(
                            self.apply(
                                Action::Finish {
                                    step: token,
                                    observed: None,
                                    failure: Some(failure),
                                },
                                None,
                            )
                            .await?,
                        ),
                    }
                }
                Effect::CancelSpans(spans) => {
                    let result =
                        effects::stop(&self.services.runs, spans, AbortReason::UserCancel).await;
                    self.refresh_harvests().await?;
                    result?;
                }
                // These are projected with the transition, not executed twice.
                Effect::Skip(_)
                | Effect::PersistCards(_)
                | Effect::CreateDecision(_)
                | Effect::SetReply(_)
                | Effect::EmitRun => (),
            }
        }
        Ok(())
    }

    async fn refresh_harvests(&mut self) -> Result<(), AppError> {
        let view = self.services.db.get_run_view(&self.view.id).await?;
        if view.task_cards.iter().map(|c| c.outputs.len()).ne(self
            .view
            .task_cards
            .iter()
            .map(|c| c.outputs.len()))
        {
            // Cancellation records terminal state before stopping the workers.
            // Give the last, newly harvested outputs a newer event revision.
            self.services
                .db
                .apply_transition(
                    &view.id,
                    view.rev,
                    RunPatch::default(),
                    vec![],
                    vec![],
                    vec![],
                    vec![],
                )
                .await?;
            self.publish_view().await?;
        }
        Ok(())
    }

    async fn apply(&mut self, action: Action, text: Option<&str>) -> Result<Vec<Effect>, AppError> {
        let mut entry = self.log(action);
        let mut transition = entry.apply(&self.snapshot, &self.view.review, text)?;
        let mut route = None;
        if transition.next.triage.level != self.snapshot.triage.level {
            let config = self.config.as_ref().ok_or_else(config_changed)?;
            let (resolved, issues) = effects::routes(
                config,
                transition.next.triage.level,
                self.view.mode,
                &self.pins,
                self.view.execution == ExecutionMode::Sandbox,
            );
            if let Some(err) = issues.into_iter().next() {
                // Boundary review is advisory; never strand a run on a tier
                // that was not usable with the original settings snapshot.
                if let Action::Finish { failure, .. } = &mut entry.action {
                    *failure = Some(err);
                }
                transition = entry.apply(&self.snapshot, &self.view.review, text)?;
            } else {
                route = Some(resolved);
            }
        }
        let mut journal = self.journal.clone();
        journal.events.push(entry);
        self.commit(transition, journal, route, None).await
    }

    fn log(&self, action: Action) -> Logged {
        let effort = self
            .config
            .as_ref()
            .map(|c| effects::effort_max(c, &self.view.route))
            .unwrap_or_default();
        Logged {
            at: now_utc_ms(),
            max_allowed: effort.allowed,
            max_verified: effort.verified,
            action,
        }
    }

    async fn decide(
        &mut self,
        req: OrchDecideReq,
        config: Option<Arc<AliasConfig>>,
    ) -> Result<OrchestrationRunView, AppError> {
        let decision = self
            .view
            .decisions
            .iter()
            .find(|d| {
                d.id == req.decision_id && d.rev == req.rev && d.state == DecisionState::Pending
            })
            .ok_or_else(stale)?
            .clone();
        if self.config.is_none() {
            self.config = config.filter(|c| c.revision == self.view.aliases_revision);
        }
        if req
            .note
            .as_ref()
            .is_some_and(|note| note.chars().count() > 2000)
        {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "Decision note exceeds 2000 characters",
            ));
        }
        let mut input = DecisionInput::default();
        if let Some(options) = req.options {
            input.effort_max = options.effort_max.unwrap_or(false);
            input.confirm_new_remote_task = options.confirm_new_remote_task.unwrap_or(false);
        }
        let mut command = Decide {
            id: 0,
            rev: req.rev,
            choice: req.choice,
            effort_max: input.effort_max,
            confirm_remote: input.confirm_new_remote_task,
            note: req.note,
        };
        let effects = if self.recovery.is_some() {
            self.recover(decision, command).await?
        } else {
            command.id = self
                .journal
                .decision_ids
                .iter()
                .position(|id| id == &decision.id)
                .ok_or_else(stale)?
                + 1;
            if !matches!(command.choice, DecisionChoiceKind::Stop) && self.config.is_none() {
                return Err(config_changed());
            }
            self.apply(Action::Decide(command), None).await?
        };
        self.drive(effects).await?;
        Ok(self.view.clone())
    }

    async fn observations(&self) -> Result<Vec<Observed>, AppError> {
        let mut observations = Vec::new();
        for step in self.snapshot.steps.iter().filter(|s| active(s)) {
            if let Some(binding) = step.current_span() {
                let span = self
                    .services
                    .db
                    .get_span(&binding.span_id)
                    .await?
                    .ok_or_else(recovery_error)?
                    .view;
                observations.push(Observed::new(step.spawn.token, &span));
            }
        }
        Ok(observations)
    }

    async fn cancel(&mut self, reason: Option<String>) -> Result<(), AppError> {
        let action = Action::Cancel {
            reason,
            observed: self.observations().await?,
        };
        let recovery = self.recovery.as_ref().map(|card| DecisionWrite::Supersede {
            id: card.id.clone(),
            expected_rev: card.rev,
        });
        let entry = self.log(action);
        let transition = entry.apply(&self.snapshot, &self.view.review, None)?;
        let mut journal = self.journal.clone();
        journal.events.push(entry);
        let effects = self.commit(transition, journal, None, recovery).await?;
        self.recovery = None;
        self.drive(effects).await
    }

    async fn interrupt_subordinates(&mut self) -> Result<(), AppError> {
        let mut observed = Vec::new();
        for step in self
            .snapshot
            .steps
            .iter()
            .filter(|step| matches!(step.spawn.spec.role, Role::Codex | Role::Gemini))
        {
            let token = step.spawn.token;
            if let Some(id) = self.active.get(&key(token)) {
                let span = self
                    .services
                    .db
                    .get_span(id)
                    .await?
                    .ok_or_else(recovery_error)?
                    .view;
                if matches!(
                    span.state,
                    SpanState::Queued | SpanState::Running | SpanState::WaitingUser
                ) {
                    observed.push(Observed::new(token, &span));
                }
            }
        }
        if observed.is_empty() {
            return Err(no_subordinates());
        }
        let span_count = observed.len();
        let effects = self
            .apply(Action::InterruptSubordinates { observed }, None)
            .await?;
        let stopped = self.drive(effects).await;
        let audited = self
            .services
            .db
            .append_audit_log(AuditEntry {
                actor: "user".into(),
                action: "interrupt_subordinates".into(),
                subject_type: Some("run".into()),
                subject_id: Some(self.view.id.clone()),
                payload: Some(json!({"spanCount": span_count})),
            })
            .await;
        stopped.and(audited.map(|_| ()))
    }

    async fn recover(
        &mut self,
        decision: DecisionView,
        mut command: Decide,
    ) -> Result<Vec<Effect>, AppError> {
        let mut journal = self.journal.clone();
        let resolution = Some(DecisionWrite::Resolve {
            id: decision.id.clone(),
            expected_rev: decision.rev,
            resolution: command.resolution(),
        });
        let observed = self.observations().await?;
        let mut explicit = resolution;
        let transition = match command.choice {
            DecisionChoiceKind::Stop if !command.effort_max => {
                let entry = self.log(Action::Cancel {
                    reason: Some("User stopped the orchestration".into()),
                    observed,
                });
                let next = entry.apply(&self.snapshot, &self.view.review, None)?;
                journal.events.push(entry);
                next
            }
            DecisionChoiceKind::Resume if !command.effort_max => {
                self.config.as_ref().ok_or_else(config_changed)?;
                let check_remote = observed.iter().any(|o| {
                    self.snapshot
                        .step(StepId(o.step.0))
                        .is_some_and(|s| s.spawn.spec.role == Role::Claude)
                });
                if (check_remote
                    || decision
                        .options
                        .iter()
                        .any(|o| o.choice == command.choice && o.requires_confirm))
                    && !command.confirm_remote
                {
                    return Err(AppError::new(
                        ErrorCode::InvalidArgument,
                        "Verify the former remote task in the transport console before starting a new one",
                    ));
                }
                if self.snapshot.review.is_none() {
                    let entry = self.log(Action::Start);
                    let next = entry.apply(&self.snapshot, &self.view.review, None)?;
                    journal.events.push(entry);
                    next
                } else if let Some((logged, next)) = self.recover_reply(&observed).await? {
                    journal.events.push(logged);
                    next
                } else {
                    let entry = self.log(Action::Restart { observed });
                    let restarted = entry.apply(&self.snapshot, &self.view.review, None)?;
                    journal.events.push(entry);
                    if self.snapshot.pending_decision().is_some() {
                        // Re-present the previous human gate rather than treating
                        // Resume as consent for the superseded decision.
                        restarted
                    } else {
                        let pending = restarted
                            .next
                            .pending_decision()
                            .ok_or_else(recovery_error)?;
                        command.id = pending.id.0;
                        journal.decision_ids.push(decision.id);
                        explicit = None; // The generated core decision resolves this same SQL row.
                        let resume = self.log(Action::Decide(command));
                        let next = resume.apply(&restarted.next, &self.view.review, None)?;
                        journal.events.push(resume);
                        next
                    }
                }
            }
            _ => return Err(invalid("Choice is not offered for a restart decision")),
        };
        let effects = self.commit(transition, journal, None, explicit).await?;
        self.recovery = None;
        Ok(effects)
    }

    async fn recover_reply(
        &self,
        observed: &[Observed],
    ) -> Result<Option<(Logged, Transition)>, AppError> {
        if self.snapshot.state != State::Reporting {
            return Ok(None);
        }
        let turn = self
            .services
            .db
            .get_turn(&self.view.turn_id)
            .await?
            .ok_or_else(recovery_error)?;
        if turn.reply_text.is_none() {
            return Ok(None);
        }
        // The reply write can survive a crash before the terminal transition.
        // Reuse that summary; do not call the controller or write the turn again.
        let step = self
            .snapshot
            .steps
            .iter()
            .find(|s| active(s) && s.spawn.spec.kind == StepKind::Summary)
            .ok_or_else(recovery_error)?
            .spawn
            .token;
        let entry = self.log(Action::Finish {
            step: key(step),
            observed: observed.iter().find(|o| o.step == key(step)).cloned(),
            failure: turn.reply_span_id.is_none().then(|| {
                AppError::new(
                    ErrorCode::AppRestarted,
                    "Summary used the fallback before restart",
                )
            }),
        });
        let result = entry.apply(
            &self.snapshot,
            &self.view.review,
            turn.reply_text.as_deref(),
        )?;
        Ok(Some((entry, result)))
    }

    async fn publish_view(&mut self) -> Result<(), AppError> {
        self.view = self.services.db.get_run_view(&self.view.id).await?;
        if self.active.is_empty() {
            self.release_if_terminal();
        }
        (self.emit)(EventEnvelope::new(self.view.clone()));
        Ok(())
    }

    async fn commit(
        &mut self,
        transition: Transition,
        mut journal: Journal,
        route: Option<Vec<RouteEntryView>>,
        explicit_decision: Option<DecisionWrite>,
    ) -> Result<Vec<Effect>, AppError> {
        let Transition { next, effects } = transition;
        let ids = Ids::new(&self.view, &next);
        let decisions = self.decision_writes(&next, &ids, &mut journal, explicit_decision)?;
        let cards = next
            .cards
            .iter()
            .enumerate()
            .filter(|(index, card)| self.snapshot.cards.get(*index) != Some(card))
            .map(|(index, card)| TaskCardView {
                id: ids.cards[card.draft.key.as_str()].clone(),
                card_key: card.draft.key.clone(),
                seq: (index + 1) as u32,
                revision: card.revision,
                title: card.draft.title.clone(),
                goal: card.draft.goal.clone(),
                write_scope: card.draft.write_scope.clone(),
                acceptance: card.draft.acceptance.clone(),
                depends_on: card.draft.depends_on.clone(),
                effort_hint: card.draft.effort_hint,
                stage: card.stage,
                r2_result: card.r2_result,
                r2_note: card.r2_note.clone(),
                exec_state: card.exec_state,
                attempts: card.attempts,
                r3_limit: card.r3_limit,
                r3_extra_rounds: card.r3_extra_rounds,
                outputs: vec![],
                updated_at: 0,
                rev: 0,
            })
            .collect();
        let mut steps = Vec::new();
        let mut reviews = Vec::new();
        for (index, step) in next.steps.iter().enumerate() {
            let changed = self.snapshot.steps.get(index) != Some(step);
            if !changed && index != 0 {
                continue;
            }
            let spec = &step.spawn.spec;
            let id = ids.steps[index].clone();
            let card_id = spec
                .card_key
                .as_deref()
                .and_then(|key| ids.cards.get(key))
                .cloned();
            let subject_id = spec.subject.and_then(|id| ids.step(id)).map(str::to_owned);
            let binding = step.current_span();
            let mut output = match &step.output {
                Some(StepOutput::Plan(plan)) => {
                    serde_json::to_value(plan).map_err(|_| recovery_error())?
                }
                Some(StepOutput::Review(review)) => json!({"review": review}),
                Some(StepOutput::Triage(triage)) => {
                    json!({"triage": triage, "summary": triage.reason})
                }
                Some(StepOutput::Text(text)) => json!({"summary": text}),
                None => json!({}),
            };
            if let Some(diff) = self.diffs.get(&(index + 1)) {
                output["diff"] = json!(diff);
            }
            if index == 0 {
                // Keep the replay journal in the first logical step's JSON.
                // It commits with the read model, using the frozen repository.
                output["_runtime"] =
                    serde_json::to_value(&journal).map_err(|_| recovery_error())?;
            }
            let attempt = self.attempt(step, card_id.as_deref()).await?;
            steps.push(StepWrite {
                step: StepView {
                    workflow_node_id: None,
                    id: id.clone(),
                    seq: (index + 1) as u32,
                    phase: spec.phase(),
                    kind: spec.kind,
                    role: spec.role,
                    round: spec.round,
                    attempt,
                    task_card_id: card_id.clone(),
                    subject_step_id: subject_id.clone(),
                    span_id: binding.map(|span| span.span_id.clone()),
                    state: step.state,
                    output_summary: None,
                    output_error: step.failure.as_ref().map(|f| f.message.clone()),
                    created_at: step.created_at,
                    started_at: binding.and_then(|span| span.started_at),
                    ended_at: step.ended_at,
                },
                output_json: output
                    .as_object()
                    .filter(|o| !o.is_empty())
                    .map(|_| output.clone()),
            });
            if changed {
                reviews.extend(self.review_writes(step, &id, subject_id, card_id, &ids, &journal));
            }
        }
        let summary_span_id = match &next.reply {
            Some(Reply::Summary { step, text }) => {
                let span =
                    effects::span_id(*step, &next).ok_or_else(|| invalid("Summary has no span"))?;
                Some(report::publish(&self.services.db, &self.view, Some((text, span))).await?)
            }
            Some(Reply::Fallback { .. }) => {
                Some(report::publish(&self.services.db, &self.view, None).await?)
            }
            None => None,
        };
        let mut triage: TriageView = next.triage.clone().into();
        // The repository infers llmReviewed from a non-null span in this header.
        // A failed attempt remains visible as its ordinary step and span.
        if !triage.llm_reviewed {
            triage.llm_span_id = None;
        }
        let patch = RunPatch {
            workflow: None,
            state: Some(next.state),
            resume_state: Some(next.resume_state),
            triage: Some(Some(triage)),
            route,
            summary_span_id,
            replan_count: Some(next.replan_count),
            error_code: Some(next.error.as_ref().map(|err| err.code)),
            error_message: Some(next.error.as_ref().map(|err| err.message.clone())),
        };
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
        self.snapshot = next;
        self.journal = journal;
        self.publish_view().await?;
        Ok(effects)
    }

    async fn attempt(&self, step: &Step, card_id: Option<&str>) -> Result<u32, AppError> {
        let spec = &step.spawn.spec;
        if let Some(old) = self.view.steps.get(step.spawn.token.id.0 - 1) {
            return Ok(old.attempt);
        }
        let by_id = |id: StepId| self.view.steps.get(id.0 - 1);
        if spec.kind == StepKind::R3Review {
            if let Some(parent) = spec.subject.and_then(by_id) {
                return Ok(parent.attempt);
            }
        }
        if spec.kind != StepKind::Execution {
            return Ok(spec.attempt);
        }
        let prior = self
            .view
            .steps
            .iter()
            .rev()
            .find(|s| s.kind == StepKind::Execution && s.task_card_id.as_deref() == card_id);
        let Some(prior) = prior else {
            return Ok(spec.attempt);
        };
        // A logical retry keeps its R3 round but must not overwrite the
        // immutable archive of a previous dispatch of that round.
        let card_key = spec
            .card_key
            .as_ref()
            .ok_or_else(|| invalid("Execution card is missing"))?;
        let archive = self
            .services
            .runs
            .data_dir
            .join("sandboxes")
            .join(&self.view.id)
            .join(card_key)
            .join(format!("a{}", prior.attempt));
        let archived = tokio::fs::try_exists(archive)
            .await
            .map_err(|_| recovery_error())?;
        Ok(prior
            .attempt
            .saturating_add(u32::from(archived))
            .max(spec.attempt))
    }

    fn review_writes(
        &self,
        step: &Step,
        id: &str,
        subject_id: Option<String>,
        card_id: Option<String>,
        ids: &Ids<'_>,
        journal: &Journal,
    ) -> Vec<ReviewRoundView> {
        let spec = &step.spawn.spec;
        let Some(gate) = spec.gate().filter(|_| step.state != StepState::Skipped) else {
            return vec![];
        };
        let cards: Vec<_> = if spec.batch_keys.is_empty() {
            vec![(spec.card_key.as_deref(), card_id)]
        } else {
            spec.batch_keys
                .iter()
                .map(|key| (Some(key.as_str()), ids.cards.get(key.as_str()).cloned()))
                .collect()
        };
        cards
            .into_iter()
            .map(|(key, card_id)| {
                let mut verdict = step.review_verdict();
                let mut points = Vec::new();
                if let Some(StepOutput::Review(review)) = &step.output {
                    points = review
                        .points
                        .iter()
                        .filter(|p| {
                            spec.batch_keys.is_empty()
                                || p.r#ref.as_deref().is_none_or(|r| {
                                    !spec.batch_keys.iter().any(|k| k == r) || Some(r) == key
                                })
                        })
                        .cloned()
                        .map(Into::into)
                        .collect();
                    if let Some(card) = review
                        .cards
                        .iter()
                        .flatten()
                        .find(|c| Some(c.key.as_str()) == key)
                    {
                        verdict = Some(match card.verdict {
                            CardVerdict::Pass => ReviewVerdict::Pass,
                            CardVerdict::Returned => ReviewVerdict::ChangesRequested,
                        });
                    }
                }
                let previous = self
                    .view
                    .reviews
                    .iter()
                    .find(|r| r.reviewer_step_id == id && r.task_card_id == card_id);
                ReviewRoundView {
                    id: previous.map_or_else(new_id, |r| r.id.clone()),
                    gate,
                    round: spec.round,
                    reviewer_role: spec.role,
                    reviewer_step_id: id.to_owned(),
                    subject_step_id: subject_id.clone(),
                    task_card_id: card_id,
                    verdict,
                    points,
                    authorized_by_decision_id: spec
                        .authorized_by
                        .and_then(|id| journal.decision_ids.get(id.0 - 1))
                        .cloned(),
                    created_at: step.created_at,
                    decided_at: verdict.and(step.ended_at),
                }
            })
            .collect()
    }

    fn decision_writes(
        &self,
        run: &RunSnapshot,
        ids: &Ids<'_>,
        journal: &mut Journal,
        explicit: Option<DecisionWrite>,
    ) -> Result<Vec<DecisionWrite>, AppError> {
        let mut writes: Vec<_> = explicit.into_iter().collect();
        for decision in &run.decisions {
            let index = decision.id.0 - 1;
            let id = if let Some(id) = journal.decision_ids.get(index) {
                id.clone()
            } else {
                let id = new_id();
                journal.decision_ids.push(id.clone());
                id
            };
            let old = self.view.decisions.iter().find(|d| d.id == id);
            let id = if old.is_some_and(|d| {
                d.state == DecisionState::Superseded && decision.state == DecisionState::Pending
            }) {
                let id = new_id();
                journal.decision_ids[index] = id.clone();
                id
            } else {
                id
            };
            let write = match (old, decision.state) {
                (Some(old), state) if old.state == state => continue,
                (Some(old), DecisionState::Resolved) => {
                    let resolved = decision.resolution.as_ref().ok_or_else(recovery_error)?;
                    DecisionWrite::Resolve {
                        id,
                        expected_rev: old.rev,
                        resolution: DecisionResolution {
                            choice: resolved.choice,
                            note: resolved.note.clone(),
                            actor: DecisionActor::User,
                            choice_json: Some(json!({
                                "effortMax": resolved.options.effort_max,
                                "confirmNewRemoteTask": resolved.options.confirm_new_remote_task,
                            })),
                        },
                    }
                }
                (Some(old), DecisionState::Superseded) => DecisionWrite::Supersede {
                    id,
                    expected_rev: old.rev,
                },
                (_, DecisionState::Pending) => self.new_decision(decision, run, ids, id),
                _ => return Err(recovery_error()),
            };
            writes.push(write);
        }
        Ok(writes)
    }

    fn new_decision(
        &self,
        decision: &Decision,
        run: &RunSnapshot,
        ids: &Ids<'_>,
        id: String,
    ) -> DecisionWrite {
        let subject = decision.cause.steps.first().copied();
        let mut context = report::decision_context(decision, run);
        if let Some(note) = decision.options.effort_max_disabled_reason {
            context.push_str(&format!("effortMax: {note}\n"));
        }
        let card = decision.cause.card_key.as_deref();
        if let Some(card) = self
            .view
            .task_cards
            .iter()
            .find(|c| Some(c.card_key.as_str()) == card)
        {
            for output in card
                .outputs
                .iter()
                .filter(|o| o.attempt == card.outputs.last().map_or(0, |last| last.attempt))
                .take(20)
            {
                context.push_str(&format!(
                    "- {:?}: {}\n",
                    output.change_kind, output.rel_path
                ));
            }
        }
        DecisionWrite::Insert(NewDecision {
            id,
            kind: decision.cause.kind,
            task_card_id: card.and_then(|key| ids.cards.get(key)).cloned(),
            step_id: subject.and_then(|id| ids.step(id)).map(str::to_owned),
            anchor_span_id: subject
                .and_then(|id| effects::span_id(id, run))
                .map(str::to_owned),
            title: decision_title(decision.cause.kind).to_owned(),
            context,
            options: decision
                .options
                .choices
                .iter()
                .cloned()
                .map(Into::into)
                .collect(),
        })
    }
}

struct Ids<'a> {
    steps: Vec<String>,
    cards: HashMap<&'a str, String>,
}

impl<'a> Ids<'a> {
    fn new(view: &OrchestrationRunView, next: &'a RunSnapshot) -> Self {
        let steps = (0..next.steps.len())
            .map(|i| view.steps.get(i).map_or_else(new_id, |s| s.id.clone()))
            .collect();
        let cards = next
            .cards
            .iter()
            .map(|c| {
                let key = c.draft.key.as_str();
                let id = view
                    .task_cards
                    .iter()
                    .find(|card| card.card_key == key)
                    .map_or_else(new_id, |c| c.id.clone());
                (key, id)
            })
            .collect();
        Self { steps, cards }
    }
    fn step(&self, id: StepId) -> Option<&str> {
        self.steps.get(id.0 - 1).map(String::as_str)
    }
}

fn decision_title(kind: DecisionKind) -> &'static str {
    match kind {
        DecisionKind::D4PlanDispute => "Planning review disagreement",
        DecisionKind::D4TaskcardDispute => "Task card review disagreement",
        DecisionKind::R3Fuse => "Execution review limit reached",
        DecisionKind::StepFailure => "Orchestration step failed",
        DecisionKind::PlanInvalid => "Invalid plan or review output",
        DecisionKind::AppRestarted => "Application restarted",
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Journal {
    version: u8,
    initial: TriageView,
    decision_ids: Vec<String>,
    events: Vec<Logged>,
}

impl Journal {
    fn new(triage: Triage) -> Self {
        Self {
            version: 1,
            initial: triage.into(),
            decision_ids: vec![],
            events: vec![],
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Logged {
    at: i64,
    max_allowed: bool,
    max_verified: Option<VerifiedLevel>,
    action: Action,
}

#[derive(Clone, Serialize, Deserialize)]
enum Action {
    Start,
    Bind {
        step: StepKey,
        span_id: String,
        runner: RunnerKind,
        work: Option<PathBuf>,
    },
    Finish {
        step: StepKey,
        observed: Option<Observed>,
        failure: Option<AppError>,
    },
    Decide(Decide),
    Cancel {
        reason: Option<String>,
        observed: Vec<Observed>,
    },
    InterruptSubordinates {
        observed: Vec<Observed>,
    },
    Restart {
        observed: Vec<Observed>,
    },
}

#[derive(Clone, Serialize, Deserialize)]
struct Decide {
    id: usize,
    rev: u64,
    choice: DecisionChoiceKind,
    effort_max: bool,
    confirm_remote: bool,
    note: Option<String>,
}

impl Decide {
    fn resolution(&self) -> DecisionResolution {
        DecisionResolution {
            choice: self.choice,
            note: self.note.clone(),
            actor: DecisionActor::User,
            choice_json: Some(
                json!({"effortMax": self.effort_max, "confirmNewRemoteTask": self.confirm_remote}),
            ),
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Observed {
    step: StepKey,
    span_id: String,
    started_at: Option<i64>,
    remote_task: Option<String>,
}

impl Observed {
    fn new(token: StepToken, span: &SpanView) -> Self {
        Self {
            step: key(token),
            span_id: span.id.clone(),
            started_at: span.started_at,
            remote_task: span.remote_task_id.clone(),
        }
    }

    fn apply(&self, snapshot: &mut RunSnapshot) -> Result<(), AppError> {
        let binding = snapshot
            .steps
            .iter_mut()
            .find(|s| key(s.spawn.token) == self.step)
            .and_then(|s| s.spans.last_mut())
            .map(|(_, span)| span)
            .filter(|s| s.span_id == self.span_id)
            .ok_or_else(recovery_error)?;
        binding.started_at = self.started_at;
        binding.remote_task_id.clone_from(&self.remote_task);
        Ok(())
    }
}

impl Logged {
    fn apply(
        &self,
        snapshot: &RunSnapshot,
        review: &ReviewConfig,
        text: Option<&str>,
    ) -> Result<Transition, AppError> {
        let mut snapshot = snapshot.clone();
        let at = self.at;
        let event = match &self.action {
            Action::Start => Event::Start { at },
            Action::Bind {
                step,
                span_id,
                runner,
                work,
            } => Event::StepStarted {
                step: token(*step),
                at,
                span: SpanBinding {
                    span_id: span_id.clone(),
                    runner: runner.clone(),
                    sandbox: work.as_ref().map(|work| SandboxPlacement {
                        cwd: work.clone(),
                        span_work_dir: work.clone(),
                    }),
                    started_at: None,
                    remote_task_id: None,
                },
            },
            Action::Finish {
                step,
                observed,
                failure,
            } => {
                if let Some(observed) = observed {
                    observed.apply(&mut snapshot)?;
                }
                if let Some(failure) = failure {
                    Event::StepFailed {
                        step: token(*step),
                        at,
                        failure: StepFailure {
                            code: failure.code,
                            message: failure.message.clone(),
                            remote_task_id: observed.as_ref().and_then(|o| o.remote_task.clone()),
                        },
                    }
                } else {
                    let text = text.unwrap_or_default();
                    let output = if snapshot
                        .step(StepId(step.0))
                        .is_some_and(|s| s.spawn.spec.role == Role::Claude)
                    {
                        text.char_indices()
                            .nth(8000)
                            .map_or(text, |(at, _)| &text[..at])
                    } else {
                        text
                    };
                    Event::StepDone {
                        step: token(*step),
                        at,
                        output: output.to_owned(),
                    }
                }
            }
            Action::Decide(command) => Event::Decide {
                decision: DecisionId(command.id),
                rev: command.rev,
                choice: command.choice,
                at,
                options: DecisionInput {
                    effort_max: command.effort_max,
                    confirm_new_remote_task: command.confirm_remote,
                },
                note: command.note.clone(),
            },
            Action::Cancel { reason, observed } => {
                for span in observed {
                    span.apply(&mut snapshot)?;
                }
                Event::Cancel {
                    at,
                    reason: reason.clone(),
                }
            }
            Action::InterruptSubordinates { observed } => {
                for span in observed {
                    span.apply(&mut snapshot)?;
                }
                Event::InterruptSubordinates {
                    at,
                    steps: observed.iter().map(|span| token(span.step)).collect(),
                }
            }
            Action::Restart { observed } => {
                for span in observed {
                    span.apply(&mut snapshot)?;
                }
                Event::Restarted { at }
            }
        };
        core::transition(
            &snapshot,
            event,
            &RulesConfig {
                review: review.clone(),
                effort_max: EffortMax {
                    allowed: self.max_allowed,
                    verified: self.max_verified,
                },
            },
        )
    }
}

fn restore_triage(view: TriageView) -> Triage {
    Triage {
        rule_level: view.level,
        level: view.level,
        score_x10: view.score_x10,
        band: view.band,
        reasons: view.reasons,
        llm_reviewed: view.llm_reviewed,
        llm_span_id: view.llm_span_id,
    }
}

async fn read_checkpoint(
    path: PathBuf,
    id: String,
) -> Result<(Journal, HashMap<usize, String>), AppError> {
    tokio::task::spawn_blocking(move || {
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|_| recovery_error())?;
        let mut statement = conn.prepare(
            "SELECT seq, json_extract(output_json, '$._runtime'), json_extract(output_json, '$.diff')
             FROM orchestration_steps WHERE run_id = ?1 ORDER BY seq",
        ).map_err(|_| recovery_error())?;
        let mut rows = statement.query([id]).map_err(|_| recovery_error())?;
        let mut journal = None;
        let mut diffs = HashMap::new();
        while let Some(row) = rows.next().map_err(|_| recovery_error())? {
            let seq = row.get::<_, u32>(0).map_err(|_| recovery_error())? as usize;
            if seq == 1 {
                let raw: String = row.get(1).map_err(|_| recovery_error())?;
                journal = Some(serde_json::from_str::<Journal>(&raw).map_err(|_| recovery_error())?);
            }
            if let Some(diff) = row.get::<_, Option<String>>(2).map_err(|_| recovery_error())? {
                diffs.insert(seq, diff);
            }
        }
        Ok((journal.filter(|j| j.version == 1).ok_or_else(recovery_error)?, diffs))
    }).await.map_err(|_| recovery_error())?
}

fn key(step: StepToken) -> StepKey {
    (step.id.0, step.dispatch)
}
fn token((id, dispatch): StepKey) -> StepToken {
    StepToken {
        id: StepId(id),
        dispatch,
    }
}
fn active(step: &Step) -> bool {
    matches!(step.state, StepState::Pending | StepState::Running)
}
pub(super) fn terminal(state: State) -> bool {
    matches!(state, State::Completed | State::Failed | State::Cancelled)
}

pub(super) fn invalid(message: &'static str) -> AppError {
    AppError::new(ErrorCode::OrchInvalidTransition, message)
}
pub(super) fn stale() -> AppError {
    AppError::new(ErrorCode::DecisionStale, "Decision ID or revision is stale")
}
pub(super) fn actor_stopped() -> AppError {
    invalid("The orchestration actor is not active")
}
pub(super) fn no_subordinates() -> AppError {
    AppError::new(
        ErrorCode::RunNotActive,
        "没有正在运行的 Codex 或 Gemini 步骤。",
    )
}
fn recovery_error() -> AppError {
    AppError::new(
        ErrorCode::DbError,
        "Could not restore the orchestration checkpoint",
    )
}
fn config_changed() -> AppError {
    AppError::new(
        ErrorCode::ConfigInvalid,
        "Restore the run's alias revision before resuming work",
    )
}
pub(super) fn span_error(span: &SpanView) -> AppError {
    let code = span
        .error_code
        .as_ref()
        .and_then(|code| serde_json::from_value(Value::String(code.clone())).ok())
        .unwrap_or(ErrorCode::ProcessSpawnFailed);
    AppError::new(
        code,
        span.error_message
            .as_deref()
            .unwrap_or("Step worker ended without a result"),
    )
}
