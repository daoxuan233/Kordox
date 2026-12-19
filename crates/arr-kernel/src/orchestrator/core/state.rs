//! Transition table. Recording a completion and dispatching follow-up work are
//! separate operations so in-flight steps can settle while a run is paused.

use std::{
    collections::{BTreeMap, BTreeSet},
    path::Component,
};

use crate::storage::lane;
use arr_kernel_api::ConfirmReason;
use arr_types::WorkflowSlot as Slot;

use crate::{
    approval::confirm,
    error::{AppError, ErrorCode},
    ipc::dto::{
        CardExecState, DecisionChoiceKind, DecisionKind, DecisionState, Effort, ExecutionMode,
        OrchestrationState as State, R2Result, ReviewSeverity, ReviewVerdict, StepKind, StepPhase,
        StepState, TaskCardStage, TriageBand,
    },
    runner::contract::{RunProfile, RunnerKind},
};

use super::{
    rules::{self, DecisionFacts, EffectiveReview},
    schema::{self, CardVerdict, PlanKind, PlanOutput, ReviewOutput, TaskCardDraft},
    triage, Decision, DecisionCause, DecisionId, DecisionInput, DecisionResolution, Effect, Event,
    Reply, RulesConfig, RunSnapshot, SpanBinding, SpawnStep, Step, StepFailure, StepId, StepOutput,
    StepSpec, StepToken, SynthesisMode, TaskCard, Transition, Work,
};

pub fn transition(
    run: &RunSnapshot,
    event: Event,
    config: &RulesConfig,
) -> Result<Transition, AppError> {
    transition_scoped(run, event, config, DecisionScope::Live(None), false)
}

pub(crate) fn registration<'a>(run: &'a RunSnapshot, step: &SpawnStep) -> Option<&'a str> {
    run.steps
        .iter()
        .take(step.token.id.0.saturating_sub(1))
        .rev()
        .find_map(|candidate| {
            if candidate.spawn.spec.kind == StepKind::R3Review
                && candidate.spawn.spec.subject == step.spec.subject
            {
                if let Some(StepOutput::Text(text)) = &candidate.output {
                    return Some(text.as_str());
                }
            }
            None
        })
}

pub(crate) enum DecisionScope<'a> {
    Live(Option<&'a str>),
    // Replay reads decisions already committed to the journal, including old boolean receipts.
    Replay,
}

pub(crate) fn transition_scoped(
    run: &RunSnapshot,
    event: Event,
    config: &RulesConfig,
    scope: DecisionScope<'_>,
    prereg: bool,
) -> Result<Transition, AppError> {
    if terminal(run.state) && !matches!(event, Event::BudgetDecision { .. }) {
        return Err(invalid("A terminal run accepts no events"));
    }
    assert_invariants(run)?;
    if run.review.is_none() && !matches!(event, Event::Start { .. } | Event::Cancel { .. }) {
        return Err(invalid("Run has not started"));
    }

    let mut machine = Machine {
        run: run.clone(),
        config,
        at: event.at(),
        effects: Vec::new(),
    };
    match event {
        Event::Start { .. } => machine.start()?,
        Event::AwaitingBudget { step, .. } => {
            let index = machine.active_index(step)?;
            machine.run.steps[index].state = StepState::Pending;
        }
        Event::StepInterrupted { step, .. } => {
            let index = machine.active_index(step)?;
            let current = &mut machine.run.steps[index];
            if current.state != StepState::Running {
                return Err(invalid("Only a running step can be interrupted"));
            }
            current.state = StepState::Cancelled;
            current.ended_at = Some(machine.at);
            machine.run.awaiting_restart.push(step);
        }
        Event::BudgetDecision {
            input,
            choice,
            rev,
            note,
            ..
        } => {
            machine.decide_budget(input, choice, rev, note, scope)?;
        }
        Event::StepStarted { step, span, .. } => machine.bind(step, span)?,
        Event::StepDone { step, output, .. } if prereg => {
            let index = machine.active_index(step)?;
            let current = &mut machine.run.steps[index];
            if current.spawn.spec.kind != StepKind::R3Review || current.state != StepState::Running
            {
                return Err(invalid("Invalid preregistration step"));
            }
            let spec = current.spawn.spec.clone();
            current.state = StepState::Done;
            current.ended_at = Some(machine.at);
            current.output = Some(StepOutput::Text(output));
            machine.queue(spec);
        }
        Event::StepDone { step, output, .. } => machine.done(step, output, false)?,
        Event::StepHarvested { step, output, .. } => machine.done(step, output, true)?,
        Event::StepFailed { step, failure, .. } => machine.fail(step, failure)?,
        Event::Decide {
            decision,
            rev,
            choice,
            options,
            note,
            ..
        } => {
            machine.decide(decision, rev, choice, options, note, scope)?;
        }
        Event::Restarted { .. } => machine.restart(),
        Event::Cancel { reason, .. } => machine.cancel(reason),
        Event::InterruptSubordinates { steps, .. } => machine.interrupt_subordinates(steps)?,
    }
    machine.advance()?;
    machine.run.rev = run
        .rev
        .checked_add(1)
        .ok_or_else(|| invalid("Run revision overflow"))?;
    assert_invariants(&machine.run)?;
    machine.effects.push(Effect::EmitRun);
    Ok(Transition {
        next: machine.run,
        effects: machine.effects,
    })
}

fn invalid(message: &str) -> AppError {
    AppError::new(ErrorCode::OrchInvalidTransition, message)
}

fn terminal(state: State) -> bool {
    matches!(state, State::Completed | State::Failed | State::Cancelled)
}

fn resumable(state: State) -> bool {
    matches!(
        state,
        State::Planning | State::AssignTasks | State::Execution | State::Reporting
    )
}

fn state_for(spec: &StepSpec) -> State {
    match spec.phase() {
        StepPhase::Triage | StepPhase::Planning => State::Planning,
        StepPhase::AssignTasks => State::AssignTasks,
        StepPhase::Execution => State::Execution,
        StepPhase::Reporting => State::Reporting,
    }
}

fn binding_matches(spec: &StepSpec, span: &SpanBinding) -> bool {
    if span.span_id.is_empty() || span.runner != spec.runner() {
        return false;
    }
    match (spec.profile(), &span.sandbox) {
        (RunProfile::ReadOnlyChat, None) => true,
        (RunProfile::SandboxWrite, Some(placement)) => {
            let work = &placement.span_work_dir;
            spec.card_key.is_some()
                && matches!(span.runner.as_str(), "local" | "lan" | "ssh")
                && placement.cwd.as_os_str() == work.as_os_str()
                && work.is_absolute()
                && !work.components().any(|part| part == Component::ParentDir)
                && work.file_name().is_some_and(|name| name == "work")
                && work
                    .parent()
                    .and_then(|path| path.file_name())
                    .is_some_and(|name| name == span.span_id.as_str())
                && work
                    .ancestors()
                    .nth(2)
                    .and_then(|path| path.file_name())
                    .is_some_and(|name| name == "sandbox-work")
        }
        _ => false,
    }
}

