//! Unified scheduler for the built-in standard plan.

use super::Engine;
use crate::{
    ipc::dto::{ExecutionMode, ReviewConfig},
    orchestrator::{
        events::{StartPlan, StartTemplate},
        workflow::builtin_kordox_standard_template,
    },
};

pub(in crate::orchestrator) fn start_plan(
    engine: Engine,
    execution: ExecutionMode,
    review: ReviewConfig,
) -> StartPlan {
    let (host, template) = match engine {
        Engine::Graph => ("dag", None),
        Engine::Standard => (
            "unified",
            Some(StartTemplate::builtin(&builtin_kordox_standard_template())),
        ),
    };
    StartPlan {
        engine: engine.as_str().into(),
        host: host.into(),
        template,
        execution,
        review,
    }
}

pub(in crate::orchestrator) use unified::UnifiedHost;

mod unified {
    use std::{
        collections::{HashMap, VecDeque},
        sync::Arc,
    };

    use crate::{approval::confirm, ipc::dto::DecisionView, runner::contract::RunnerKind};
    use arr_kernel_api::ConfirmReason;
    use orch::{
        mailbox::{recovery_error, restore_triage},
        remote_lane,
    };
    use serde_json::json;
    use tokio::{
        sync::{mpsc, oneshot, watch},
        task::JoinSet,
    };

    use crate::{
        aliases::model::AliasConfig,
        clock::now_utc_ms,
        error::{AppError, ErrorCode},
        ids::new_id,
        ipc::dto::{
            DecisionChoiceKind, DecisionKind, DecisionState, ExecutionMode, OrchestrationRunView,
            OrchestrationState as State, ReviewRoundView, ReviewVerdict, RouteEntryView, RoutePins,
            SpanState, StepKind, StepState, StepView, TaskCardView, TriageView,
        },
        orchestrator as orch,
        projects::write_lock::WriteLease,
        runner::contract::{AbortReason, RunProfile},
        runs::{StepOutcome, StepStarted},
        storage::repo::{
            audit_logs::AuditEntry,
            decisions::{
                DecisionActor, DecisionBatch, DecisionResolution, DecisionSubmission, NewDecision,
            },
            orchestration::{DecisionWrite, ReviewRiskActor, RunPatch, RunRecord, StepWrite},
            turns::TurnRecord,
        },
    };

    use orch::plan_driver::{
        DriverAction, DriverInput, DriverStateView, PlanDriver, StandardDriver, StepAction,
    };
    use orch::{
        core::{
            self, schema::CardVerdict, state::DecisionScope, triage::Triage, Decision, DecisionId,
            Effect, Reply, RunSnapshot, Step, StepId, StepOutput, StepToken, Transition,
        },
        effects,
        mailbox::{
            actor_stopped, invalid, no_subordinates, span_error, stale, terminal, Action,
            ActorHandle, Command, Decide, Journal, Logged, Observed, StepKey,
        },
        report, Emit, Services,
    };

    type Finished = (StepToken, String, Option<StepOutcome>);

    fn config_changed() -> AppError {
        AppError::new(
            ErrorCode::ConfigInvalid,
            "Restore the run's alias revision before resuming work",
        )
    }

    pub(in crate::orchestrator) struct UnifiedHost {
        services: Arc<Services>,
        emit: Emit,
        config: Option<Arc<AliasConfig>>,
        view: OrchestrationRunView,
        pins: RoutePins,
        turn: TurnRecord,
        snapshot: RunSnapshot,
        journal: Journal,
        diffs: HashMap<usize, String>,
        review_warnings: effects::ReviewWarnings,
        recovery: Option<DecisionView>,
        jobs: JoinSet<Finished>,
        active: HashMap<StepKey, String>,
        write_lease: Option<WriteLease>,
        placement: crate::policy::PlacementContext,
    }