impl StepSpec {
    pub(crate) fn slot(&self) -> Slot {
        crate::ipc::dto::slot_for_step(self.kind)
    }

    pub(crate) fn subordinate(&self) -> bool {
        self.profile() == RunProfile::SandboxWrite
            || matches!(self.slot(), Slot::Reviewer | Slot::Planner)
                && lane::author_index(self.role) == Some(1)
    }

    fn seated(kind: StepKind, index: usize) -> Self {
        let role = match kind {
            StepKind::Proposal | StepKind::R1Review => lane::planner(index),
            _ => lane::role(crate::ipc::dto::slot_for_step(kind)),
        };
        Self::new(kind, role)
    }
}

/// I-1 through I-6, including the facts the runtime must supply for I-5.
pub fn assert_invariants(run: &RunSnapshot) -> Result<(), AppError> {
    if terminal(run.state) != run.ended_at.is_some() {
        return Err(invalid("I-1: terminal state and ended_at disagree"));
    }
    let pending = run
        .decisions
        .iter()
        .filter(|decision| decision.state == DecisionState::Pending)
        .count();
    if !(if run.state == State::AwaitingDecision {
        pending == 1 && run.resume_state.is_some_and(resumable)
    } else {
        pending == 0 && run.resume_state.is_none()
    }) {
        return Err(invalid(
            "I-2: expected exactly one decision with a resumable state",
        ));
    }
    let count_proposals = |role| {
        run.steps
            .iter()
            .filter(|step| {
                step.spawn.spec.kind == StepKind::Proposal && step.spawn.spec.role == role
            })
            .count()
    };
    let before_proposals = run
        .steps
        .iter()
        .all(|step| step.spawn.spec.kind == StepKind::TriageReview)
        && (run.review.is_none()
            || run.state == State::Cancelled
            || run.reply == Some(Reply::BudgetAccepted)
            || (run.triage.band == TriageBand::Boundary
                && (run.state == State::AwaitingDecision
                    || (run.state == State::Planning
                        && run.steps.iter().any(|s| run.restart_candidate(s))))));
    let proposals = (
        count_proposals(lane::planner(0)),
        count_proposals(lane::planner(1)),
    );
    if proposals != (1, 1) && !(before_proposals && proposals == (0, 0)) {
        return Err(invalid(
            "I-3: expected one logical proposal per independent author",
        ));
    }
    if run.replan_count > rules::MAX_REPLANS {
        return Err(invalid("Replan limit exceeded"));
    }
    for card in &run.cards {
        if card.r3_extra_rounds > rules::MAX_R3_EXTRA_ROUNDS
            || card.attempts > rules::r3_round_limit(card.r3_limit, card.r3_extra_rounds)
        {
            return Err(invalid("I-4: task card exceeded its R3 limit"));
        }
    }
    let mut span_ids = BTreeSet::new();
    for step in &run.steps {
        let spec = &step.spawn.spec;
        if matches!(spec.kind, StepKind::Execution | StepKind::R3Review)
            && step.state != StepState::Skipped
        {
            assert_r3_round(run, spec)?;
        }
        if step.state == StepState::Skipped && !step.spans.is_empty()
            || step.spans.iter().any(|(_, span)| {
                !binding_matches(spec, span) || !span_ids.insert(span.span_id.as_str())
            })
            || (spec.profile() == RunProfile::SandboxWrite && spec.card_key.is_none())
        {
            return Err(invalid(
                "I-5: invalid runner, span, or sandbox work directory",
            ));
        }
    }
    let valid_reply = match &run.reply {
        Some(Reply::BudgetAccepted) => {
            run.error.is_none() && !run.steps.iter().any(Step::is_active) && run.work.is_empty()
        }
        Some(Reply::Summary { step, text }) => run.step(*step).is_some_and(|entry| {
            entry.spawn.spec.kind == StepKind::Summary
                && entry.state == StepState::Done
                && matches!(&entry.output, Some(StepOutput::Text(output)) if output == text)
        }),
        Some(Reply::Fallback { step }) => run.step(*step).is_some_and(|entry| {
            entry.spawn.spec.kind == StepKind::Summary && entry.state == StepState::Failed
        }),
        None => false,
    };
    if if run.state == State::Completed {
        !valid_reply
    } else {
        run.reply.is_some()
    } {
        return Err(invalid(
            "I-6: exactly one Reporting reply is required on completion",
        ));
    }
    Ok(())
}

fn assert_r3_round(run: &RunSnapshot, spec: &StepSpec) -> Result<(), AppError> {
    let card = spec
        .card_key
        .as_deref()
        .and_then(|key| run.card(key))
        .ok_or_else(|| invalid("I-4: no task card for R3 attempt"))?;
    let round = if spec.kind == StepKind::R3Review {
        if spec.round != spec.attempt {
            return Err(invalid("I-4: R3 round and execution attempt disagree"));
        }
        spec.round
    } else {
        spec.attempt
    };
    if round == 0 || round > rules::r3_round_limit(card.r3_limit, card.r3_extra_rounds) {
        return Err(invalid("I-4: R3 round outside the authorized range"));
    }
    if round > u32::from(card.r3_limit as u8) {
        let authorized = run.decisions.iter().any(|decision| {
            Some(decision.id) == spec.authorized_by
                && decision.state == DecisionState::Resolved
                && decision.cause.kind == DecisionKind::R3Fuse
                && decision.cause.card_key == spec.card_key
                && decision.resolution.as_ref().is_some_and(|resolution| {
                    resolution.choice == DecisionChoiceKind::AuthorizeExtraRound
                })
                && decision.cause.steps.iter().any(|id| {
                    run.step(*id).is_some_and(|step| {
                        step.spawn.spec.kind == StepKind::R3Review
                            && step.spawn.spec.round == round - 1
                            && step.spawn.spec.card_key == spec.card_key
                    })
                })
        });
        if !authorized {
            return Err(invalid("I-4: extra round has no matching authorization"));
        }
    }
    Ok(())
}

struct Machine<'a> {
    run: RunSnapshot,
    config: &'a RulesConfig,
    at: i64,
    effects: Vec<Effect>,
}

impl Machine<'_> {
    fn start(&mut self) -> Result<(), AppError> {
        if self.run.review.is_some() {
            return Err(invalid("Run already started"));
        }
        self.run.review = Some(self.config.review.clone());
        if self.run.triage.band == TriageBand::Boundary {
            // Tier routes must not be selected before the advisory review settles.
            self.queue(StepSpec::seated(StepKind::TriageReview, 0));
        } else {
            self.proposals();
        }
        Ok(())
    }

    fn proposals(&mut self) {
        for index in 0..2 {
            self.queue(StepSpec::seated(StepKind::Proposal, index));
        }
    }

    fn gates(&self) -> EffectiveReview {
        self.run
            .review
            .as_ref()
            .map_or_else(|| (&self.config.review).into(), Into::into)
    }

    fn queue(&mut self, spec: StepSpec) {
        self.run.work.push_back(Work::Spawn(spec));
    }

    fn phase(&self) -> State {
        self.run.resume_state.unwrap_or(self.run.state)
    }

    fn enter(&mut self, state: State) {
        if self.run.state == State::AwaitingDecision {
            self.run.resume_state = Some(state);
        } else {
            self.run.state = state;
        }
    }

    fn active_index(&self, token: StepToken) -> Result<usize, AppError> {
        self.run
            .steps
            .iter()
            .position(|step| {
                step.spawn.token == token
                    && step.is_active()
                    && state_for(&step.spawn.spec) == self.phase()
            })
            .ok_or_else(|| invalid("Step is not active in this phase or dispatch"))
    }

    fn bind(&mut self, token: StepToken, span: SpanBinding) -> Result<(), AppError> {
        let index = self.active_index(token)?;
        let step = &self.run.steps[index];
        if step.state != StepState::Pending
            || !binding_matches(&step.spawn.spec, &span)
            || self
                .run
                .steps
                .iter()
                .flat_map(|step| &step.spans)
                .any(|(_, old)| old.span_id == span.span_id)
        {
            return Err(invalid(
                "I-5: step already bound or runner did not supply a valid span",
            ));
        }
        let step = &mut self.run.steps[index];
        step.state = StepState::Running;
        step.spans.push((token, span));
        if step.spawn.spec.kind == StepKind::R2Review {
            for card in &mut self.run.cards {
                if step.spawn.spec.batch_keys.contains(&card.draft.key) {
                    card.stage = TaskCardStage::R2Review;
                }
            }
        }
        Ok(())
    }

    fn done(
        &mut self,
        token: StepToken,
        text: String,
        harvest_pending: bool,
    ) -> Result<(), AppError> {
        let index = self.active_index(token)?;
        let spec = self.run.steps[index].spawn.spec.clone();
        if self.run.steps[index].state != StepState::Running {
            return Err(invalid("A successful step must first bind its span"));
        }
        if harvest_pending && spec.kind != StepKind::Execution {
            return Err(invalid("Only execution steps can await harvest approval"));
        }
        let output = match self.parse_output(&spec, text) {
            Ok(output) => output,
            Err(error) => {
                return self.fail(
                    token,
                    StepFailure {
                        code: error.code,
                        message: error.message,
                        remote_job_id: None,
                        external_approval_only: false,
                    },
                );
            }
        };
        let step = &mut self.run.steps[index];
        step.state = StepState::Done;
        step.ended_at = Some(self.at);
        step.output = Some(output.clone());
        match (spec.kind, output) {
            (StepKind::TriageReview, StepOutput::Triage(review)) => {
                let span_id = step.current_span().map(|span| span.span_id.clone());
                self.run.triage =
                    triage::apply_review(self.run.triage.clone(), Ok(review), span_id);
                self.proposals();
            }
            (StepKind::Proposal, _) => self.proposal_done()?,
            (StepKind::R1Review, _) => self.r1_done(spec.round)?,
            (StepKind::Synthesis, StepOutput::Plan(plan)) => {
                self.issue_cards(token.id, plan.task_cards.unwrap_or_default())?;
            }
            (StepKind::R2Review, StepOutput::Review(review)) => {
                self.r2_done(token.id, spec.round, review)
            }
            (StepKind::CardRevision, StepOutput::Plan(plan)) => {
                self.revision_done(token.id, spec.round, plan)?
            }
            (StepKind::Execution, _) if harvest_pending => self.request(
                DecisionKind::HarvestFindings,
                vec![token.id],
                spec.card_key,
                None,
            ),
            (StepKind::Execution, _) => self.execution_done(token.id, &spec)?,
            (StepKind::R3Review, StepOutput::Review(review)) => {
                self.r3_done(token.id, &spec, &review)?
            }
            (StepKind::Summary, StepOutput::Text(text)) => self.reply(Reply::Summary {
                step: token.id,
                text,
            })?,
            _ => return Err(invalid("Step output does not match its kind")),
        }
        Ok(())
    }

    fn parse_output(&self, spec: &StepSpec, text: String) -> Result<StepOutput, AppError> {
        match spec.kind {
            StepKind::TriageReview => schema::parse_triage_review(&text).map(StepOutput::Triage),
            StepKind::Proposal => {
                schema::parse_plan(&text, PlanKind::Proposal).map(StepOutput::Plan)
            }
            StepKind::Synthesis => {
                let mut plan = schema::parse_plan(&text, PlanKind::Synthesis)?;
                if let Some(cards) = plan.task_cards.as_mut() {
                    self.allocate_card_keys(cards)?;
                }
                Ok(StepOutput::Plan(plan))
            }
            StepKind::CardRevision => {
                let plan = schema::parse_plan(&text, PlanKind::CardRevision)?;
                let revised = plan.task_cards.as_deref().unwrap_or_default();
                match_batch(
                    &spec.batch_keys,
                    revised.iter().map(|card| card.key.as_str()),
                )?;
                // Only the returned subset changes. Validate its edges in the merged graph.
                let merged: Vec<_> = self
                    .run
                    .current_cards()
                    .map(|card| {
                        revised
                            .iter()
                            .find(|draft| draft.key == card.draft.key)
                            .unwrap_or(&card.draft)
                            .clone()
                    })
                    .collect();
                schema::validate_task_cards(&merged)?;
                Ok(StepOutput::Plan(plan))
            }
            StepKind::R1Review | StepKind::R2Review | StepKind::R3Review => {
                let review = schema::parse_review(&text)?;
                if spec.kind == StepKind::R2Review {
                    let cards = review
                        .cards
                        .as_ref()
                        .ok_or_else(|| schema::invalid_output("R2 requires cards"))?;
                    match_batch(&spec.batch_keys, cards.iter().map(|card| card.key.as_str()))?;
                }
                Ok(StepOutput::Review(review))
            }
            StepKind::Summary => {
                let summary = text.trim();
                if summary.is_empty() || summary.chars().count() > 800 {
                    return Err(schema::invalid_output(
                        "Summary must contain 1 to 800 characters",
                    ));
                }
                Ok(StepOutput::Text(summary.to_owned()))
            }
            StepKind::Execution => Ok(StepOutput::Text(text)),
        }
    }

    fn fail(&mut self, token: StepToken, failure: StepFailure) -> Result<(), AppError> {
        let index = self.active_index(token)?;
        let spec = self.run.steps[index].spawn.spec.clone();
        self.mark_failed(index, failure);
        let step = &self.run.steps[index];
        let failure = step
            .failure
            .as_ref()
            .ok_or_else(|| invalid("Step failure was not recorded"))?;
        if failure.code == ErrorCode::InterruptGuardTriggered {
            self.request_interrupt(vec![token.id], spec.card_key, failure.clone());
            return Ok(());
        }
        match spec.kind {
            StepKind::TriageReview => {
                let span_id = step.current_span().map(|span| span.span_id.clone());
                self.run.triage =
                    triage::apply_review(self.run.triage.clone(), Err(&failure.message), span_id);
                self.proposals();
            }
            StepKind::Summary
                if !matches!(
                    failure.code,
                    ErrorCode::MergeConflict
                        | ErrorCode::ExecutionModeForbidden
                        | ErrorCode::WorktreeProvisionFailed
                ) =>
            {
                self.reply(Reply::Fallback { step: token.id })?
            }
            _ => {
                let kind = if failure.code == ErrorCode::PlanOutputInvalid
                    && matches!(
                        spec.kind,
                        StepKind::Proposal
                            | StepKind::R1Review
                            | StepKind::Synthesis
                            | StepKind::R2Review
                            | StepKind::CardRevision
                    ) {
                    DecisionKind::PlanInvalid
                } else {
                    DecisionKind::StepFailure
                };
                self.request(kind, vec![token.id], spec.card_key, Some(failure.clone()));
            }
        }
        Ok(())
    }

    fn mark_failed(&mut self, index: usize, mut failure: StepFailure) {
        let step = &mut self.run.steps[index];
        if failure.remote_job_id.is_none() {
            failure.remote_job_id = step
                .current_span()
                .and_then(|span| span.remote_job_id.clone());
        }
        step.state = StepState::Failed;
        step.ended_at = Some(self.at);
        step.failure = Some(failure);
        if let Some(card) = self
            .run
            .cards
            .iter_mut()
            .find(|card| step.spawn.spec.card_key.as_ref() == Some(&card.draft.key))
        {
            card.exec_state = CardExecState::Failed;
        }
    }

    fn proposal_done(&mut self) -> Result<(), AppError> {
        if self
            .run
            .steps
            .iter()
            .filter(|step| {
                step.spawn.spec.kind == StepKind::Proposal && step.state == StepState::Done
            })
            .count()
            != 2
        {
            return Ok(());
        }
        if self.gates().r1 {
            self.r1(1)
        } else {
            self.skip(StepSpec::seated(StepKind::R1Review, 0));
            self.synthesis(self.default_synthesis_mode());
            Ok(())
        }
    }

    fn r1(&mut self, round: u32) -> Result<(), AppError> {
        for index in 0..2 {
            let author = lane::planner(1 - index);
            let proposal = self
                .run
                .steps
                .iter()
                .find(|step| {
                    step.spawn.spec.kind == StepKind::Proposal && step.spawn.spec.role == author
                })
                .ok_or_else(|| invalid("Missing R1 subject proposal"))?;
            let mut spec = StepSpec::seated(StepKind::R1Review, index);
            spec.round = round;
            spec.subject = Some(proposal.spawn.token.id);
            self.queue(spec);
        }
        Ok(())
    }

    fn r1_done(&mut self, round: u32) -> Result<(), AppError> {
        let reviews: Vec<_> = self
            .run
            .steps
            .iter()
            .filter_map(|step| {
                let spec = &step.spawn.spec;
                match &step.output {
                    Some(StepOutput::Review(review))
                        if spec.kind == StepKind::R1Review && spec.round == round =>
                    {
                        Some((step.spawn.token.id, review))
                    }
                    _ => None,
                }
            })
            .collect();
        if reviews.len() != 2 {
            return Ok(());
        }
        let blocking = reviews.iter().any(|(_, review)| rules::is_blocking(review));
        if !blocking {
            self.synthesis(self.default_synthesis_mode());
        } else if round < rules::R1_ROUNDS {
            self.r1(round + 1)?;
        } else {
            self.request(
                DecisionKind::D4PlanDispute,
                reviews.iter().map(|(id, _)| *id).collect(),
                None,
                None,
            );
        }
        Ok(())
    }

    fn synthesis(&mut self, mode: SynthesisMode) {
        let mut spec = StepSpec::seated(StepKind::Synthesis, 0);
        spec.synthesis = Some(mode);
        self.queue(spec);
    }

    fn default_synthesis_mode(&self) -> SynthesisMode {
        self.run
            .decisions
            .iter()
            .rev()
            .find(|decision| {
                decision
                    .resolution
                    .as_ref()
                    .is_some_and(|resolution| resolution.choice == DecisionChoiceKind::Replan)
            })
            .map_or(SynthesisMode::Combine, |decision| {
                SynthesisMode::Replan(decision.id)
            })
    }

    fn allocate_card_keys(&self, cards: &mut [TaskCardDraft]) -> Result<(), AppError> {
        // Historical cards keep their identity. Rebase only colliding keys and
        // update every in-plan edge before issuing the replacement plan.
        let old: BTreeSet<_> = self
            .run
            .cards
            .iter()
            .map(|card| card.draft.key.clone())
            .collect();
        let mut taken = old.clone();
        taken.extend(cards.iter().map(|card| card.key.clone()));
        let mut mapping = BTreeMap::new();
        for card in cards.iter_mut().filter(|card| old.contains(&card.key)) {
            let key = (1..=99)
                .map(|i| format!("TC-{i:02}"))
                .find(|key| !taken.contains(key))
                .ok_or_else(|| schema::invalid_output("No free task card key"))?;
            taken.insert(key.clone());
            mapping.insert(std::mem::replace(&mut card.key, key.clone()), key);
        }
        for card in cards {
            for key in &mut card.depends_on {
                if let Some(replacement) = mapping.get(key) {
                    *key = replacement.clone();
                }
            }
        }
        Ok(())
    }

    fn issue_cards(&mut self, step: StepId, drafts: Vec<TaskCardDraft>) -> Result<(), AppError> {
        if drafts.is_empty() {
            self.reporting();
            return Ok(());
        }
        self.enter(State::AssignTasks);
        let limit = self
            .run
            .review
            .as_ref()
            .ok_or_else(|| invalid("No review snapshot"))?
            .r3_limit;
        let cards: Vec<_> = drafts
            .into_iter()
            .map(|draft| TaskCard {
                draft,
                plan_generation: self.run.replan_count,
                revision: 1,
                issuing_step: step,
                stage: TaskCardStage::Issued,
                r2_result: None,
                r2_note: None,
                exec_state: CardExecState::Pending,
                attempts: 0,
                r3_limit: limit,
                r3_extra_rounds: 0,
                last_r3_review: None,
            })
            .collect();
        self.run.cards.extend(cards.iter().cloned());
        self.effects.push(Effect::PersistCards(cards));
        if self.gates().r2 {
            self.r2(step, 1);
        } else {
            let mut spec = StepSpec::seated(StepKind::R2Review, 0);
            spec.subject = Some(step);
            spec.batch_keys = self
                .run
                .current_cards()
                .map(|card| card.draft.key.clone())
                .collect();
            self.skip(spec);
            for card in self.current_cards_mut() {
                card.r2_result = Some(R2Result::Skipped);
            }
            self.dispatch_cards();
        }
        Ok(())
    }

    fn r2(&mut self, subject: StepId, round: u32) {
        let mut spec = StepSpec::seated(StepKind::R2Review, 0);
        spec.round = round;
        spec.subject = Some(subject);
        spec.batch_keys = self
            .run
            .current_cards()
            .map(|card| card.draft.key.clone())
            .collect();
        self.queue(spec);
    }

    fn r2_done(&mut self, step: StepId, round: u32, review: ReviewOutput) {
        let mut returned = Vec::new();
        for outcome in review.cards.into_iter().flatten() {
            if let Some(card) = self
                .current_cards_mut()
                .find(|card| card.draft.key == outcome.key)
            {
                card.stage = TaskCardStage::R2Result;
                card.r2_note = Some(outcome.note);
                card.r2_result = Some(match outcome.verdict {
                    CardVerdict::Pass => R2Result::Passed,
                    CardVerdict::Returned => {
                        returned.push(outcome.key);
                        R2Result::Returned
                    }
                });
            }
        }
        if returned.is_empty() {
            self.dispatch_cards();
        } else if round < rules::R2_ROUNDS {
            self.card_revision(step, round + 1, returned);
        } else {
            self.request(DecisionKind::D4TaskcardDispute, vec![step], None, None);
        }
    }

    fn card_revision(&mut self, subject: StepId, round: u32, batch_keys: Vec<String>) {
        let mut spec = StepSpec::seated(StepKind::CardRevision, 0);
        spec.round = round;
        spec.subject = Some(subject);
        spec.batch_keys = batch_keys;
        self.queue(spec);
    }

    fn revision_done(
        &mut self,
        step: StepId,
        round: u32,
        plan: PlanOutput,
    ) -> Result<(), AppError> {
        for draft in plan.task_cards.into_iter().flatten() {
            let card = self.card_mut(&draft.key)?;
            card.draft = draft;
            card.revision += 1;
            card.issuing_step = step;
            card.stage = TaskCardStage::Issued;
            card.r2_result = None;
            card.r2_note = None;
        }
        self.r2(step, round);
        Ok(())
    }

    fn current_cards_mut(&mut self) -> impl Iterator<Item = &mut TaskCard> {
        let generation = self.run.replan_count;
        self.run
            .cards
            .iter_mut()
            .filter(move |card| card.plan_generation == generation)
    }

    fn card_mut(&mut self, key: &str) -> Result<&mut TaskCard, AppError> {
        self.current_cards_mut()
            .find(|card| card.draft.key == key)
            .ok_or_else(|| invalid("Step or decision refers to an inactive card"))
    }

    fn dispatch_cards(&mut self) {
        let plan_only = self.run.execution == ExecutionMode::PlanOnly;
        for card in self.current_cards_mut() {
            card.stage = TaskCardStage::Dispatched;
            if plan_only {
                card.exec_state = CardExecState::NotRun;
            }
        }
        if plan_only {
            self.reporting();
        } else {
            self.enter(State::Execution);
        }
    }

    fn execution_spec(
        card: &TaskCard,
        attempt: u32,
        authorized_by: Option<DecisionId>,
        effort_max: bool,
    ) -> StepSpec {
        let mut spec = StepSpec::seated(StepKind::Execution, 0);
        spec.card_key = Some(card.draft.key.clone());
        spec.subject = Some(card.issuing_step);
        spec.attempt = attempt;
        spec.authorized_by = authorized_by;
        spec.effort_override = effort_max.then_some(Effort::Max);
        spec
    }

    fn execution_done(&mut self, step: StepId, execution: &StepSpec) -> Result<(), AppError> {
        let mut spec = StepSpec::seated(StepKind::R3Review, 0);
        spec.card_key.clone_from(&execution.card_key);
        spec.subject = Some(step);
        spec.attempt = execution.attempt;
        spec.authorized_by = execution.authorized_by;
        let r3 = self.gates().r3;
        let card = self.card_mut(step_card_key(execution)?)?;
        if r3 {
            card.exec_state = CardExecState::Reviewing;
            spec.round = execution.attempt;
            self.queue(spec);
        } else {
            card.exec_state = CardExecState::Passed;
            self.skip(spec);
        }
        Ok(())
    }

    fn r3_done(
        &mut self,
        step: StepId,
        spec: &StepSpec,
        review: &ReviewOutput,
    ) -> Result<(), AppError> {
        let key = step_card_key(spec)?;
        let card = self.card_mut(key)?;
        card.last_r3_review = Some(step);
        if review.verdict == ReviewVerdict::Pass {
            card.exec_state = CardExecState::Passed;
        } else if spec.round < rules::r3_round_limit(card.r3_limit, card.r3_extra_rounds) {
            let next = Self::execution_spec(card, spec.round + 1, None, false);
            self.queue(next);
        } else {
            card.exec_state = CardExecState::Fused;
            self.request(DecisionKind::R3Fuse, vec![step], Some(key.to_owned()), None);
        }
        Ok(())
    }

    fn reporting(&mut self) {
        self.enter(State::Reporting);
        self.queue(StepSpec::seated(StepKind::Summary, 0));
    }

    fn reply(&mut self, reply: Reply) -> Result<(), AppError> {
        if self.run.state != State::Reporting || self.run.reply.is_some() {
            return Err(invalid("I-6: reply can only be written once in Reporting"));
        }
        self.run.reply = Some(reply.clone());
        self.run.state = State::Completed;
        self.run.ended_at = Some(self.at);
        self.effects.push(Effect::SetReply(reply));
        Ok(())
    }

    fn request(
        &mut self,
        kind: DecisionKind,
        steps: Vec<StepId>,
        card_key: Option<String>,
        failure: Option<StepFailure>,
    ) {
        self.run.deferred.push_back(DecisionCause {
            kind,
            steps,
            card_key,
            failure,
        });
    }

    fn request_interrupt(
        &mut self,
        steps: Vec<StepId>,
        card_key: Option<String>,
        failure: StepFailure,
    ) {
        if let Some(decision) = self
            .run
            .decisions
            .iter_mut()
            .find(|d| d.state == DecisionState::Pending && !interruption(&d.cause))
        {
            decision.state = DecisionState::Superseded;
            decision.rev += 1;
            self.run.deferred.push_front(decision.cause.clone());
            if let Some(resume) = self.run.resume_state.take() {
                self.run.state = resume;
            }
        }
        self.run.deferred.push_front(DecisionCause {
            kind: DecisionKind::StepFailure,
            steps,
            card_key,
            failure: Some(failure),
        });
    }

    fn decision_facts(&self, cause: &DecisionCause) -> DecisionFacts {
        let card = cause.card_key.as_deref().and_then(|key| self.run.card(key));
        let steps = || cause.steps.iter().filter_map(|id| self.run.step(*id));
        let confirm_remote_job = match cause.kind {
            DecisionKind::AppRestarted => {
                steps().any(|step| step.spawn.spec.runner() != RunnerKind::Local)
            }
            DecisionKind::StepFailure => {
                cause
                    .failure
                    .as_ref()
                    .is_some_and(|failure| failure.code == ErrorCode::RemoteResultUnknown)
                    || (steps().any(|step| step.spawn.spec.runner() != RunnerKind::Local)
                        && cause
                            .failure
                            .as_ref()
                            .is_some_and(|failure| failure.remote_job_id.is_some()))
            }
            _ => false,
        };
        DecisionFacts {
            interrupted: interruption(cause),
            replan_count: self.run.replan_count,
            r2_revision_used: self.run.r2_revision_used,
            r3_extra_rounds: card.map_or(0, |card| card.r3_extra_rounds),
            r3_only_minor: steps().any(|step| {
                matches!(&step.output, Some(StepOutput::Review(review)) if rules::only_minor(review))
            }),
            confirm_remote_job,
            effort_max: self.config.effort_max,
        }
    }

    fn blocking_review(&self, cause: &DecisionCause) -> bool {
        cause
            .steps
            .iter()
            .filter_map(|id| self.run.step(*id))
            .any(|step| {
                matches!(&step.output, Some(StepOutput::Review(review))
                if review.verdict == ReviewVerdict::Blocking
                    || review.points.iter().any(|point| point.severity == ReviewSeverity::Blocking))
            })
    }

    fn open_decision(&mut self) {
        if self.run.state == State::AwaitingDecision {
            return;
        }
        // Failures must surface immediately. Fuses remain FIFO with each
        // other and become eligible only after all in-flight work settles.
        let ready = self
            .run
            .deferred
            .iter()
            .position(|cause| cause.kind != DecisionKind::R3Fuse)
            .or_else(|| (!self.run.steps.iter().any(Step::is_active)).then_some(0));
        if let Some(cause) = ready.and_then(|index| self.run.deferred.remove(index)) {
            let id = DecisionId(self.run.decisions.len() + 1);
            let mut options = rules::decision_options(cause.kind, self.decision_facts(&cause));
            for option in &mut options.choices {
                if option.choice == DecisionChoiceKind::AcceptCurrent
                    && self.blocking_review(&cause)
                {
                    option.requires_confirm = true;
                }
            }
            let guidance = cause
                .failure
                .as_ref()
                .and_then(|failure| match failure.code {
                    ErrorCode::InterruptGuardTriggered | ErrorCode::CancelledByUser => Some("已保留落盘文件。可重编任务卡，或人工检查并清理后重试中断的步骤；也可停止整个编排。"),
                    ErrorCode::ConfirmationRequired if failure.external_approval_only => Some("请核对 远端管理端 中的任务与操作并明确批准。此处不会自动确认；若任务已创建，先确认其状态，再决定是否重试。"),
                    ErrorCode::RemoteAuthFailed => Some("请重新登录 远端管理端 并刷新会话，然后检查已有远端任务再继续。"),
                    ErrorCode::NodeUnavailable | ErrorCode::RemoteNodeOffline => Some("请恢复可用的远端节点后重试。固定节点不会自动切换。"),
                    _ => None,
                });
            self.run.decisions.push(Decision {
                id,
                cause,
                state: DecisionState::Pending,
                options,
                guidance,
                resolution: None,
                created_at: self.at,
                rev: 0,
            });
            self.run.resume_state = Some(self.run.state);
            self.run.state = State::AwaitingDecision;
            self.effects.push(Effect::CreateDecision(id));
        }
    }

    fn decide_budget(
        &mut self,
        input: super::BudgetDecisionInput,
        choice: DecisionChoiceKind,
        rev: u64,
        note: Option<String>,
        scope: DecisionScope<'_>,
    ) -> Result<(), AppError> {
        use DecisionChoiceKind as C;
        if input.options.effort_max || input.new_max_tokens.is_some() != (choice == C::RaiseBudget)
        {
            return Err(invalid("Invalid run budget options"));
        }
        match choice {
            C::RaiseBudget => {
                if let DecisionScope::Live(_) = scope {
                    confirm::require(
                        ConfirmReason::BudgetOverride,
                        arr_kernel_api::Tier::T2,
                        "Raise run budget",
                        &serde_json::json!({"runId":input.run_id,
                            "decisionId":input.decision_id,"rev":rev.to_string(),"choice":choice,
                            "newMaxTokens":input.new_max_tokens,"note":note}),
                        input.options.confirm.as_ref(),
                    )?;
                }
                for step in &self.run.steps {
                    if step.state == StepState::Pending {
                        self.effects.push(Effect::Spawn(step.spawn.clone()));
                    }
                }
            }
            C::AcceptCurrent if terminal(self.run.state) => (),
            C::AcceptCurrent => {
                self.run.work.clear();
                self.run.deferred.clear();
                self.run.awaiting_restart.clear();
                for step in self.run.steps.iter_mut().filter(|step| step.is_active()) {
                    if step.state == StepState::Running {
                        return Err(invalid("Wait for admitted work before accepting outputs"));
                    }
                    step.state = StepState::Cancelled;
                    step.ended_at = Some(self.at);
                }
                for card in self.current_cards_mut().filter(|c| !card_finished(c)) {
                    card.exec_state = if card.exec_state == CardExecState::Reviewing {
                        CardExecState::Accepted
                    } else {
                        CardExecState::NotRun
                    };
                }
                for decision in &mut self.run.decisions {
                    if decision.state == DecisionState::Pending {
                        decision.state = DecisionState::Superseded;
                        decision.rev += 1;
                    }
                }
                self.run.resume_state = None;
                self.run.error = None;
                self.run.state = State::Reporting;
                self.reply(Reply::BudgetAccepted)?;
            }
            C::Stop => {
                self.run.reply = None;
                self.cancel(Some("User stopped the orchestration".into()));
            }
            _ => return Err(invalid("Not a run budget option")),
        }
        Ok(())
    }

    fn decide(
        &mut self,
        id: DecisionId,
        rev: u64,
        choice: DecisionChoiceKind,
        mut input: DecisionInput,
        note: Option<String>,
        scope: DecisionScope<'_>,
    ) -> Result<(), AppError> {
        use DecisionChoiceKind as C;
        let index = self
            .run
            .decisions
            .iter()
            .position(|decision| {
                decision.id == id && decision.rev == rev && decision.state == DecisionState::Pending
            })
            .ok_or_else(|| {
                AppError::new(ErrorCode::DecisionStale, "Decision ID or revision is stale")
            })?;
        let cause = self.run.decisions[index].cause.clone();
        let options = rules::decision_options(cause.kind, self.decision_facts(&cause));
        let option = options
            .choices
            .iter()
            .find(|option| option.choice == choice)
            .ok_or_else(|| invalid("Choice is not offered for this decision"))?;
        if let Some(reason) = option.disabled_reason {
            return Err(invalid(reason));
        }
        if input.effort_max {
            if choice != C::AuthorizeExtraRound {
                return Err(AppError::new(
                    ErrorCode::InvalidArgument,
                    "effortMax requires authorize_extra_round",
                ));
            }
            if let Some(reason) = options.effort_max_disabled_reason {
                let code = if self.config.effort_max.allowed {
                    ErrorCode::ModelUnverified
                } else {
                    ErrorCode::EffortUnsupported
                };
                return Err(AppError::new(code, reason));
            }
        }
        if note
            .as_ref()
            .is_some_and(|note| note.chars().count() > 2000)
        {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "Decision note exceeds 2000 characters",
            ));
        }
        if let DecisionScope::Live(target) = scope {
            let reason = match choice {
                C::RetryStep | C::Resume if option.requires_confirm => {
                    Some(ConfirmReason::RemoteRedispatch)
                }
                C::AcceptCurrent if self.blocking_review(&cause) => {
                    Some(ConfirmReason::AcceptBlockingReview)
                }
                _ => None,
            };
            if let Some(reason) = reason {
                let local_id = id.0.to_string();
                confirm::decision(
                    reason,
                    target.unwrap_or(&local_id),
                    rev,
                    choice,
                    input.effort_max,
                    note.as_deref(),
                    input.confirm.as_ref(),
                )?;
            } else if choice != C::AcceptFindings {
                input.confirm = None;
            }
        }
        let effort_max = input.effort_max;
        let decision = &mut self.run.decisions[index];
        decision.state = DecisionState::Resolved;
        decision.rev += 1;
        decision.resolution = Some(DecisionResolution {
            choice,
            options: input,
            note,
            at: self.at,
        });
        self.run.state = self
            .run
            .resume_state
            .take()
            .ok_or_else(|| invalid("Missing decision resume state"))?;
        match choice {
            C::SynthesizeWithDispute => self.synthesis(SynthesisMode::WithDispute(id)),
            C::AdoptClaude | C::AdoptGemini => {
                let role = lane::planner(usize::from(choice == C::AdoptGemini));
                self.synthesis(SynthesisMode::Adopt { role, decision: id });
            }
            C::ForceDispatch => self.dispatch_cards(),
            C::ReviseOnce => {
                let subject = first_subject(&cause)?;
                let step = self
                    .run
                    .step(subject)
                    .ok_or_else(|| invalid("No R2 dispute subject"))?;
                let round = step.spawn.spec.round + 1;
                let returned = self
                    .run
                    .current_cards()
                    .filter(|card| card.r2_result == Some(R2Result::Returned))
                    .map(|card| card.draft.key.clone())
                    .collect();
                self.run.r2_revision_used = true;
                self.card_revision(subject, round, returned);
            }
            C::AuthorizeExtraRound => {
                let card = self.card_mut(decision_card_key(&cause)?)?;
                card.r3_extra_rounds += 1;
                let spec = Self::execution_spec(card, card.attempts + 1, Some(id), effort_max);
                self.queue(spec);
            }
            C::AcceptCurrent => {
                self.card_mut(decision_card_key(&cause)?)?.exec_state = CardExecState::Accepted
            }
            C::AcceptFindings => {
                let subject = first_subject(&cause)?;
                let spec = self
                    .run
                    .step(subject)
                    .filter(|step| {
                        step.state == StepState::Done && step.spawn.spec.kind == StepKind::Execution
                    })
                    .ok_or_else(|| invalid("Harvest approval has no finished execution"))?
                    .spawn
                    .spec
                    .clone();
                self.execution_done(subject, &spec)?;
            }
            C::Replan => self.replan(id),
            C::RetryStep | C::Resume => {
                self.run
                    .work
                    .extend(cause.steps.into_iter().map(Work::Retry));
            }
            C::Stop => self.cancel(Some("User stopped the orchestration".to_owned())),
            C::RaiseBudget | C::UnlimitedThisRun => {
                return Err(invalid("Expected a run budget decision"));
            }
            C::AuthorizeExtraHeal
            | C::AcceptUnverified
            | C::SkipVerify
            | C::TrustAndRun
            | C::SwitchSeat
            | C::ConfirmSeat
            | C::RunWeakIsolation
            | C::WaitAndResume
            | C::Mediate
            | C::EjectCard
            | C::RequeueWithNotice
            | C::AcceptDrift
            | C::PickWinner => {
                return Err(invalid(
                    "This decision is not handled by the legacy orchestration engine",
                ));
            }
        }
        Ok(())
    }

    fn restart(&mut self) {
        let candidates: Vec<_> = self
            .run
            .steps
            .iter()
            .enumerate()
            .filter(|(_, step)| self.run.restart_candidate(step))
            .map(|(index, step)| (index, step.spawn.token.id))
            .collect();
        if candidates.is_empty() {
            return;
        }
        self.run.awaiting_restart.clear();
        for &(index, _) in &candidates {
            self.mark_failed(
                index,
                StepFailure {
                    code: ErrorCode::AppRestarted,
                    message: "App restarted".to_owned(),
                    remote_job_id: None,
                    external_approval_only: false,
                },
            );
        }
        self.request(
            DecisionKind::AppRestarted,
            candidates.into_iter().map(|(_, id)| id).collect(),
            None,
            None,
        );
    }

    fn cancel_steps(&mut self) {
        self.run.awaiting_restart.clear();
        let mut spans = Vec::new();
        for step in self.run.steps.iter_mut().filter(|step| step.is_active()) {
            if let Some(span) = step.current_span() {
                spans.push(span.span_id.clone());
            }
            step.state = StepState::Cancelled;
            step.ended_at = Some(self.at);
        }
        if !spans.is_empty() {
            self.effects.push(Effect::CancelSpans(spans));
        }
        self.run.work.clear();
        self.run.deferred.clear();
    }

    fn interrupt_subordinates(&mut self, steps: Vec<StepToken>) -> Result<(), AppError> {
        let inactive = || AppError::new(ErrorCode::RunNotActive, "没有正在运行的下属步骤。");
        if steps.is_empty() {
            return Err(inactive());
        }
        let mut spans = Vec::with_capacity(steps.len());
        let mut ids = Vec::with_capacity(steps.len());
        let mut failure = StepFailure {
            code: ErrorCode::CancelledByUser,
            external_approval_only: false,
            message: "已打断下属步骤，保留规划席位与已落盘文件。".to_owned(),
            remote_job_id: None,
        };
        for token in steps {
            let index = self.active_index(token)?;
            let step = &self.run.steps[index];
            if !step.spawn.spec.subordinate() {
                return Err(inactive());
            }
            let span = step.current_span().ok_or_else(inactive)?;
            spans.push(span.span_id.clone());
            let mut step_failure = failure.clone();
            step_failure.remote_job_id.clone_from(&span.remote_job_id);
            if span.remote_job_id.is_some() {
                failure.remote_job_id.clone_from(&span.remote_job_id);
            }
            self.mark_failed(index, step_failure);
            self.run.steps[index].state = StepState::Cancelled;
            ids.push(token.id);
        }
        self.effects.push(Effect::CancelSpans(spans));
        self.request_interrupt(ids, None, failure);
        Ok(())
    }

    fn cancel(&mut self, reason: Option<String>) {
        self.cancel_steps();
        for card in self.current_cards_mut().filter(|card| !card_finished(card)) {
            card.exec_state = CardExecState::Cancelled;
        }
        if let Some(decision) = self
            .run
            .decisions
            .iter_mut()
            .find(|decision| decision.state == DecisionState::Pending)
        {
            decision.state = DecisionState::Superseded;
            decision.rev += 1;
        }
        self.run.state = State::Cancelled;
        self.run.resume_state = None;
        self.run.ended_at = Some(self.at);
        self.run.error = Some(StepFailure {
            code: ErrorCode::CancelledByUser,
            message: reason.unwrap_or_else(|| "User cancelled the orchestration".to_owned()),
            remote_job_id: None,
            external_approval_only: false,
        });
    }

    fn replan(&mut self, decision: DecisionId) {
        self.cancel_steps();
        for card in self.current_cards_mut() {
            card.exec_state = CardExecState::Cancelled;
        }
        self.run.replan_count += 1;
        self.enter(State::Planning);
        let proposals_done = self
            .run
            .steps
            .iter()
            .filter(|step| {
                step.spawn.spec.kind == StepKind::Proposal && step.state == StepState::Done
            })
            .count()
            == 2;
        if proposals_done {
            self.synthesis(SynthesisMode::Replan(decision));
        } else if self
            .run
            .steps
            .iter()
            .all(|step| step.spawn.spec.kind == StepKind::TriageReview)
        {
            self.proposals();
        } else {
            // A malformed proposal can itself trigger replan. Preserve its
            // logical identity and retry only inputs not successfully obtained.
            self.run.work.extend(
                self.run
                    .steps
                    .iter()
                    .filter(|step| {
                        step.spawn.spec.kind == StepKind::Proposal && step.state != StepState::Done
                    })
                    .map(|step| Work::Retry(step.spawn.token.id)),
            );
        }
    }

    fn advance(&mut self) -> Result<(), AppError> {
        if terminal(self.run.state) {
            return Ok(());
        }
        self.open_decision();
        if self.run.state == State::AwaitingDecision || !self.run.deferred.is_empty() {
            return Ok(());
        }
        self.drain_work()?;
        if self.run.state == State::Execution {
            let ready: Vec<_> = self
                .run
                .current_cards()
                .filter(|card| {
                    card.exec_state == CardExecState::Pending
                        && card.attempts == 0
                        && card
                            .draft
                            .depends_on
                            .iter()
                            .all(|key| self.run.card(key).is_some_and(card_finished))
                })
                .map(|card| Self::execution_spec(card, 1, None, false))
                .collect();
            for spec in ready {
                self.spawn(spec)?;
            }
            if self.run.current_cards().all(card_finished) {
                self.reporting();
                self.drain_work()?;
            }
        }
        Ok(())
    }

    fn drain_work(&mut self) -> Result<(), AppError> {
        while let Some(work) = self.run.work.pop_front() {
            match work {
                Work::Spawn(spec) => self.spawn(spec)?,
                Work::Retry(step) => self.retry(step)?,
            }
        }
        Ok(())
    }

    fn record(&mut self, spec: StepSpec, state: StepState) -> SpawnStep {
        let token = StepToken {
            id: StepId(self.run.steps.len() + 1),
            dispatch: 1,
        };
        let spawn = SpawnStep { token, spec };
        self.run.steps.push(Step {
            spawn: spawn.clone(),
            state,
            spans: Vec::new(),
            output: None,
            failure: None,
            created_at: self.at,
            ended_at: (state == StepState::Skipped).then_some(self.at),
        });
        spawn
    }

    fn skip(&mut self, spec: StepSpec) {
        let step = self.record(spec, StepState::Skipped);
        self.effects.push(Effect::Skip(step.token.id));
    }

    fn spawn(&mut self, spec: StepSpec) -> Result<(), AppError> {
        if state_for(&spec) != self.run.state {
            return Err(invalid("Cannot spawn work outside its phase"));
        }
        if let Some(key) = &spec.card_key {
            let card = self.card_mut(key)?;
            if spec.kind == StepKind::Execution {
                card.exec_state = CardExecState::Running;
                card.attempts = spec.attempt;
            } else if spec.kind == StepKind::R3Review {
                card.exec_state = CardExecState::Reviewing;
            }
        }
        let step = self.record(spec, StepState::Pending);
        self.effects.push(Effect::Spawn(step));
        Ok(())
    }

    fn retry(&mut self, id: StepId) -> Result<(), AppError> {
        let step = self
            .run
            .steps
            .iter_mut()
            .find(|step| step.spawn.token.id == id)
            .ok_or_else(|| invalid("Missing retry step"))?;
        if !matches!(step.state, StepState::Failed | StepState::Cancelled) {
            return Err(invalid("Only failed or interrupted steps can be retried"));
        }
        if step.spawn.spec.kind == StepKind::Proposal {
            step.spawn.token.dispatch += 1;
            step.state = StepState::Pending;
            step.failure = None;
            step.ended_at = None;
            self.effects.push(Effect::Spawn(step.spawn.clone()));
            Ok(())
        } else {
            let spec = step.spawn.spec.clone();
            self.spawn(spec)
        }
    }
}