    impl UnifiedHost {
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
                review_warnings: Default::default(),
                recovery: None,
                jobs: JoinSet::new(),
                active: HashMap::new(),
                write_lease,
                placement: Default::default(),
            })
        }

        pub(in crate::orchestrator) fn with_placement(
            mut self,
            placement: crate::policy::PlacementContext,
        ) -> Self {
            self.placement = placement;
            self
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
                .find(|d| {
                    d.state == DecisionState::Pending
                        && matches!(
                            d.kind,
                            DecisionKind::AppRestarted
                                | DecisionKind::BudgetExceeded
                                | DecisionKind::RecoveryDiverged
                        )
                })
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
            let mut host = Self::new(
                services,
                emit,
                record,
                config,
                restore_triage(initial),
                lease,
            )
            .await?;
            let Some(standard) =
                orch::events::recovery::standard(&host.services.db, &host.view).await?
            else {
                orch::dag_runtime::diverged(&host.services, &host.emit, &mut host.view).await?;
                host.recovery = host
                    .view
                    .decisions
                    .iter()
                    .find(|d| {
                        d.state == DecisionState::Pending
                            && d.kind == DecisionKind::RecoveryDiverged
                    })
                    .cloned();
                return Ok(host);
            };
            (host.journal, host.diffs, host.snapshot) = standard.into_parts();
            // Storage's restart card wraps the last committed state; it may
            // supersede an unresolved human decision. Do not lose that decision.
            let already_projected = host
                .snapshot
                .pending_decision()
                .and_then(|d| host.journal.decision_ids.get(d.id.0 - 1))
                .is_some_and(|id| id == &recovered.id);
            if recovered.kind == DecisionKind::BudgetExceeded {
                host.restore_withdrawals().await?;
                // The usage transaction can win the race with the actor checkpoint.
                // Project completed siblings before interpreting the budget choice;
                // leave new work pending until a guarded raise admits it.
                let running: Vec<_> = host
                    .snapshot
                    .steps
                    .iter()
                    .filter(|step| step.state == StepState::Running)
                    .filter_map(|step| {
                        Some((step.spawn.token, step.current_span()?.span_id.clone()))
                    })
                    .collect();
                for (token, id) in running {
                    let span = host
                        .services
                        .db
                        .get_span(&id)
                        .await?
                        .ok_or_else(recovery_error)?;
                    match span.view.state {
                        SpanState::Done | SpanState::Failed => {
                            let _ = host.finish(token, &id, None).await?;
                        }
                        SpanState::Interrupted => {
                            // This fresh actor owns no workers. Only the queued restart
                            // decision may retry this binding, never a budget raise.
                            let observed = Observed::new(token, &span.view);
                            host.apply(Action::Interrupted(observed), None).await?;
                        }
                        SpanState::Queued | SpanState::Running | SpanState::WaitingUser => {}
                    }
                }
            } else {
                host.recovery = (!already_projected).then_some(recovered);
            }
            Ok(host)
        }

        async fn restore_withdrawals(&mut self) -> Result<(), AppError> {
            let markers = orch::budget::markers(&self.services.db, &self.view.id).await?;
            for (index, step) in self.view.steps.iter().enumerate() {
                let marker = &markers[&step.id];
                if marker["awaiting_budget"] != true
                    || marker["span_id"].as_str() != step.span_id.as_deref()
                {
                    continue;
                }
                let current = self
                    .snapshot
                    .step(StepId(index + 1))
                    .ok_or_else(recovery_error)?;
                if current.state != StepState::Running {
                    continue;
                }
                let token = current.spawn.token;
                let entry = self.log(Action::AwaitingBudget(key(token)));
                self.snapshot = self.advance(&entry, None)?.next;
                self.journal.events.push(entry);
            }
            Ok(())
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
                let stopped =
                    effects::stop(&self.services.runs, spans, AbortReason::AppShutdown).await;
                // Job notifications own no actor state. Drain them after the
                // workers release their process and storage handles.
                while self.jobs.join_next().await.is_some() {}
                if let Err(err) = result.and(stopped) {
                    tracing::error!(run_id = %self.view.id, code = ?err.code, "Unified orchestration host stopped");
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
                        Some(Command::Decide(submission, config, reply)) => {
                            let result = self.decide(&submission, config).await;
                            let result = match result {
                                Ok(view) => submission.result.get().cloned().unwrap_or(Ok(view)),
                                Err(e) => self.services.db.decision_error(*submission, e).await,
                            };
                            if result.is_ok() {
                                self.release_if_terminal();
                            }
                            let _ = reply.send(result);
                        }
                        Some(Command::Cancel(actor, expected, reason, reply)) => {
                            let result = async {
                                orch::admit_stop(&self.services.db, *actor, &self.view.id, expected, true).await?;
                                self.cancel(reason).await
                            }.await;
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
                        if self.active.get(&key(step)).is_none_or(|current| current != &id) {
                            continue;
                        }
                        self.active.remove(&key(step));
                        if self.snapshot.step(step.id).is_some_and(|s| s.spawn.token == step && active(s)) {
                            let effects = self.finish(step, &id, outcome).await?;
                            self.drive(effects).await?;
                        }
                    }
                }
            }
            if terminal(self.view.state) && self.active.is_empty() {
                self.services
                    .runs
                    .retire_run_cards(&self.services.db, &self.view)
                    .await;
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
            if outcome
                .as_ref()
                .is_some_and(|o| o.admission == orch::budget::LaunchAdmission::AwaitingBudget)
                || (outcome.is_none()
                    && orch::budget::markers(&self.services.db, &self.view.id).await?[&self
                        .view
                        .steps
                        .get(step.id.0 - 1)
                        .ok_or_else(recovery_error)?
                        .id]["span_id"]
                        == id)
            {
                if self.snapshot.step(step.id).is_some_and(|s| {
                    s.state == StepState::Running
                        && s.current_span().is_some_and(|b| b.span_id == id)
                }) {
                    return self.apply(Action::AwaitingBudget(key(step)), None).await;
                }
                return Ok(vec![]);
            }
            let (span, external_approval_only) = match outcome {
                Some(StepOutcome {
                    span,
                    harvest,
                    external_approval_only,
                    ..
                }) => {
                    if let Some(harvest) = harvest {
                        self.diffs.insert(step.id.0, harvest.diff);
                    }
                    (span, external_approval_only)
                }
                None => {
                    let record = self
                        .services
                        .db
                        .get_span(id)
                        .await?
                        .ok_or_else(actor_stopped)?;
                    (record.view, record.external_approval_only)
                }
            };
            let mut failure = if span.state == SpanState::Done {
                None
            } else {
                Some(span_error(&span, external_approval_only))
            };
            let mut harvest_context = None;
            if failure.is_none() {
                let view_step = self
                    .view
                    .steps
                    .get(step.id.0 - 1)
                    .ok_or_else(recovery_error)?;
                if let Some(card) = view_step
                    .task_card_id
                    .as_deref()
                    .filter(|_| view_step.kind == StepKind::Execution)
                {
                    match self
                        .services
                        .db
                        .harvest_completion_context(&self.view.id, &view_step.id, card)
                        .await
                    {
                        Ok(approval) => {
                            harvest_context =
                                approval.map(|approval| approval.summary().to_string())
                        }
                        Err(error) => failure = Some(error),
                    }
                }
            }
            self.apply(
                Action::Finish {
                    step: key(step),
                    observed: Some(Observed::new(step, &span)),
                    failure,
                    harvest_context,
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
                        let mut config = self.config.clone().ok_or_else(config_changed)?;
                        let token = key(spawn.token);
                        let mut dispatch_route = None;
                        let queued = async {
                            let mut routing =
                                effects::RunRouting::refresh(&self.services.db, &self.view.id)
                                    .await?;
                            if spawn.spec.kind == StepKind::Execution {
                                routing.for_card(&spawn, &self.snapshot);
                                config = crate::policy::PolicyEngine::seat_config(
                                    &self.services.db,
                                    &config,
                                )
                                .await?;
                                dispatch_route = routing
                                    .plan_executor(
                                        &self.services.db,
                                        &config,
                                        &self.view,
                                        self.snapshot.triage.level,
                                        &self.placement,
                                        &self.view.route,
                                    )
                                    .await?;
                            }
                            self.pins = routing.pins;
                            effects::spawn(
                                &self.services,
                                config,
                                &spawn,
                                effects::StepContext {
                                    view: &self.view,
                                    routes: dispatch_route.as_deref().unwrap_or(&self.view.route),
                                    turn: &self.turn,
                                    run: &self.snapshot,
                                    diffs: &self.diffs,
                                    pins: &self.pins,
                                    placement: &self.placement,
                                    warnings: &mut self.review_warnings,
                                },
                            )
                            .await
                        }
                        .await;
                        match queued {
                            Ok(queued) => {
                                let started = &queued.started;
                                self.active.insert(token, started.span_id.clone());
                                effects.extend(
                                    self.apply_with_route(
                                        Action::Bind {
                                            step: token,
                                            span_id: started.span_id.clone(),
                                            runner: started.runner.clone(),
                                            work: (spawn.spec.profile()
                                                == RunProfile::SandboxWrite)
                                                .then(|| started.work_dir.clone()),
                                        },
                                        None,
                                        dispatch_route,
                                    )
                                    .await?,
                                );
                                let StepStarted { span_id, done, .. } =
                                    orch::dispatch_next(&self.services.db, queued).await?;
                                self.jobs
                                    .spawn(async move { (spawn.token, span_id, done.await.ok()) });
                            }
                            Err(failure) => effects.extend(
                                self.apply(
                                    Action::Finish {
                                        step: token,
                                        observed: None,
                                        failure: Some(failure),
                                        harvest_context: None,
                                    },
                                    None,
                                )
                                .await?,
                            ),
                        }
                    }
                    Effect::CancelSpans(mut spans) => {
                        // Replayed bindings still belong to the journal, not to this
                        // scheduler. Only workers launched by this actor can be stopped.
                        spans.retain(|id| self.active.values().any(|active| active == id));
                        let result =
                            effects::stop(&self.services.runs, spans, AbortReason::UserCancel)
                                .await;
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

        async fn apply(
            &mut self,
            action: Action,
            text: Option<&str>,
        ) -> Result<Vec<Effect>, AppError> {
            self.apply_with_route(action, text, None).await
        }

        async fn apply_with_route(
            &mut self,
            action: Action,
            text: Option<&str>,
            mut route: Option<Vec<RouteEntryView>>,
        ) -> Result<Vec<Effect>, AppError> {
            let mut entry = self.log(action);
            if let Action::Finish { step, failure, .. } = &mut entry.action {
                if let Some(review) = self
                    .snapshot
                    .step(StepId(step.0))
                    .filter(|s| s.spawn.spec.gate().is_some() && failure.is_none())
                {
                    if review.spawn.spec.kind == StepKind::R3Review
                        && self.view.layer(crate::ipc::dto::SmdpLayer::L1)
                        && core::state::registration(&self.snapshot, &review.spawn).is_none()
                    {
                        match effects::preregistration(text.unwrap_or_default()) {
                            Ok(_) => entry.prereg = true,
                            Err(error) => *failure = Some(error),
                        }
                    } else if self.view.layer(crate::ipc::dto::SmdpLayer::L2)
                        || self.view.layer(crate::ipc::dto::SmdpLayer::L3)
                    {
                        if let Ok(result) = orch::dag_runtime::builtin_verdict(
                            &self.services,
                            &self.view,
                            text.unwrap_or_default(),
                        )
                        .await
                        {
                            entry.assessed = Some(format!(
                                "\x60\x60\x60{}\n{}\n\x60\x60\x60",
                                core::schema::REVIEW_INFO,
                                json!(result.review)
                            ));
                        }
                    }
                }
            }
            let mut transition = self.advance(&entry, text)?;
            let retier = transition.next.triage.level != self.snapshot.triage.level;
            let sandbox = self.view.execution == ExecutionMode::Sandbox;
            if retier || (sandbox && matches!(entry.action, Action::Start)) {
                let config = self.config.as_ref().ok_or_else(config_changed)?;
                let routing =
                    effects::RunRouting::refresh(&self.services.db, &self.view.id).await?;
                self.pins = routing.pins.clone();
                let (resolved, issues) = if retier {
                    effects::routes(
                        config,
                        transition.next.triage.level,
                        self.view.mode,
                        &self.pins,
                        sandbox,
                        crate::policy::PlacementCheck::Enforce(&self.placement),
                    )
                } else {
                    (self.view.route.clone(), Vec::new())
                };
                if let Some(err) = issues.into_iter().next() {
                    let outcome = crate::policy::PlacementContext::audit_result(
                        &self.services.db,
                        &self.view.id,
                        Err::<(), _>(err),
                    )
                    .await;
                    // Boundary review is advisory; never strand a run on a tier
                    // that was not usable with the original settings snapshot.
                    if let Action::Finish { failure, .. } = &mut entry.action {
                        *failure = outcome.err();
                    }
                    transition = self.advance(&entry, text)?;
                } else {
                    if sandbox {
                        route = routing
                            .plan_executor(
                                &self.services.db,
                                config,
                                &self.view,
                                transition.next.triage.level,
                                &self.placement,
                                &resolved,
                            )
                            .await?;
                    }
                    if retier && route.is_none() {
                        route = Some(resolved);
                    }
                }
            }
            let mut journal = self.journal.clone();
            journal.events.push(entry);
            self.commit(transition, journal, route, None).await
        }

        fn advance(
            &self,
            entry: &Logged,
            final_text: Option<&str>,
        ) -> Result<Transition, AppError> {
            self.advance_from(&self.snapshot, entry, final_text)
        }

        fn advance_from(
            &self,
            snapshot: &RunSnapshot,
            entry: &Logged,
            final_text: Option<&str>,
        ) -> Result<Transition, AppError> {
            let target = match &entry.action {
                Action::Decide(command) => Some(command.target_id.as_str()),
                _ => None,
            };
            let mut driver = StandardDriver::new(
                snapshot.clone(),
                &self.view.review,
                DecisionScope::Live(target),
            );
            let actions = driver.step(DriverInput::Standard {
                entry: Box::new(entry.clone()),
                final_text: final_text.map(str::to_owned),
            })?;
            let DriverStateView::Standard(next) = driver.state() else {
                return Err(invalid("Unified host received a non-standard state"));
            };
            let effects = actions
                .into_iter()
                .map(|action| match action {
                    DriverAction::Spawn(StepAction::Standard((id, dispatch))) => next
                        .step(StepId(id))
                        .filter(|step| step.spawn.token.dispatch == dispatch)
                        .map(|step| Effect::Spawn(step.spawn.clone()))
                        .ok_or_else(recovery_error),
                    DriverAction::Skip(StepAction::Standard(id)) => Ok(Effect::Skip(StepId(id))),
                    DriverAction::PersistCards(keys) => keys
                        .into_iter()
                        .map(|key| next.card(&key).cloned().ok_or_else(recovery_error))
                        .collect::<Result<Vec<_>, AppError>>()
                        .map(Effect::PersistCards),
                    DriverAction::CreateDecision(id) => Ok(Effect::CreateDecision(DecisionId(id))),
                    DriverAction::CancelSpans(spans) => Ok(Effect::CancelSpans(spans)),
                    DriverAction::SetReply => next
                        .reply
                        .clone()
                        .map(Effect::SetReply)
                        .ok_or_else(recovery_error),
                    DriverAction::EmitRun => Ok(Effect::EmitRun),
                    _ => Err(invalid("Unified host received an unsupported action")),
                })
                .collect::<Result<Vec<_>, AppError>>()?;
            Ok(Transition {
                next: driver.into_snapshot(),
                effects,
            })
        }

        fn log(&self, action: Action) -> Logged {
            let effort = self
                .config
                .as_ref()
                .map(|c| effects::effort_max(c, &self.view.route))
                .unwrap_or_default();
            Logged {
                prereg: false,
                assessed: None,
                at: now_utc_ms(),
                max_allowed: effort.allowed,
                max_verified: effort.verified,
                action,
            }
        }

        async fn decide(
            &mut self,
            submission: &DecisionSubmission,
            config: Option<Arc<AliasConfig>>,
        ) -> Result<OrchestrationRunView, AppError> {
            let req = &submission.req;
            self.view = self.services.db.get_run_view(&self.view.id).await?;
            if req.choice == DecisionChoiceKind::AcceptCurrent
                && self.view.decisions.iter().any(|d| {
                    d.id == req.decision_id
                        && d.kind == DecisionKind::BudgetExceeded
                        && d.state == DecisionState::Pending
                })
            {
                // Let admitted writers finish and harvest. Don't run the next wave.
                while let Some(done) = self.jobs.join_next().await {
                    let (step, span, outcome) = done.map_err(|_| actor_stopped())?;
                    if self.active.get(&key(step)) == Some(&span) {
                        self.active.remove(&key(step));
                        if self
                            .snapshot
                            .step(step.id)
                            .is_some_and(|s| s.spawn.token == step && active(s))
                        {
                            let effects = self.finish(step, &span, outcome).await?;
                            self.drive(
                                effects
                                    .into_iter()
                                    .filter(|e| !matches!(e, Effect::Spawn(_)))
                                    .collect(),
                            )
                            .await?;
                        }
                    }
                }
            }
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
            let effort_max = req
                .options
                .as_ref()
                .and_then(|o| o.effort_max)
                .unwrap_or(false);
            let confirm = req.supplied_gate()?.cloned();
            let mut command = Decide {
                new_max_tokens: orch::budget::amount(req)?,
                budget_run: (decision.kind == DecisionKind::BudgetExceeded)
                    .then(|| self.view.id.clone()),
                id: 0,
                target_id: decision.id.clone(),
                rev: req.rev,
                choice: req.choice,
                effort_max,
                confirm,
                note: req.note.clone(),
            };
            let effects = if decision.kind == DecisionKind::BudgetExceeded {
                self.restore_withdrawals().await?;
                if command.choice != DecisionChoiceKind::RaiseBudget {
                    command.confirm = None;
                } else if !terminal(self.snapshot.state) && self.config.is_none() {
                    return Err(config_changed());
                }
                let resolution = DecisionWrite::Resolve {
                    id: decision.id,
                    expected_rev: req.rev,
                    resolution: command.resolution(command.confirm.as_ref()),
                };
                let entry = self.log(Action::Decide(command));
                let transition = self.advance(&entry, None)?;
                let mut journal = self.journal.clone();
                journal.events.push(entry);
                let effects = self
                    .commit_inner(
                        transition,
                        journal,
                        None,
                        Some(resolution),
                        Some(submission),
                    )
                    .await?;
                self.recovery = self
                    .view
                    .decisions
                    .iter()
                    .find(|d| {
                        d.kind == DecisionKind::AppRestarted && d.state == DecisionState::Pending
                    })
                    .cloned();
                effects
            } else if self.recovery.is_some() {
                self.recover(decision, command, submission).await?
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
                let entry = self.log(Action::Decide(command));
                let transition = self.advance(&entry, None)?;
                let mut journal = self.journal.clone();
                journal.events.push(entry);
                self.commit_inner(transition, journal, None, None, Some(submission))
                    .await?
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
            let action =
                if terminal(self.snapshot.state) && self.view.state == State::AwaitingDecision {
                    // The final span already closed the machine, but its budget gate still owns the run.
                    Action::Decide(Decide {
                        budget_run: Some(self.view.id.clone()),
                        choice: DecisionChoiceKind::Stop,
                        id: 0,
                        target_id: String::new(),
                        rev: 0,
                        effort_max: false,
                        new_max_tokens: None,
                        confirm: None,
                        note: reason,
                    })
                } else {
                    Action::Cancel {
                        reason,
                        observed: self.observations().await?,
                    }
                };
            let entry = self.log(action);
            let transition = self.advance(&entry, None)?;
            let mut journal = self.journal.clone();
            journal.events.push(entry);
            let recovery = self.recovery.as_ref().map(|card| DecisionWrite::Supersede {
                id: card.id.clone(),
                expected_rev: card.rev,
            });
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
                .filter(|step| step.spawn.spec.subordinate())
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
            submission: &DecisionSubmission,
        ) -> Result<Vec<Effect>, AppError> {
            if decision.kind == DecisionKind::RecoveryDiverged
                && command.choice != DecisionChoiceKind::Stop
            {
                return Err(stale());
            }
            let mut journal = self.journal.clone();
            let mut resolution = DecisionWrite::Resolve {
                id: decision.id.clone(),
                expected_rev: decision.rev,
                resolution: command.resolution(None),
            };
            let observed = self.observations().await?;
            let transition = match command.choice {
                DecisionChoiceKind::Stop if !command.effort_max => {
                    let entry = self.log(Action::Cancel {
                        reason: Some("User stopped the orchestration".into()),
                        observed,
                    });
                    let next = self.advance(&entry, None)?;
                    journal.events.push(entry);
                    next
                }
                DecisionChoiceKind::Resume if !command.effort_max => {
                    self.config.as_ref().ok_or_else(config_changed)?;
                    let pending_writes =
                        self.view.resume_state.unwrap_or(self.snapshot.state) != State::Reporting;
                    self.services
                        .runs
                        .require_card_isolation(&self.services.db, &self.view, pending_writes)
                        .await?;
                    let check_remote = self.snapshot.steps.iter().any(|step| {
                        self.snapshot.restart_candidate(step)
                            && (step.spawn.spec.runner() != RunnerKind::Local
                                || (step.current_span().is_none()
                                    && remote_lane(&self.view.route, step.spawn.spec.role)))
                    });
                    if check_remote
                        || decision
                            .options
                            .iter()
                            .any(|o| o.choice == command.choice && o.requires_confirm)
                    {
                        confirm::decision(
                            ConfirmReason::RemoteRedispatch,
                            &decision.id,
                            decision.rev,
                            command.choice,
                            command.effort_max,
                            command.note.as_deref(),
                            command.confirm.as_ref(),
                        )?;
                        resolution = DecisionWrite::Resolve {
                            id: decision.id.clone(),
                            expected_rev: decision.rev,
                            resolution: command.resolution(command.confirm.as_ref()),
                        };
                    } else {
                        command.confirm = None;
                    }
                    if self.snapshot.review.is_none() {
                        let entry = self.log(Action::Start);
                        let next = self.advance(&entry, None)?;
                        journal.events.push(entry);
                        next
                    } else if let Some((logged, next)) = self.recover_reply(&observed).await? {
                        journal.events.push(logged);
                        next
                    } else {
                        let entry = self.log(Action::Restart { observed });
                        let restarted = self.advance(&entry, None)?;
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
                            let resume = self.log(Action::Decide(command));
                            let next = self.advance_from(&restarted.next, &resume, None)?;
                            journal.events.push(resume);
                            next
                        }
                    }
                }
                _ => return Err(invalid("Choice is not offered for a restart decision")),
            };
            let effects = self
                .commit_inner(
                    transition,
                    journal,
                    None,
                    Some(resolution),
                    Some(submission),
                )
                .await?;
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
                harvest_context: None,
                failure: turn.reply_span_id.is_none().then(|| {
                    AppError::new(
                        ErrorCode::AppRestarted,
                        "Summary used the fallback before restart",
                    )
                }),
            });
            let result = self.advance(&entry, turn.reply_text.as_deref())?;
            Ok(Some((entry, result)))
        }

        async fn publish_view(&mut self) -> Result<(), AppError> {
            let old_score = self.view.smdp.clone();
            self.view = self.services.db.get_run_view(&self.view.id).await?;
            if self.active.is_empty() {
                self.release_if_terminal();
            }
            orch::dag_runtime::publish(&self.emit, &self.view, old_score != self.view.smdp);
            Ok(())
        }

        async fn commit(
            &mut self,
            transition: Transition,
            journal: Journal,
            route: Option<Vec<RouteEntryView>>,
            explicit_decision: Option<DecisionWrite>,
        ) -> Result<Vec<Effect>, AppError> {
            self.commit_inner(transition, journal, route, explicit_decision, None)
                .await
        }

        async fn commit_inner(
            &mut self,
            transition: Transition,
            mut journal: Journal,
            route: Option<Vec<RouteEntryView>>,
            explicit_decision: Option<DecisionWrite>,
            submission: Option<&DecisionSubmission>,
        ) -> Result<Vec<Effect>, AppError> {
            let Transition { next, effects } = transition;
            let ids = Ids::new(&self.view, &next);
            let decisions = self.decision_writes(&next, &ids, &mut journal, explicit_decision)?;
            let review_risk_acceptances = decisions.iter().filter_map(|write| {
                let DecisionWrite::Resolve { id, resolution, .. } = write else { return None };
                if resolution.choice != DecisionChoiceKind::AcceptCurrent { return None; }
                let gate = resolution.choice_json.as_ref()?.get("confirm")?;
                if gate.is_null() { return None; }
                let decision = self.view.decisions.iter().find(|decision| &decision.id == id)?;
                let target = decision.task_card_id.as_ref().unwrap_or(&self.view.id);
                Some((target.clone(), json!({
                    "runId": self.view.id,
                    "reviewStepId": decision.step_id,
                    "ack": {"decisionId": id, "acknowledgedByUser": true, "includeBlocking": true, "confirm": gate},
                }), ReviewRiskActor::ConfirmedDesktop))
            }).collect();
            let cards = next
                .cards
                .iter()
                .enumerate()
                .filter(|(index, card)| self.snapshot.cards.get(*index) != Some(card))
                .map(|(index, card)| TaskCardView {
                    verify_state: None,
                    verify_round: None,
                    verify_mode: None,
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
                    risk_flags: vec![],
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
                let blind = spec.kind == StepKind::R3Review
                    && self.view.layer(crate::ipc::dto::SmdpLayer::L1);
                let prereg = blind && core::state::registration(&next, &step.spawn).is_none();
                if blind {
                    output["smdp_phase"] = json!(if prereg { "prereg" } else { "review" });
                }
                if index == 0 {
                    // Keep the replay journal in the first logical step's JSON.
                    // It commits with the read model, using the frozen repository.
                    output["_runtime"] = orch::events::journal_checkpoint(&journal)?;
                }
                let attempt = self.attempt(step, card_id.as_deref()).await?;
                steps.push(StepWrite {
                    step: StepView {
                        slot: Some(spec.slot()),
                        workflow_node_id: None,
                        id: id.clone(),
                        seq: (index + 1) as u32,
                        phase: spec.phase(),
                        kind: spec.kind,
                        role: crate::storage::lane::role(spec.slot()),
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
                if changed && !prereg {
                    reviews
                        .extend(self.review_writes(step, &id, subject_id, card_id, &ids, &journal));
                }
            }
            let summary_span_id = match &next.reply {
                Some(Reply::BudgetAccepted) => None,
                Some(_) if submission.is_some() => {
                    // A restart decision may reuse an already published reply; never write a turn before the guarded commit.
                    let turn = self
                        .services
                        .db
                        .get_turn(&self.view.turn_id)
                        .await?
                        .filter(|turn| turn.reply_text.is_some())
                        .ok_or_else(recovery_error)?;
                    Some(turn.reply_span_id)
                }
                Some(Reply::Summary { step, text }) => {
                    let span = effects::span_id(*step, &next)
                        .ok_or_else(|| invalid("Summary has no span"))?;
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
            let mut route = route;
            let mut smdp = (self.view.smdp.is_some()
                && crate::kernel::HookRegistry::reviews(&self.services.runs).is_none())
            .then_some(None);
            if submission.is_none()
                && (self.view.smdp.is_none()
                    || self.view.layer(crate::ipc::dto::SmdpLayer::L3)
                    || route.is_some())
            {
                if let Some(config) = self.config.as_ref() {
                    let current = route.as_deref().unwrap_or(&self.view.route);
                    if let Some(score) = orch::dag_runtime::score_seats(
                        &self.services,
                        config,
                        &self.view,
                        current,
                        None,
                    )
                    .await
                    {
                        if score.layers.contains(&crate::ipc::dto::SmdpLayer::L4) {
                            let mut routes = current.to_vec();
                            for r in routes.iter_mut().filter(|r| {
                                r.slot == Some(crate::ipc::dto::slot_for_step(StepKind::R3Review))
                            }) {
                                effects::critic_route(config, current, r);
                            }
                            route = Some(routes);
                        }
                        smdp = Some(Some(score));
                    }
                }
            }
            self.review_warnings.apply(&self.view, &mut smdp);
            let patch = RunPatch {
                budget: submission
                    .map(|s| orch::budget::amount(&s.req))
                    .transpose()?
                    .flatten(),
                smdp,
                workflow: None,
                review_risk_acceptances,
                state: Some(next.state),
                resume_state: Some(next.resume_state),
                triage: submission.is_none().then_some(Some(triage)),
                route,
                summary_span_id,
                replan_count: Some(next.replan_count),
                error_code: Some(next.error.as_ref().map(|err| err.code)),
                error_message: Some(next.error.as_ref().map(|err| err.message.clone())),
                external_approval_only: next.steps.iter().any(|step| {
                    step.failure
                        .as_ref()
                        .is_some_and(|failure| failure.external_approval_only)
                }),
                ..RunPatch::default()
            };
            if let Some(submission) = submission {
                let (_, applied) = self
                    .services
                    .db
                    .submit_decision(
                        submission,
                        DecisionBatch {
                            run_rev: self.view.rev,
                            patch,
                            steps,
                            cards,
                            decisions,
                            reviews,
                        },
                    )
                    .await?;
                if !applied {
                    return Ok(vec![]);
                }
            } else {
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
            }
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
            let prior =
                self.view.steps.iter().rev().find(|s| {
                    s.kind == StepKind::Execution && s.task_card_id.as_deref() == card_id
                });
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
            let reserved = if self.services.runs.has_isolation() {
                self.services
                    .db
                    .card_worktrees(&self.view.id)
                    .await?
                    .iter()
                    .any(|row| {
                        Some(row.task_card_id.as_str()) == card_id && row.attempt == prior.attempt
                    })
            } else {
                false
            };
            Ok(prior
                .attempt
                .saturating_add(u32::from(archived || reserved))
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
                    let assessed = spec.kind == StepKind::R2Review
                        && self.view.layer(crate::ipc::dto::SmdpLayer::L2);
                    let mut points: Vec<crate::ipc::dto::ReviewPoint> = Vec::new();
                    if let Some(StepOutput::Review(review)) = &step.output {
                        points = review
                            .points
                            .iter()
                            .filter(|p| {
                                spec.batch_keys.is_empty()
                                    || p.r#ref.as_deref().is_none_or(|r| {
                                        if assessed {
                                            if let Ok(entry) =
                                                serde_json::from_str::<serde_json::Value>(r)
                                            {
                                                return entry["cardKey"]
                                                    .as_str()
                                                    .is_none_or(|k| Some(k) == key);
                                            }
                                        }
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
                            verdict = Some(
                                if assessed
                                    && points.iter().any(|p| {
                                        p.severity == crate::ipc::dto::ReviewSeverity::Blocking
                                    })
                                {
                                    ReviewVerdict::Blocking
                                } else {
                                    match card.verdict {
                                        CardVerdict::Pass => ReviewVerdict::Pass,
                                        CardVerdict::Returned => ReviewVerdict::ChangesRequested,
                                    }
                                },
                            );
                        }
                    }
                    let previous = self
                        .view
                        .reviews
                        .iter()
                        .find(|r| r.reviewer_step_id == id && r.task_card_id == card_id);
                    ReviewRoundView {
                        reviewer_slot: Some(spec.slot()),
                        id: previous.map_or_else(new_id, |r| r.id.clone()),
                        gate,
                        round: spec.round,
                        reviewer_role: crate::storage::lane::role(spec.slot()),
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
            let mut writes = Vec::new();
            for decision in &run.decisions {
                let index = decision.id.0 - 1;
                let id = if let Some(id) = journal.decision_ids.get(index) {
                    id.clone()
                } else {
                    let id = new_id();
                    journal.decision_ids.push(id.clone());
                    id
                };
                // The restart wrapper may have verified a remote lane before a span existed.
                // Keep its receipt when the generated core decision resolves the same row.
                if matches!(&explicit, Some(DecisionWrite::Resolve { id: key, .. }) if key == &id) {
                    continue;
                }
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
                                    "confirm": resolved.options.confirm,
                                })),
                            },
                        }
                    }
                    (Some(old), DecisionState::Superseded) => DecisionWrite::Supersede {
                        id,
                        expected_rev: old.rev,
                    },
                    (_, DecisionState::Pending) => {
                        self.new_decision(decision, run, ids, id, journal)?
                    }
                    _ => return Err(recovery_error()),
                };
                writes.push(write);
            }
            if let Some(write) = explicit {
                writes.insert(0, write);
            }
            Ok(writes)
        }

        fn new_decision(
            &self,
            decision: &Decision,
            run: &RunSnapshot,
            ids: &Ids<'_>,
            id: String,
            journal: &Journal,
        ) -> Result<DecisionWrite, AppError> {
            let subject = decision.cause.steps.first().copied();
            let mut context = report::decision_context(decision, run);
            if matches!(
                decision.cause.kind,
                DecisionKind::D4PlanDispute
                    | DecisionKind::D4TaskcardDispute
                    | DecisionKind::R3Fuse
            ) {
                if let Some(score) = &self.view.smdp {
                    for warning in &score.warnings {
                        context.push_str(&format!("\n{warning}"));
                    }
                }
            }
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
            if decision.cause.kind == DecisionKind::HarvestFindings {
                context = journal
                    .events
                    .iter()
                    .rev()
                    .find_map(|entry| match &entry.action {
                        Action::Finish {
                            step,
                            harvest_context,
                            ..
                        } if Some(StepId(step.0)) == subject => harvest_context.clone(),
                        _ => None,
                    })
                    .ok_or_else(recovery_error)?;
            }
            Ok(DecisionWrite::Insert(NewDecision {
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
            }))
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
            DecisionKind::VerifyFailed => "Verification failed",
            DecisionKind::VerifyUntrusted => "Verification profile needs trust",
            DecisionKind::HarvestFindings => "Harvest findings need review",
            DecisionKind::SeatConfirm => "Confirm execution seat",
            DecisionKind::BudgetExceeded => "Budget exceeded",
            DecisionKind::CapacityExhausted => "Execution capacity exhausted",
            DecisionKind::RecoveryDiverged => "Recovery state diverged",
            DecisionKind::SandboxUnavailable => "Sandbox unavailable",
            DecisionKind::MergeConflict => "Merge queue conflict",
            DecisionKind::ContractDrift => "Contract drift detected",
            DecisionKind::RaceInconclusive => "Nightly race inconclusive",
        }
    }

    fn key(step: StepToken) -> StepKey {
        (step.id.0, step.dispatch)
    }
    fn active(step: &Step) -> bool {
        matches!(step.state, StepState::Pending | StepState::Running)
    }
}