fn interruption(cause: &DecisionCause) -> bool {
    cause.kind == DecisionKind::StepFailure
        && cause.failure.as_ref().is_some_and(|f| {
            matches!(
                f.code,
                ErrorCode::InterruptGuardTriggered | ErrorCode::CancelledByUser
            )
        })
}

fn first_subject(cause: &DecisionCause) -> Result<StepId, AppError> {
    cause
        .steps
        .first()
        .copied()
        .ok_or_else(|| invalid("Decision is missing a subject step"))
}

fn decision_card_key(cause: &DecisionCause) -> Result<&str, AppError> {
    cause
        .card_key
        .as_deref()
        .ok_or_else(|| invalid("Missing decision card key"))
}

fn step_card_key(spec: &StepSpec) -> Result<&str, AppError> {
    spec.card_key
        .as_deref()
        .ok_or_else(|| invalid("Missing step card key"))
}

fn card_finished(card: &TaskCard) -> bool {
    matches!(
        card.exec_state,
        CardExecState::Passed | CardExecState::Accepted | CardExecState::NotRun
    )
}

fn match_batch<'a>(
    expected: &[String],
    actual: impl Iterator<Item = &'a str>,
) -> Result<(), AppError> {
    let actual: BTreeSet<_> = actual.collect();
    if actual.len() != expected.len() || expected.iter().any(|key| !actual.contains(key.as_str())) {
        return Err(schema::invalid_output(
            "Output card keys do not match the dispatched batch",
        ));
    }
    Ok(())
}
