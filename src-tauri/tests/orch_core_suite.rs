#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]
#[path = "../../tools/test_support/mod.rs"]
mod test_support;
use test_support::AssertValue as _;

use std::path::PathBuf;

use arrangement_studio::{
    error::ErrorCode,
    ipc::dto::{
        CardExecState, DecisionChoiceKind as Choice, DecisionKind, DecisionState, Effort,
        ExecutionMode, OrchestrationState as State, R2Result, R3Limit, ReviewConfig, ReviewVerdict,
        Role, StepKind as Kind, StepState, TaskCardStage, TriageLevel, VerifiedLevel,
    },
    orchestrator::core::{
        assert_invariants,
        rules::EffortMax,
        schema::{PLAN_INFO, REVIEW_INFO},
        transition,
        triage::{score, TriageConfig},
        DecisionId, DecisionInput, Effect, Event, Reply, RulesConfig, RunSnapshot,
        SandboxPlacement, SpanBinding, SpawnStep, StepFailure, StepId, StepToken, SynthesisMode,
    },
    runner::contract::RunnerKind,
};
use serde_json::{json, Value};

const PROPOSAL: &str = include_str!("fixtures/orch/proposal.md");
const PASS: &str = include_str!("fixtures/orch/pass.md");

struct Run {
    snapshot: RunSnapshot,
    rules: RulesConfig,
    effects: Vec<Effect>,
}

impl Run {
    fn fresh(review: ReviewConfig, execution: ExecutionMode, request: &str) -> Self {
        Self {
            snapshot: RunSnapshot::new(execution, score(request, 0, &TriageConfig::default())),
            rules: RulesConfig {
                review,
                effort_max: EffortMax {
                    allowed: true,
                    verified: Some(VerifiedLevel::Live),
                },
            },
            effects: Vec::new(),
        }
    }

    fn start(review: ReviewConfig, execution: ExecutionMode) -> Self {
        let mut run = Self::fresh(review, execution, "Add a button");
        run.send(Event::Start { at: 1 });
        run
    }

    fn send(&mut self, event: Event) {
        let t = transition(&self.snapshot, event.clone(), &self.rules)
            .unwrap_or_else(|error| panic!("{event:?}: {error}"));
        assert_invariants(&t.next).assert_value_with("valid successor");
        assert_eq!(t.next.rev, self.snapshot.rev + 1);
        assert_eq!(t.effects.last(), Some(&Effect::EmitRun));
        self.snapshot = t.next;
        self.effects = t.effects;
    }

    fn reject(&self, event: Event, code: ErrorCode) {
        let original = self.snapshot.clone();
        assert_eq!(
            transition(&self.snapshot, event, &self.rules)
                .err()
                .assert_value_with("reject")
                .code,
            code
        );
        assert_eq!(self.snapshot, original);
    }

    fn active(&self, kind: Kind) -> Vec<SpawnStep> {
        self.snapshot
            .steps
            .iter()
            .filter(|step| {
                step.spawn.spec.kind == kind
                    && matches!(step.state, StepState::Pending | StepState::Running)
            })
            .map(|step| step.spawn.clone())
            .collect()
    }

    fn one(&self, kind: Kind) -> SpawnStep {
        let active = self.active(kind);
        assert_eq!(
            active.len(),
            1,
            "{kind:?} active in {:?}",
            self.snapshot.state
        );
        active[0].clone()
    }

    fn emitted(&self) -> Vec<&SpawnStep> {
        self.effects
            .iter()
            .filter_map(|effect| {
                if let Effect::Spawn(step) = effect {
                    Some(step)
                } else {
                    None
                }
            })
            .collect()
    }

    fn bind(&mut self, step: &SpawnStep) {
        self.send(Event::StepStarted {
            step: step.token,
            at: 2,
            span: binding(step),
        });
    }

    fn finish(&mut self, step: &SpawnStep, output: impl Into<String>) {
        if self
            .snapshot
            .step(step.token.id)
            .assert_value_with("step")
            .state
            == StepState::Pending
        {
            self.bind(step);
        }
        self.send(Event::StepDone {
            step: step.token,
            output: output.into(),
            at: 3,
        });
    }

    fn complete(&mut self, kind: Kind, output: impl Into<String>) -> SpawnStep {
        let step = self.one(kind);
        self.finish(&step, output);
        step
    }

    fn fail(&mut self, step: &SpawnStep, code: ErrorCode, remote_id: Option<&str>) {
        self.send(Event::StepFailed {
            step: step.token,
            at: 4,
            failure: StepFailure {
                code,
                message: "example failure".to_owned(),
                remote_task_id: remote_id.map(str::to_owned),
            },
        });
    }

    fn decide_event(&self, choice: Choice, options: DecisionInput) -> Event {
        let pending = self
            .snapshot
            .pending_decision()
            .assert_value_with("pending decision");
        Event::Decide {
            decision: pending.id,
            rev: pending.rev,
            choice,
            options,
            note: None,
            at: 5,
        }
    }

    fn decide(&mut self, choice: Choice, options: DecisionInput) -> DecisionId {
        let event = self.decide_event(choice, options);
        let id = self
            .snapshot
            .pending_decision()
            .assert_value_with("pending decision")
            .id;
        self.send(event);
        id
    }

    fn choice(&mut self, choice: Choice) -> DecisionId {
        self.decide(choice, DecisionInput::default())
    }

    fn option(
        &self,
        choice: Choice,
    ) -> &arrangement_studio::orchestrator::core::rules::ChoiceOption {
        self.snapshot
            .pending_decision()
            .assert_value_with("decision")
            .options
            .choices
            .iter()
            .find(|option| option.choice == choice)
            .assert_value_with("option")
    }

    fn proposals(&mut self) {
        let proposals = self.active(Kind::Proposal);
        assert_eq!(proposals.len(), 2);
        for step in proposals.into_iter().rev() {
            self.finish(&step, PROPOSAL);
        }
    }

    fn r1(&mut self, claude: &str, gemini: &str) {
        let pair = self.active(Kind::R1Review);
        assert_eq!(pair.len(), 2);
        for (step, output) in pair.iter().zip([claude, gemini]) {
            self.finish(step, output);
        }
    }

    fn summary(&mut self) {
        let summary = self.complete(Kind::Summary, "Done.");
        assert_eq!(self.snapshot.state, State::Completed);
        assert_eq!(
            self.effects,
            vec![
                Effect::SetReply(Reply::Summary {
                    step: summary.token.id,
                    text: "Done.".to_owned()
                }),
                Effect::EmitRun,
            ]
        );
    }
}

fn binding(step: &SpawnStep) -> SpanBinding {
    let span_id = format!("span-{}-{}", step.token.id.0, step.token.dispatch);
    let sandbox = (step.spec.kind == Kind::Execution).then(|| {
        let root = if cfg!(windows) {
            r"C:\data\sandbox-work"
        } else {
            "/data/sandbox-work"
        };
        let work_dir = PathBuf::from(root).join(&span_id).join("work");
        SandboxPlacement {
            cwd: work_dir.clone(),
            span_work_dir: work_dir,
        }
    });
    SpanBinding {
        span_id,
        runner: step.spec.runner(),
        sandbox,
        started_at: None,
        remote_task_id: None,
    }
}

fn review_config(r1: bool, r2: bool, r3: bool) -> ReviewConfig {
    ReviewConfig {
        master: true,
        r1,
        r2,
        r3,
        r3_limit: R3Limit::Two,
    }
}

fn fenced(info: &str, value: Value) -> String {
    format!("```{info}\n{value}\n```")
}

fn draft(key: &str, deps: &[&str]) -> Value {
    json!({
        "key": key, "title": format!("Card {key}"), "goal": "Implement the fixture",
        "writeScope": ["src/demo.rs"], "acceptance": ["Tests pass"], "dependsOn": deps
    })
}

fn plan(cards: Vec<Value>) -> String {
    fenced(
        PLAN_INFO,
        json!({
            "summary": "A plan", "approach": ["Change"], "risks": [], "openQuestions": [], "taskCards": cards
        }),
    )
}

fn verdict(verdict: &str, severity: &str) -> String {
    fenced(
        REVIEW_INFO,
        json!({
            "verdict": verdict, "points": [{"severity": severity, "text": "Review note", "ref": null}]
        }),
    )
}

fn batch(cards: &[(&str, &str)]) -> String {
    fenced(
        REVIEW_INFO,
        json!({
            "verdict": "pass", "points": [],
            "cards": cards.iter().map(|(key, outcome)| {
                json!({"key": key, "verdict": outcome, "note": "R2 note"})
            }).collect::<Vec<_>>()
        }),
    )
}

#[test]
fn d4_golden_32_cases() {
    // §1.4, bits in ascending order: R1, R2, R3, master.
    let when_master_on = [5, 7, 6, 8, 6, 8, 7, 9];
    for mask in 0..16 {
        for r3_limit in [R3Limit::One, R3Limit::Two] {
            let master = mask & 8 != 0;
            let review = ReviewConfig {
                master,
                r1: mask & 1 != 0,
                r2: mask & 2 != 0,
                r3: mask & 4 != 0,
                r3_limit,
            };
            let mut run = Run::start(review.clone(), ExecutionMode::Sandbox);
            let tag = (mask, r3_limit);
            assert_eq!(
                run.emitted()
                    .iter()
                    .map(|step| (step.spec.kind, step.spec.role))
                    .collect::<Vec<_>>(),
                [
                    (Kind::Proposal, Role::Claude),
                    (Kind::Proposal, Role::Gemini)
                ],
                "{tag:?}"
            );
            // Live settings change must not alter any of the three effective gates.
            run.rules.review.master = !master;
            run.proposals();
            let mut expected = vec![
                (Kind::Proposal, Role::Claude, StepState::Done),
                (Kind::Proposal, Role::Gemini, StepState::Done),
            ];
            if master && review.r1 {
                for step in run.emitted() {
                    let subject = run
                        .snapshot
                        .step(step.spec.subject.assert_value_with("cross review subject"))
                        .assert_value_with("subject");
                    assert_ne!(subject.spawn.spec.role, step.spec.role);
                    assert_eq!(subject.spawn.spec.kind, Kind::Proposal);
                }
                run.r1(PASS, PASS);
                expected.extend([
                    (Kind::R1Review, Role::Claude, StepState::Done),
                    (Kind::R1Review, Role::Gemini, StepState::Done),
                ]);
            } else {
                expected.push((Kind::R1Review, Role::Claude, StepState::Skipped));
                assert!(run
                    .effects
                    .iter()
                    .any(|effect| matches!(effect, Effect::Skip(_))));
            }
            let issue = run.complete(Kind::Synthesis, plan(vec![draft("TC-01", &[])]));
            assert!(run
                .effects
                .iter()
                .any(|effect| matches!(effect, Effect::PersistCards(cards)
                if cards.len() == 1 && cards[0].stage == TaskCardStage::Issued)));
            expected.push((Kind::Synthesis, Role::Claude, StepState::Done));
            let r2_state = if master && review.r2 {
                let r2 = run.one(Kind::R2Review);
                assert_eq!(r2.spec.subject, Some(issue.token.id));
                run.bind(&r2);
                assert_eq!(run.snapshot.cards[0].stage, TaskCardStage::R2Review);
                run.finish(&r2, batch(&[("TC-01", "pass")]));
                StepState::Done
            } else {
                assert_eq!(run.snapshot.cards[0].r2_result, Some(R2Result::Skipped));
                assert!(run
                    .effects
                    .iter()
                    .any(|effect| matches!(effect, Effect::Skip(_))));
                StepState::Skipped
            };
            expected.push((Kind::R2Review, Role::Gemini, r2_state));
            assert_eq!(run.snapshot.cards[0].stage, TaskCardStage::Dispatched);
            let execution = run.complete(Kind::Execution, "Sandbox output");
            assert_eq!(execution.spec.subject, Some(issue.token.id));
            expected.push((Kind::Execution, Role::Codex, StepState::Done));
            let r3_state = if master && review.r3 {
                let r3 = run.complete(Kind::R3Review, PASS);
                assert_eq!(r3.spec.subject, Some(execution.token.id));
                StepState::Done
            } else {
                assert!(run
                    .effects
                    .iter()
                    .any(|effect| matches!(effect, Effect::Skip(_))));
                StepState::Skipped
            };
            expected.push((Kind::R3Review, Role::Claude, r3_state));
            run.summary();
            expected.push((Kind::Summary, Role::Controller, StepState::Done));
            let steps = &run.snapshot.steps;
            assert_eq!(
                steps
                    .iter()
                    .map(|step| (step.spawn.spec.kind, step.spawn.spec.role, step.state))
                    .collect::<Vec<_>>(),
                expected,
                "{tag:?}"
            );
            assert!(
                steps
                    .iter()
                    .all(|step| (step.state == StepState::Skipped) == step.spans.is_empty()),
                "{tag:?}"
            );
            assert_eq!(
                steps.iter().map(|step| step.spans.len()).sum::<usize>(),
                if master { when_master_on[mask & 7] } else { 5 },
                "{tag:?}"
            );
            assert_eq!(
                steps
                    .iter()
                    .filter(|step| step.spawn.spec.kind == Kind::Proposal
                        && step.spawn.spec.role == Role::Gemini)
                    .map(|step| step.spans.len())
                    .sum::<usize>(),
                1,
                "{tag:?}"
            );
        }
    }
}

fn plan_dispute() -> Run {
    let mut run = Run::start(review_config(true, false, false), ExecutionMode::PlanOnly);
    run.proposals();
    // R1 must inspect both the verdict and the severity of individual findings.
    run.r1(PASS, &verdict("pass", "blocking"));
    assert!(run.emitted().iter().all(|step| step.spec.round == 2));
    run.r1(&verdict("blocking", "minor"), PASS);
    assert!(run.emitted().is_empty());
    assert_eq!(
        run.snapshot
            .pending_decision()
            .assert_value_with("R1 dispute")
            .cause
            .kind,
        DecisionKind::D4PlanDispute
    );
    run
}

#[test]
fn r1_second_round_pass_and_explicit_dispute_choices() {
    let mut first = Run::start(review_config(true, false, false), ExecutionMode::PlanOnly);
    first.proposals();
    first.r1(&verdict("changes_requested", "blocking"), PASS);
    first.r1(&verdict("changes_requested", "major"), PASS);
    assert_eq!(
        first.one(Kind::Synthesis).spec.synthesis,
        Some(SynthesisMode::Combine)
    );

    for choice in [
        Choice::SynthesizeWithDispute,
        Choice::AdoptClaude,
        Choice::AdoptGemini,
        Choice::Replan,
        Choice::Stop,
    ] {
        let mut run = plan_dispute();
        assert!(run.option(Choice::SynthesizeWithDispute).recommended);
        assert!(run.option(Choice::Stop).requires_confirm);
        let id = run.choice(choice);
        let expected = match choice {
            Choice::SynthesizeWithDispute => SynthesisMode::WithDispute(id),
            Choice::AdoptClaude => SynthesisMode::Adopt {
                role: Role::Claude,
                decision: id,
            },
            Choice::AdoptGemini => SynthesisMode::Adopt {
                role: Role::Gemini,
                decision: id,
            },
            Choice::Replan => SynthesisMode::Replan(id),
            Choice::Stop => {
                assert_eq!(run.snapshot.state, State::Cancelled);
                continue;
            }
            _ => unreachable!("test choices"),
        };
        assert_eq!(run.one(Kind::Synthesis).spec.synthesis, Some(expected));
        run.complete(Kind::Synthesis, plan(vec![]));
        assert_eq!(run.snapshot.state, State::Reporting);
        run.summary();
    }
}

#[test]
fn r2_revises_only_returned_cards_and_review_covers_whole_batch() {
    let mut run = Run::start(review_config(false, true, true), ExecutionMode::PlanOnly);
    run.proposals();
    let original = run.complete(
        Kind::Synthesis,
        plan(vec![draft("TC-01", &[]), draft("TC-02", &["TC-01"])]),
    );
    let first = run.complete(
        Kind::R2Review,
        batch(&[("TC-01", "pass"), ("TC-02", "returned")]),
    );
    assert_eq!(run.snapshot.cards[1].stage, TaskCardStage::R2Result);
    assert_eq!(run.snapshot.cards[1].r2_result, Some(R2Result::Returned));
    let revise = run.one(Kind::CardRevision);
    assert_eq!(revise.spec.batch_keys, ["TC-02"]);
    assert_eq!(revise.spec.subject, Some(first.token.id));
    run.finish(&revise, plan(vec![draft("TC-02", &["TC-01"])]));
    assert_eq!(run.snapshot.cards[0].issuing_step, original.token.id);
    assert_eq!(run.snapshot.cards[1].issuing_step, revise.token.id);
    assert_eq!(run.snapshot.cards[1].revision, 2);
    assert_eq!(run.snapshot.cards[1].stage, TaskCardStage::Issued);
    let second = run.one(Kind::R2Review);
    assert_eq!(
        (second.spec.round, second.spec.subject),
        (2, Some(revise.token.id))
    );
    assert_eq!(second.spec.batch_keys, ["TC-01", "TC-02"]);
    run.finish(&second, batch(&[("TC-01", "pass"), ("TC-02", "pass")]));
    assert!(run
        .snapshot
        .current_cards()
        .all(|card| card.stage == TaskCardStage::Dispatched
            && card.exec_state == CardExecState::NotRun
            && card.attempts == 0));
    assert!(run.active(Kind::Execution).is_empty());
    run.summary();
}

fn card_dispute() -> Run {
    let mut run = Run::start(review_config(false, true, false), ExecutionMode::PlanOnly);
    run.proposals();
    run.complete(Kind::Synthesis, plan(vec![draft("TC-01", &[])]));
    run.complete(Kind::R2Review, batch(&[("TC-01", "returned")]));
    run.complete(Kind::CardRevision, plan(vec![draft("TC-01", &[])]));
    run.complete(Kind::R2Review, batch(&[("TC-01", "returned")]));
    assert_eq!(
        run.snapshot
            .pending_decision()
            .assert_value_with("R2 dispute")
            .cause
            .kind,
        DecisionKind::D4TaskcardDispute
    );
    run
}

#[test]
fn r2_manual_revision_once_then_force_dispatch_keeps_review_facts() {
    let mut run = card_dispute();
    assert!(run.option(Choice::ForceDispatch).requires_confirm);
    assert!(!run.option(Choice::ReviseOnce).recommended);
    run.choice(Choice::ReviseOnce);
    run.complete(Kind::CardRevision, plan(vec![draft("TC-01", &[])]));
    assert_eq!(run.one(Kind::R2Review).spec.round, 3);
    run.complete(Kind::R2Review, batch(&[("TC-01", "returned")]));
    assert!(run.option(Choice::ReviseOnce).disabled_reason.is_some());
    run.reject(
        run.decide_event(Choice::ReviseOnce, DecisionInput::default()),
        ErrorCode::OrchInvalidTransition,
    );
    run.choice(Choice::ForceDispatch);
    assert_eq!(run.snapshot.cards[0].r2_result, Some(R2Result::Returned));
    assert_eq!(run.snapshot.cards[0].r2_note.as_deref(), Some("R2 note"));
    assert_eq!(run.snapshot.cards[0].exec_state, CardExecState::NotRun);
    run.summary();
}

#[test]
fn r2_partial_batch_and_revision_cycles_pause_without_auto_retry() {
    let mut run = Run::start(review_config(false, true, false), ExecutionMode::PlanOnly);
    run.proposals();
    run.complete(
        Kind::Synthesis,
        plan(vec![draft("TC-01", &[]), draft("TC-02", &["TC-01"])]),
    );
    for invalid in [PASS.to_owned(), batch(&[("TC-01", "pass")])] {
        run.complete(Kind::R2Review, invalid);
        assert_eq!(
            run.snapshot
                .pending_decision()
                .assert_value_with("schema decision")
                .cause
                .kind,
            DecisionKind::PlanInvalid
        );
        assert!(run.emitted().is_empty());
        run.choice(Choice::RetryStep);
        assert_eq!(run.one(Kind::R2Review).spec.round, 1);
    }
    run.complete(
        Kind::R2Review,
        batch(&[("TC-01", "returned"), ("TC-02", "pass")]),
    );
    let bad = run.complete(Kind::CardRevision, plan(vec![draft("TC-01", &["TC-02"])]));
    assert_eq!(
        run.snapshot
            .pending_decision()
            .assert_value_with("schema decision")
            .cause
            .kind,
        DecisionKind::PlanInvalid
    );
    assert!(run.snapshot.cards[0].draft.depends_on.is_empty());
    run.choice(Choice::RetryStep);
    let retry = run.complete(Kind::CardRevision, plan(vec![draft("TC-01", &[])]));
    assert_ne!(retry.token, bad.token);
    assert_eq!(retry.spec.round, bad.spec.round);
    run.complete(
        Kind::R2Review,
        batch(&[("TC-01", "pass"), ("TC-02", "pass")]),
    );
    run.summary();
}

fn executing(r3: bool, limit: R3Limit, cards: Vec<Value>) -> Run {
    let mut run = Run::start(
        ReviewConfig {
            r3_limit: limit,
            ..review_config(false, false, r3)
        },
        ExecutionMode::Sandbox,
    );
    run.proposals();
    run.complete(Kind::Synthesis, plan(cards));
    assert_eq!(run.snapshot.state, State::Execution);
    run
}

#[test]
fn dag_dispatches_all_ready_then_unlocks_only_satisfied_dependencies() {
    let mut run = executing(
        false,
        R3Limit::Two,
        vec![
            draft("TC-04", &["TC-02", "TC-03"]),
            draft("TC-02", &["TC-01"]),
            draft("TC-01", &[]),
            draft("TC-03", &[]),
        ],
    );
    let roots = run.active(Kind::Execution);
    assert_eq!(
        roots
            .iter()
            .map(|step| step.spec.card_key.as_deref())
            .collect::<Vec<_>>(),
        [Some("TC-01"), Some("TC-03")]
    );
    run.finish(&roots[0], "First root");
    assert_eq!(run.emitted().len(), 1);
    let child = run.emitted()[0].clone();
    assert_eq!(child.spec.card_key.as_deref(), Some("TC-02"));
    run.finish(&child, "Child");
    assert!(run.emitted().is_empty());
    run.finish(&roots[1], "Second root");
    assert_eq!(
        run.one(Kind::Execution).spec.card_key.as_deref(),
        Some("TC-04")
    );
    run.complete(Kind::Execution, "Last card");
    run.summary();
}

#[test]
fn r3_12_combinations_require_a_new_authorization_for_each_extra_round() {
    for limit in [R3Limit::One, R3Limit::Two] {
        for extra in 0..=2 {
            for effort_max in [false, true] {
                let mut run = executing(true, limit, vec![draft("TC-01", &[])]);
                let base = u32::from(limit as u8);
                let mut authorized = None;
                for k in 1..=base + extra {
                    let execution = run.complete(Kind::Execution, "Output in sandbox");
                    assert_eq!(execution.spec.attempt, k);
                    assert_eq!(execution.spec.seed_attempt(), (k > 1).then(|| k - 1));
                    assert_eq!(execution.spec.authorized_by, authorized);
                    assert_eq!(
                        execution.spec.effort_override,
                        (k > base && effort_max).then_some(Effort::Max)
                    );
                    let r3 = run.complete(Kind::R3Review, verdict("changes_requested", "minor"));
                    assert_eq!(r3.spec.round, k);
                    assert_eq!(r3.spec.attempt, k);
                    assert_eq!(r3.spec.authorized_by, authorized);
                    if k < base {
                        assert!(run.snapshot.pending_decision().is_none());
                    } else {
                        let fuse = run
                            .snapshot
                            .pending_decision()
                            .assert_value_with("fused at limit");
                        assert_eq!(fuse.cause.kind, DecisionKind::R3Fuse);
                        assert_eq!(fuse.cause.steps, [r3.token.id]);
                        assert_eq!(run.snapshot.cards[0].exec_state, CardExecState::Fused);
                        assert_eq!(run.snapshot.cards[0].r3_extra_rounds, k - base);
                        assert!(run.active(Kind::Execution).is_empty());
                        assert!(run.option(Choice::AcceptCurrent).recommended);
                        if k < base + extra {
                            authorized = Some(run.decide(
                                Choice::AuthorizeExtraRound,
                                DecisionInput {
                                    effort_max,
                                    ..DecisionInput::default()
                                },
                            ));
                            assert_eq!(run.snapshot.cards[0].r3_extra_rounds, k - base + 1);
                        }
                    }
                }
                if extra == 2 {
                    assert!(run
                        .option(Choice::AuthorizeExtraRound)
                        .disabled_reason
                        .is_some());
                    run.reject(
                        run.decide_event(Choice::AuthorizeExtraRound, DecisionInput::default()),
                        ErrorCode::OrchInvalidTransition,
                    );
                }
                assert_eq!(run.snapshot.cards[0].attempts, base + extra);
                run.choice(Choice::AcceptCurrent);
                assert_eq!(run.snapshot.cards[0].exec_state, CardExecState::Accepted);
                assert!(run.snapshot.cards[0].last_r3_review.is_some());
                run.summary();
            }
        }
    }
}

#[test]
fn r3_unparsed_retries_same_attempt_even_after_an_extra_authorization() {
    let mut run = executing(true, R3Limit::One, vec![draft("TC-01", &[])]);
    run.complete(Kind::Execution, "Output");
    run.complete(Kind::R3Review, verdict("blocking", "major"));
    assert!(!run.option(Choice::AcceptCurrent).recommended);
    let authorized = run.choice(Choice::AuthorizeExtraRound);
    run.complete(Kind::Execution, "New output");
    let bad = run.complete(Kind::R3Review, verdict("unparsed", "minor"));
    assert_eq!(
        run.snapshot
            .step(bad.token.id)
            .assert_value_with("unparsed")
            .review_verdict(),
        Some(ReviewVerdict::Unparsed)
    );
    assert_eq!(
        run.snapshot
            .pending_decision()
            .assert_value_with("failure")
            .cause
            .kind,
        DecisionKind::StepFailure
    );
    assert!(run.emitted().is_empty());
    run.choice(Choice::RetryStep);
    let bad_again = run.one(Kind::R3Review);
    run.fail(&bad_again, ErrorCode::PlanOutputInvalid, None);
    assert_eq!(
        run.snapshot
            .step(bad_again.token.id)
            .assert_value_with("unparsed")
            .review_verdict(),
        Some(ReviewVerdict::Unparsed)
    );
    run.choice(Choice::RetryStep);
    let retry = run.complete(Kind::R3Review, PASS);
    assert_ne!(retry.token, bad_again.token);
    assert_eq!(
        (
            retry.spec.attempt,
            retry.spec.round,
            retry.spec.authorized_by
        ),
        (2, 2, Some(authorized))
    );
    assert_eq!(
        (
            run.snapshot.cards[0].attempts,
            run.snapshot.cards[0].r3_extra_rounds
        ),
        (2, 1)
    );
    run.summary();
}

#[test]
fn optional_max_requires_allowance_and_live_verification_not_just_listed() {
    let mut run = executing(true, R3Limit::One, vec![draft("TC-01", &[])]);
    run.complete(Kind::Execution, "Output");
    run.rules.effort_max = EffortMax::default();
    run.complete(Kind::R3Review, verdict("changes_requested", "major"));
    let decision = run.snapshot.pending_decision().assert_value_with("fuse");
    assert!(decision.options.effort_max_disabled_reason.is_some());
    assert!(run
        .option(Choice::AuthorizeExtraRound)
        .disabled_reason
        .is_none());
    let input = DecisionInput {
        effort_max: true,
        confirm_new_remote_task: false,
    };
    run.reject(
        run.decide_event(Choice::AuthorizeExtraRound, input),
        ErrorCode::EffortUnsupported,
    );
    run.rules.effort_max = EffortMax {
        allowed: true,
        verified: Some(VerifiedLevel::Listed),
    };
    run.reject(
        run.decide_event(Choice::AuthorizeExtraRound, input),
        ErrorCode::ModelUnverified,
    );
    run.choice(Choice::AuthorizeExtraRound);
    assert_eq!(run.one(Kind::Execution).spec.effort_override, None);
}

#[test]
fn fuses_are_queued_fifo_and_block_even_ready_dependents_until_all_decisions_settle() {
    let mut run = executing(
        true,
        R3Limit::One,
        vec![
            draft("TC-01", &[]),
            draft("TC-02", &[]),
            draft("TC-03", &["TC-01"]),
        ],
    );
    let executions = run.active(Kind::Execution);
    for step in &executions {
        run.finish(step, "Output");
    }
    let reviews = run.active(Kind::R3Review);
    for step in &reviews {
        run.bind(step);
    }
    run.finish(&reviews[1], verdict("changes_requested", "minor"));
    assert_eq!(run.snapshot.state, State::Execution);
    assert!(run.snapshot.pending_decision().is_none());
    assert_eq!(run.snapshot.deferred_decisions().count(), 1);
    assert!(run.emitted().is_empty());
    run.finish(&reviews[0], verdict("changes_requested", "minor"));
    assert_eq!(
        run.snapshot
            .pending_decision()
            .assert_value_with("first")
            .cause
            .card_key
            .as_deref(),
        Some("TC-02")
    );
    assert_eq!(run.snapshot.deferred_decisions().count(), 1);
    run.choice(Choice::AcceptCurrent);
    assert_eq!(
        run.snapshot
            .pending_decision()
            .assert_value_with("second")
            .cause
            .card_key
            .as_deref(),
        Some("TC-01")
    );
    assert!(run.emitted().is_empty());
    run.choice(Choice::AcceptCurrent);
    assert_eq!(
        run.one(Kind::Execution).spec.card_key.as_deref(),
        Some("TC-03")
    );
    run.complete(Kind::Execution, "Child");
    run.complete(Kind::R3Review, PASS);
    run.summary();
}

#[test]
fn blocked_dispatch_holds_review_when_parallel_execution_finishes() {
    let mut run = executing(
        true,
        R3Limit::One,
        vec![draft("TC-01", &[]), draft("TC-02", &[])],
    );
    let executions = run.active(Kind::Execution);
    run.finish(&executions[0], "First output");
    run.complete(Kind::R3Review, verdict("changes_requested", "major"));
    assert!(run.snapshot.pending_decision().is_none());
    run.finish(&executions[1], "Second output");
    assert_eq!(
        run.snapshot
            .pending_decision()
            .assert_value_with("fuse")
            .cause
            .card_key
            .as_deref(),
        Some("TC-01")
    );
    assert!(run.emitted().is_empty());
    run.choice(Choice::AcceptCurrent);
    assert_eq!(
        run.one(Kind::R3Review).spec.subject,
        Some(executions[1].token.id)
    );
    run.complete(Kind::R3Review, PASS);
    run.summary();
}

#[test]
fn a_fuse_waits_behind_an_already_pending_failure() {
    let mut run = executing(
        true,
        R3Limit::One,
        vec![draft("TC-01", &[]), draft("TC-02", &[])],
    );
    let executions = run.active(Kind::Execution);
    run.finish(&executions[0], "First output");
    run.fail(&executions[1], ErrorCode::ProcessTimeout, None);
    assert_eq!(
        run.snapshot
            .pending_decision()
            .assert_value_with("failure")
            .cause
            .kind,
        DecisionKind::StepFailure
    );
    run.complete(Kind::R3Review, verdict("changes_requested", "major"));
    assert_eq!(
        run.snapshot
            .deferred_decisions()
            .map(|cause| cause.kind)
            .collect::<Vec<_>>(),
        [DecisionKind::R3Fuse]
    );
    run.choice(Choice::RetryStep);
    assert_eq!(
        run.snapshot
            .pending_decision()
            .assert_value_with("deferred fuse")
            .cause
            .kind,
        DecisionKind::R3Fuse
    );
    assert!(run.emitted().is_empty());
    run.choice(Choice::AcceptCurrent);
    let retried = run.complete(Kind::Execution, "Second output");
    assert_ne!(executions[1].token.id, retried.token.id);
    assert_eq!(retried.spec.attempt, 1);
    run.complete(Kind::R3Review, PASS);
    run.summary();
}

#[test]
fn a_new_failure_surfaces_while_a_queued_fuse_waits_for_other_steps() {
    let mut run = executing(
        true,
        R3Limit::One,
        vec![
            draft("TC-01", &[]),
            draft("TC-02", &[]),
            draft("TC-03", &[]),
        ],
    );
    let executions = run.active(Kind::Execution);
    run.finish(&executions[0], "First output");
    run.complete(Kind::R3Review, verdict("changes_requested", "minor"));
    assert!(run.snapshot.pending_decision().is_none());
    run.fail(&executions[1], ErrorCode::ProcessTimeout, None);
    assert_eq!(
        run.snapshot
            .pending_decision()
            .assert_value_with("immediate failure")
            .cause
            .kind,
        DecisionKind::StepFailure
    );
    run.choice(Choice::RetryStep);
    assert!(run.emitted().is_empty());
    run.finish(&executions[2], "Third output");
    assert_eq!(
        run.snapshot
            .pending_decision()
            .assert_value_with("fuse now ready")
            .cause
            .kind,
        DecisionKind::R3Fuse
    );
    run.choice(Choice::AcceptCurrent);
    assert_eq!(
        run.emitted()
            .iter()
            .map(|step| step.spec.kind)
            .collect::<Vec<_>>(),
        [Kind::Execution, Kind::R3Review]
    );
    run.complete(Kind::Execution, "Second output");
    for review in run.active(Kind::R3Review) {
        run.finish(&review, PASS);
    }
    run.summary();
}

#[test]
fn replan_cancels_old_generation_remaps_edges_and_is_run_limited() {
    let mut run = executing(
        true,
        R3Limit::One,
        vec![draft("TC-01", &[]), draft("TC-02", &["TC-01"])],
    );
    run.complete(Kind::Execution, "Output");
    run.complete(Kind::R3Review, verdict("changes_requested", "major"));
    let decision = run.choice(Choice::Replan);
    assert_eq!(run.snapshot.replan_count, 1);
    assert!(run
        .snapshot
        .cards
        .iter()
        .all(|card| card.exec_state == CardExecState::Cancelled));
    assert_eq!(
        run.one(Kind::Synthesis).spec.synthesis,
        Some(SynthesisMode::Replan(decision))
    );
    run.complete(
        Kind::Synthesis,
        plan(vec![draft("TC-01", &[]), draft("TC-05", &["TC-01"])]),
    );
    assert_eq!(
        run.snapshot
            .current_cards()
            .map(|card| card.draft.key.as_str())
            .collect::<Vec<_>>(),
        ["TC-03", "TC-05"]
    );
    assert_eq!(
        run.snapshot
            .card("TC-05")
            .assert_value_with("new child")
            .draft
            .depends_on,
        ["TC-03"]
    );
    assert_eq!(
        run.one(Kind::Execution).spec.card_key.as_deref(),
        Some("TC-03")
    );
    run.complete(Kind::Execution, "Output");
    run.complete(Kind::R3Review, verdict("changes_requested", "major"));
    assert!(run.option(Choice::Replan).disabled_reason.is_some());
    run.reject(
        run.decide_event(Choice::Replan, DecisionInput::default()),
        ErrorCode::OrchInvalidTransition,
    );
    run.choice(Choice::Stop);
    assert_eq!(run.snapshot.state, State::Cancelled);
}

#[test]
fn malformed_proposal_and_synthesis_need_manual_retry_or_replan() {
    let mut run = Run::start(review_config(false, false, false), ExecutionMode::PlanOnly);
    let pair = run.active(Kind::Proposal);
    run.finish(&pair[1], "not a plan");
    assert_eq!(
        run.snapshot
            .pending_decision()
            .assert_value_with("invalid")
            .cause
            .kind,
        DecisionKind::PlanInvalid
    );
    assert!(!run.option(Choice::RetryStep).requires_confirm);
    let replan = run.choice(Choice::Replan);
    // Both unfinished inputs are relaunched as new spans under their existing
    // logical proposal steps, even if an old spawn had not yet bound a span.
    let active = run.active(Kind::Proposal);
    assert_eq!(active.len(), 2);
    assert!(active
        .iter()
        .zip(pair.iter())
        .all(|(retry, old)| retry.token.id == old.token.id
            && retry.token.dispatch > old.token.dispatch));
    run.proposals();
    let first = run.complete(Kind::Synthesis, PROPOSAL);
    assert!(run.option(Choice::Replan).disabled_reason.is_some());
    assert_eq!(first.spec.synthesis, Some(SynthesisMode::Replan(replan)));
    run.choice(Choice::RetryStep);
    let retry = run.complete(Kind::Synthesis, plan(vec![]));
    assert_ne!(retry.token.id, first.token.id);
    assert_eq!(retry.spec, first.spec);
    run.summary();
}

#[test]
fn retry_pauses_parallel_work_and_requires_only_app_confirmation_when_needed() {
    for (code, old_remote, confirmation) in [
        (ErrorCode::ProcessTimeout, Some("old-id"), true),
        (ErrorCode::BridgeResultUnknown, None, true),
        (ErrorCode::BridgeConfirmRequired, None, false),
        (ErrorCode::AgyProxyPrecondition, None, false),
    ] {
        let mut run = Run::start(review_config(false, false, false), ExecutionMode::PlanOnly);
        let pair = run.active(Kind::Proposal);
        let (failed, other) = if code == ErrorCode::AgyProxyPrecondition {
            (&pair[1], &pair[0])
        } else {
            (&pair[0], &pair[1])
        };
        run.bind(failed);
        run.fail(failed, code, old_remote);
        let first = run
            .snapshot
            .pending_decision()
            .assert_value_with("step failure");
        assert_eq!(first.cause.kind, DecisionKind::StepFailure);
        assert_eq!(
            first
                .cause
                .failure
                .as_ref()
                .assert_value_with("failure")
                .remote_task_id
                .as_deref(),
            old_remote
        );
        assert_eq!(run.option(Choice::RetryStep).requires_confirm, confirmation);
        if code == ErrorCode::BridgeConfirmRequired {
            assert!(first
                .guidance
                .is_some_and(|guidance| guidance.contains("远端管理端")));
            assert_eq!(
                first
                    .options
                    .choices
                    .iter()
                    .map(|option| option.choice)
                    .collect::<Vec<_>>(),
                [Choice::RetryStep, Choice::Stop]
            );
        }
        let input = DecisionInput {
            confirm_new_remote_task: confirmation,
            effort_max: false,
        };
        let good_event = run.decide_event(Choice::RetryStep, input);
        let mut stale = good_event.clone();
        if let Event::Decide { rev, .. } = &mut stale {
            *rev += 1;
        }
        run.reject(stale, ErrorCode::DecisionStale);
        run.reject(
            run.decide_event(Choice::Replan, input),
            ErrorCode::OrchInvalidTransition,
        );
        run.reject(
            run.decide_event(
                Choice::RetryStep,
                DecisionInput {
                    effort_max: true,
                    ..input
                },
            ),
            ErrorCode::InvalidArgument,
        );
        let mut long_note = good_event.clone();
        if let Event::Decide { note, .. } = &mut long_note {
            *note = Some("注".repeat(2001));
        }
        run.reject(long_note, ErrorCode::InvalidArgument);
        if confirmation {
            run.reject(
                run.decide_event(Choice::RetryStep, DecisionInput::default()),
                ErrorCode::InvalidArgument,
            );
        }
        run.finish(other, PROPOSAL);
        assert_eq!(run.snapshot.state, State::AwaitingDecision);
        assert!(run.emitted().is_empty());
        run.send(good_event.clone());
        run.reject(good_event, ErrorCode::DecisionStale);
        let retry = run.one(Kind::Proposal);
        assert_eq!(retry.token.id, failed.token.id);
        assert_ne!(retry.token.dispatch, failed.token.dispatch);
        run.reject(
            Event::StepDone {
                step: failed.token,
                output: PROPOSAL.to_owned(),
                at: 7,
            },
            ErrorCode::OrchInvalidTransition,
        );
        run.finish(&retry, PROPOSAL);
        assert_eq!(
            run.snapshot
                .step(retry.token.id)
                .assert_value_with("logical step")
                .spans
                .len(),
            2
        );
        run.complete(Kind::Synthesis, plan(vec![]));
        run.summary();
    }
}

#[test]
fn d16_failure_and_subordinate_interruption_pause_without_stopping_claude() {
    let mut run = Run::start(review_config(false, false, false), ExecutionMode::PlanOnly);
    let steps = run.active(Kind::Proposal);
    let claude = steps
        .iter()
        .find(|s| s.spec.role == Role::Claude)
        .assert_value();
    let gemini = steps
        .iter()
        .find(|s| s.spec.role == Role::Gemini)
        .assert_value();
    run.bind(claude);
    run.bind(gemini);
    run.reject(
        Event::InterruptSubordinates {
            at: 3,
            steps: vec![claude.token],
        },
        ErrorCode::RunNotActive,
    );
    run.send(Event::InterruptSubordinates {
        at: 3,
        steps: vec![gemini.token],
    });
    assert_eq!(run.snapshot.state, State::AwaitingDecision);
    assert_eq!(
        run.snapshot.step(claude.token.id).assert_value().state,
        StepState::Running
    );
    assert!(run
        .effects
        .contains(&Effect::CancelSpans(vec![binding(gemini).span_id])));
    assert_eq!(
        run.snapshot.pending_decision().assert_value().cause.kind,
        DecisionKind::StepFailure
    );
    run.option(Choice::Replan);
    run.option(Choice::RetryStep);
    run.option(Choice::Stop);
    run.finish(claude, PROPOSAL);
    run.choice(Choice::RetryStep);
    run.complete(Kind::Proposal, PROPOSAL);
    run.complete(Kind::Synthesis, plan(vec![]));
    let summary = run.one(Kind::Summary);
    run.bind(&summary);
    run.fail(&summary, ErrorCode::InterruptGuardTriggered, None);
    assert_eq!(run.snapshot.state, State::AwaitingDecision);
    assert!(
        run.snapshot.reply.is_none(),
        "D16 must not use the ordinary summary fallback"
    );
    run.option(Choice::Replan);
    run.choice(Choice::RetryStep);
    run.summary();
}

#[test]
fn restart_requires_user_resume_preserves_pending_decisions_and_relaunches_interrupted_work() {
    let mut run = Run::start(review_config(true, false, false), ExecutionMode::PlanOnly);
    let pair = run.active(Kind::Proposal);
    for step in &pair {
        run.bind(step);
    }
    run.send(Event::Restarted { at: 4 });
    assert_eq!(
        run.snapshot
            .pending_decision()
            .assert_value_with("restart")
            .cause
            .kind,
        DecisionKind::AppRestarted
    );
    assert!(run.option(Choice::Resume).requires_confirm);
    assert!(run.emitted().is_empty());
    assert!(run.snapshot.steps.iter().all(|step| step
        .failure
        .as_ref()
        .is_some_and(|failure| failure.code == ErrorCode::AppRestarted)));
    run.reject(
        run.decide_event(Choice::Resume, DecisionInput::default()),
        ErrorCode::InvalidArgument,
    );
    run.decide(
        Choice::Resume,
        DecisionInput {
            confirm_new_remote_task: true,
            ..DecisionInput::default()
        },
    );
    assert_eq!(run.emitted().len(), 2);
    run.proposals();

    let reviews = run.active(Kind::R1Review);
    run.finish(&reviews[0], "unparseable R1");
    assert_eq!(
        run.snapshot
            .step(reviews[0].token.id)
            .assert_value_with("review")
            .review_verdict(),
        Some(ReviewVerdict::Unparsed)
    );
    let original = run
        .snapshot
        .pending_decision()
        .assert_value_with("invalid review")
        .id;
    run.send(Event::Restarted { at: 7 });
    assert_eq!(
        run.snapshot
            .pending_decision()
            .assert_value_with("original")
            .id,
        original
    );
    assert_eq!(
        run.snapshot
            .deferred_decisions()
            .next()
            .assert_value_with("restart deferred")
            .kind,
        DecisionKind::AppRestarted
    );
    run.choice(Choice::RetryStep);
    assert!(!run.option(Choice::Resume).requires_confirm); // Only Gemini was interrupted.
    run.send(Event::Restarted { at: 8 }); // No in-flight span, no duplicate prompt.
    assert_eq!(run.snapshot.deferred_decisions().count(), 0);
    run.choice(Choice::Resume);
    run.r1(PASS, PASS);
    run.complete(Kind::Synthesis, plan(vec![]));

    let summary = run.one(Kind::Summary);
    run.bind(&summary);
    run.send(Event::Restarted { at: 9 });
    assert_eq!(run.snapshot.resume_state, Some(State::Reporting));
    run.choice(Choice::Resume);
    assert_ne!(run.one(Kind::Summary).token.id, summary.token.id);
    run.summary();
}

#[test]
fn triage_is_an_advisory_barrier_and_never_suppresses_the_proposal_pair() {
    for output in [
        Some(r#"{"level":"L1","reason":"reviewed"}"#),
        Some("not JSON"),
        None,
    ] {
        let mut run = Run::fresh(
            review_config(false, false, false),
            ExecutionMode::PlanOnly,
            "架构",
        );
        run.send(Event::Start { at: 1 });
        assert_eq!(
            run.emitted()
                .iter()
                .map(|step| step.spec.kind)
                .collect::<Vec<_>>(),
            [Kind::TriageReview]
        );
        let triage = run.one(Kind::TriageReview);
        if let Some(output) = output {
            run.finish(&triage, output);
        } else {
            run.fail(&triage, ErrorCode::ProcessTimeout, None);
        }
        let t = &run.snapshot.triage;
        assert_eq!(t.rule_level, TriageLevel::L3);
        assert_eq!(t.score_x10, 83);
        if output.is_some_and(|output| output.starts_with('{')) {
            assert_eq!(t.level, TriageLevel::L2);
            assert!(t.llm_reviewed && t.llm_span_id.is_some());
        } else {
            assert_eq!(t.level, TriageLevel::L3);
            assert!(!t.llm_reviewed);
        }
        assert_eq!(run.emitted().len(), 2);
        assert!(run
            .emitted()
            .iter()
            .all(|step| step.spec.kind == Kind::Proposal));
        assert!(run.snapshot.pending_decision().is_none());
        run.proposals();
        run.complete(Kind::Synthesis, plan(vec![]));
        run.summary();
    }
}

#[test]
fn fallback_reply_is_once_and_requires_a_finished_summary_step() {
    for malformed in [None, Some("字".repeat(801)), Some(" ".to_owned())] {
        let mut run = Run::start(review_config(false, false, false), ExecutionMode::PlanOnly);
        run.proposals();
        run.complete(Kind::Synthesis, plan(vec![]));
        let summary = run.one(Kind::Summary);
        if let Some(text) = malformed {
            run.finish(&summary, text);
        } else {
            run.fail(&summary, ErrorCode::ProcessTimeout, None);
        }
        assert_eq!(run.snapshot.state, State::Completed);
        assert_eq!(
            run.snapshot.reply,
            Some(Reply::Fallback {
                step: summary.token.id
            })
        );
        assert_eq!(
            run.effects,
            [
                Effect::SetReply(Reply::Fallback {
                    step: summary.token.id
                }),
                Effect::EmitRun
            ]
        );
    }
}

#[test]
fn all_nonterminal_states_can_cancel_and_preserve_observed_outputs() {
    let cancel = Event::Cancel {
        at: 42,
        reason: Some("Stop now".to_owned()),
    };
    let review = review_config(false, false, false);
    let mut fresh = Run::fresh(review.clone(), ExecutionMode::PlanOnly, "");
    fresh.reject(Event::Restarted { at: 1 }, ErrorCode::OrchInvalidTransition);
    fresh.send(cancel.clone());
    assert!(fresh.snapshot.steps.is_empty());

    let mut triage = Run::fresh(review.clone(), ExecutionMode::PlanOnly, "架构");
    triage.send(Event::Start { at: 1 });
    triage.send(cancel.clone());
    assert_eq!(triage.snapshot.steps[0].state, StepState::Cancelled);

    let mut assigning = Run::start(review_config(false, true, false), ExecutionMode::PlanOnly);
    assigning.proposals();
    assigning.complete(Kind::Synthesis, plan(vec![draft("TC-01", &[])]));
    assert_eq!(assigning.snapshot.state, State::AssignTasks);
    assigning.send(cancel.clone());
    assert_eq!(
        assigning.snapshot.cards[0].exec_state,
        CardExecState::Cancelled
    );

    let mut running = executing(
        false,
        R3Limit::Two,
        vec![
            draft("TC-01", &[]),
            draft("TC-02", &[]),
            draft("TC-03", &[]),
        ],
    );
    let roots = running.active(Kind::Execution);
    running.finish(&roots[0], "Keep output");
    running.bind(&roots[1]);
    running.bind(&roots[2]);
    running.send(cancel.clone());
    assert_eq!(
        running.effects,
        [
            Effect::CancelSpans(vec![binding(&roots[1]).span_id, binding(&roots[2]).span_id]),
            Effect::EmitRun
        ]
    );
    assert_eq!(
        running
            .snapshot
            .error
            .as_ref()
            .assert_value_with("cancel error")
            .code,
        ErrorCode::CancelledByUser
    );
    assert_eq!(running.snapshot.ended_at, Some(42));
    assert_eq!(running.snapshot.cards[0].exec_state, CardExecState::Passed);
    assert_eq!(
        running.snapshot.cards[1].exec_state,
        CardExecState::Cancelled
    );
    assert!(running
        .snapshot
        .step(roots[0].token.id)
        .assert_value_with("completed step")
        .output
        .is_some());

    let mut waiting = plan_dispute();
    waiting.send(cancel.clone());
    assert!(waiting.snapshot.pending_decision().is_none());
    assert_eq!(
        waiting.snapshot.decisions[0].state,
        DecisionState::Superseded
    );

    let mut reporting = Run::start(review, ExecutionMode::PlanOnly);
    reporting.proposals();
    reporting.complete(Kind::Synthesis, plan(vec![]));
    reporting.send(cancel);
    assert_eq!(reporting.snapshot.state, State::Cancelled);
    assert!(reporting.snapshot.reply.is_none());
}

#[test]
fn every_event_class_is_rejected_in_every_terminal_state() {
    let mut completed = Run::start(review_config(false, false, false), ExecutionMode::PlanOnly);
    completed.proposals();
    completed.complete(Kind::Synthesis, plan(vec![]));
    completed.summary();
    let spawn = completed.snapshot.steps[0].spawn.clone();
    let mut cancelled = Run::fresh(
        review_config(false, false, false),
        ExecutionMode::PlanOnly,
        "",
    );
    cancelled.send(Event::Cancel {
        at: 10,
        reason: None,
    });
    let mut failed = Run::fresh(
        review_config(false, false, false),
        ExecutionMode::PlanOnly,
        "",
    );
    failed.snapshot.state = State::Failed;
    failed.snapshot.ended_at = Some(11);
    assert_invariants(&failed.snapshot).assert_value_with("failed recovery snapshot");
    let events = [
        Event::Start { at: 20 },
        Event::StepStarted {
            step: spawn.token,
            span: binding(&spawn),
            at: 20,
        },
        Event::StepDone {
            step: spawn.token,
            output: String::new(),
            at: 20,
        },
        Event::StepFailed {
            step: spawn.token,
            failure: StepFailure {
                code: ErrorCode::ProcessTimeout,
                message: String::new(),
                remote_task_id: None,
            },
            at: 20,
        },
        Event::Decide {
            decision: DecisionId(1),
            rev: 0,
            choice: Choice::Stop,
            options: DecisionInput::default(),
            note: None,
            at: 20,
        },
        Event::Restarted { at: 20 },
        Event::Cancel {
            at: 20,
            reason: None,
        },
    ];
    for run in [&completed, &failed, &cancelled] {
        for event in events.iter().cloned() {
            run.reject(event, ErrorCode::OrchInvalidTransition);
        }
    }
}

fn violates(run: &RunSnapshot, name: &str) {
    let error = assert_invariants(run)
        .err()
        .assert_value_with("invariant violation");
    assert_eq!(error.code, ErrorCode::OrchInvalidTransition);
    assert!(error.message.starts_with(name), "{error}");
}

#[test]
fn each_invariant_rejects_a_corrupt_snapshot() {
    let mut run = executing(true, R3Limit::One, vec![draft("TC-01", &[])]);
    let mut corrupt = run.snapshot.clone();
    corrupt.ended_at = Some(1);
    violates(&corrupt, "I-1");

    let mut corrupt = run.snapshot.clone();
    corrupt.state = State::AwaitingDecision;
    corrupt.resume_state = Some(State::Execution);
    violates(&corrupt, "I-2");

    let mut corrupt = run.snapshot.clone();
    corrupt
        .steps
        .retain(|step| step.spawn.spec.role != Role::Gemini);
    violates(&corrupt, "I-3");

    let mut corrupt = run.snapshot.clone();
    corrupt.cards[0].r3_extra_rounds = 3;
    violates(&corrupt, "I-4");

    let exec = run.one(Kind::Execution);
    run.bind(&exec);
    let mut corrupt = run.snapshot.clone();
    let bound = corrupt
        .steps
        .iter_mut()
        .find(|step| step.spawn == exec)
        .assert_value_with("execution");
    bound.spans[0]
        .1
        .sandbox
        .as_mut()
        .assert_value_with("sandbox")
        .cwd
        .push("outside");
    violates(&corrupt, "I-5");

    let mut corrupt = run.snapshot.clone();
    corrupt.reply = Some(Reply::Fallback {
        step: exec.token.id,
    });
    violates(&corrupt, "I-6");

    run.finish(&exec, "Output");
    run.complete(Kind::R3Review, verdict("changes_requested", "minor"));
    run.choice(Choice::AuthorizeExtraRound);
    run.complete(Kind::Execution, "Extra round");
    let extra = run.one(Kind::R3Review);
    let mut corrupt = run.snapshot.clone();
    let extra_step = corrupt
        .steps
        .iter_mut()
        .find(|step| step.spawn == extra)
        .assert_value_with("R3");
    extra_step.spawn.spec.authorized_by = None;
    violates(&corrupt, "I-4");
}

#[test]
fn callers_cannot_bind_wrong_runner_cwd_or_stale_tokens() {
    let mut run = executing(false, R3Limit::Two, vec![draft("TC-01", &[])]);
    let exec = run.one(Kind::Execution);
    run.reject(Event::Start { at: 9 }, ErrorCode::OrchInvalidTransition);
    run.reject(
        Event::StepDone {
            step: exec.token,
            output: String::new(),
            at: 9,
        },
        ErrorCode::OrchInvalidTransition,
    );
    let mut bad_runner = binding(&exec);
    bad_runner.runner = RunnerKind::MacBridge;
    let mut bad_path = binding(&exec);
    bad_path.sandbox.as_mut().assert_value_with("sandbox").cwd = PathBuf::from("project-root");
    let mut fake_placement = binding(&exec);
    let work = fake_placement.sandbox.as_mut().assert_value_with("sandbox");
    work.cwd = work.cwd.join("..").join("work");
    work.span_work_dir = work.cwd.clone();
    let mut old_placement = binding(&exec);
    let work = old_placement.sandbox.as_mut().assert_value_with("sandbox");
    let temp_base = std::env::temp_dir().join("arrangement-studio");
    work.cwd = temp_base.join(&old_placement.span_id).join("work");
    work.span_work_dir = work.cwd.clone();
    for span in [bad_runner, bad_path, fake_placement, old_placement] {
        run.reject(
            Event::StepStarted {
                step: exec.token,
                span,
                at: 9,
            },
            ErrorCode::OrchInvalidTransition,
        );
    }
    run.bind(&exec);
    run.reject(
        Event::StepStarted {
            step: exec.token,
            span: binding(&exec),
            at: 9,
        },
        ErrorCode::OrchInvalidTransition,
    );
    run.reject(
        Event::StepDone {
            step: StepToken {
                id: StepId(0),
                dispatch: 1,
            },
            output: String::new(),
            at: 9,
        },
        ErrorCode::OrchInvalidTransition,
    );
    run.finish(&exec, "Output");
    run.summary();
}

mod contracts {
    use super::*;
    use arrangement_studio::{
        ipc::dto::TriageBand,
        orchestrator::core::{
            prompts::{
                build_prompt, PromptInput, PromptLimits, AGY_ARG_MAX_BYTES, PROMPT_MAX_BYTES,
                R3_DIFF_MAX_BYTES, SUMMARY_FACTS_MAX_BYTES,
            },
            schema::{parse_plan, parse_review, PlanKind, TriageReview, MAX_BLOCK_BYTES},
            triage::apply_review,
        },
    };
    use serde::Deserialize;
    use sha2::{Digest, Sha256};

    #[derive(Deserialize)]
    struct GoldenTriage {
        prompt: String,
        pad: usize,
        refs: usize,
        score: u32,
        level: TriageLevel,
        band: TriageBand,
        reasons: Vec<String>,
    }

    #[test]
    fn triage_30_golden_prompts_and_exact_chinese_reasons() {
        let cases: Vec<GoldenTriage> =
            serde_json::from_str(include_str!("fixtures/orch/triage.json"))
                .assert_value_with("goldens");
        assert_eq!(cases.len(), 30);
        for (index, case) in cases.into_iter().enumerate() {
            let prompt = case.prompt + &"字".repeat(case.pad);
            let t = score(&prompt, case.refs, &TriageConfig::default());
            assert_eq!(
                (t.score_x10, t.level, t.band, t.reasons),
                (case.score, case.level, case.band, case.reasons),
                "golden prompt {}",
                index + 1
            );
            assert_eq!(t.rule_level, t.level);
            assert!(!t.llm_reviewed);
        }
    }

    #[test]
    fn triage_inclusive_boundary_edges_and_never_more_than_one_level() {
        use TriageBand::{Boundary, Clear};
        use TriageLevel::{L1, L2, L3};
        let config = TriageConfig::default();
        // The default arithmetic cannot produce 42..=52. Test both configured
        // interval edges directly without inventing a non-contract score rule.
        for (points, level, band) in [
            (41, L1, Clear),
            (42, L1, Boundary),
            (45, L1, Boundary),
            (46, L2, Boundary),
            (52, L2, Boundary),
            (53, L2, Clear),
            (73, L2, Clear),
            (74, L2, Boundary),
            (79, L2, Boundary),
            (80, L3, Boundary),
            (84, L3, Boundary),
            (85, L3, Clear),
        ] {
            assert_eq!(config.classify(points), (level, band), "{points}");
        }
        let custom = TriageConfig {
            l1_max_x10: 62,
            review_bands_x10: vec![(62, 62)],
            ..config.clone()
        };
        let lower = score("描述", 0, &custom);
        let upper = score("架构", 0, &config);
        let middle = score("描述", 4, &config);
        let requested = |level| {
            Ok(TriageReview {
                level,
                reason: "复核细节".to_owned(),
            })
        };
        for (original, target, expected) in [
            (lower, L3, L2),
            (upper, L1, L2),
            (middle.clone(), L1, L1),
            (middle, L3, L3),
        ] {
            let starting_level = original.level;
            let revised = apply_review(original, requested(target), Some("review-span".to_owned()));
            assert_eq!(revised.level, expected);
            assert_eq!(revised.rule_level, starting_level);
            assert_eq!(revised.llm_span_id.as_deref(), Some("review-span"));
            assert!(revised.llm_reviewed);
            assert_eq!(
                revised
                    .reasons
                    .iter()
                    .any(|reason| reason.contains("跨两级")),
                target != expected
            );
            assert_eq!(
                apply_review(revised.clone(), requested(target), None),
                revised
            );
        }
        let clear = score("描述", 0, &config);
        assert_eq!(apply_review(clear.clone(), requested(L3), None), clear);
    }

    #[test]
    fn schema_uses_last_exact_fence_and_rejects_truncated_final_output() {
        assert!(parse_plan(PROPOSAL, PlanKind::Proposal)
            .assert_value_with("proposal")
            .task_cards
            .is_none());
        assert_eq!(
            parse_plan(PROPOSAL, PlanKind::Synthesis)
                .err()
                .assert_value_with("missing tasks")
                .code,
            ErrorCode::PlanOutputInvalid
        );
        let final_plan = plan(vec![]).replace("A plan", "Latest");
        let decoy = final_plan
            .replace(PLAN_INFO, "json arrangement-plan/v10")
            .replace("Latest", "Wrong");
        let trailing = final_plan
            .replace(PLAN_INFO, &format!("{PLAN_INFO} "))
            .replace("Latest", "Trailing");
        let input = format!("{PROPOSAL}\n💡 extra prose\n{decoy}\n{final_plan}\n{trailing}")
            .replace('\n', "\r\n");
        assert_eq!(
            parse_plan(&input, PlanKind::Synthesis)
                .assert_value_with("last exact")
                .summary,
            "Latest"
        );
        let nested = format!("{PROPOSAL}\n~~~~text\n{final_plan}\n~~~~");
        assert_eq!(
            parse_plan(&nested, PlanKind::Proposal)
                .assert_value_with("nested decoy")
                .summary,
            "提案"
        );
        let unclosed = format!("{final_plan}\n```{PLAN_INFO}\n{{\"summary\":\"unfinished");
        for malformed in [
            unclosed,
            format!("{final_plan}\n```{PLAN_INFO}\nnot JSON\n```"),
        ] {
            assert_eq!(
                parse_plan(&malformed, PlanKind::Synthesis)
                    .err()
                    .assert_value_with("last is invalid")
                    .code,
                ErrorCode::PlanOutputInvalid
            );
        }
        let review = verdict("changes_requested", "major");
        let noise = verdict("blocking", "minor").replace(REVIEW_INFO, &format!(" {REVIEW_INFO}"));
        assert_eq!(
            parse_review(&format!("{PASS}\n{review}\n{noise}"))
                .assert_value_with("review")
                .verdict,
            ReviewVerdict::ChangesRequested
        );
        assert!(parse_review(PROPOSAL).is_err());
    }

    #[test]
    fn schema_bounds_payload_and_validates_required_fields_path_and_graph() {
        let base = plan(vec![]);
        let body = base.lines().nth(1).assert_value_with("body");
        let exact = format!(
            "```{PLAN_INFO}\n{body}{}\n```",
            " ".repeat(MAX_BLOCK_BYTES - body.len())
        );
        assert!(parse_plan(&exact, PlanKind::Synthesis).is_ok());
        let too_big = exact.replacen(body, &format!("{body} "), 1);
        let err = parse_plan(&too_big, PlanKind::Synthesis)
            .err()
            .assert_value_with("oversized");
        assert_eq!(err.code, ErrorCode::PlanOutputInvalid);
        assert!(err.message.contains("64 KiB"));

        let mut invalid_cards = vec![
            vec![draft("TC-01", &["TC-02"]), draft("TC-02", &["TC-01"])],
            vec![draft("TC-01", &["TC-01"])],
            vec![draft("TC-01", &["TC-99"])],
            vec![draft("TC-01", &[]), draft("TC-01", &[])],
            vec![draft("TC-１2", &[])],
            (1..=7).map(|i| draft(&format!("TC-{i:02}"), &[])).collect(),
        ];
        for path in ["../src", "src/../demo", "C:src", r"src\demo", "/src", ""] {
            let mut card = draft("TC-01", &[]);
            card["writeScope"] = json!([path]);
            invalid_cards.push(vec![card]);
        }
        let mut wide = draft("TC-01", &[]);
        wide["writeScope"] = json!((1..=21)
            .map(|i| format!("src/file-{i}"))
            .collect::<Vec<_>>());
        invalid_cards.push(vec![wide]);
        for cards in invalid_cards {
            assert_eq!(
                parse_plan(&plan(cards), PlanKind::Synthesis)
                    .err()
                    .assert_value_with("invalid cards")
                    .code,
                ErrorCode::PlanOutputInvalid
            );
        }
        for payload in [
            json!({"summary":"x","approach":[],"risks":[]}),
            json!({"summary":"x","approach":[],"risks":[],"openQuestions":[],"taskCards":null}),
            json!({"summary":"字".repeat(601),"approach":[],"risks":[],"openQuestions":[]}),
        ] {
            assert_eq!(
                parse_plan(&fenced(PLAN_INFO, payload), PlanKind::Proposal)
                    .err()
                    .assert_value_with("invalid plan")
                    .code,
                ErrorCode::PlanOutputInvalid
            );
        }
        for payload in [
            json!({"verdict":"unparsed","points":[]}),
            json!({"verdict":"pass"}),
            json!({"verdict":"pass","points":[{"severity":"invalid","text":"a"}]}),
            json!({"verdict":"pass","points":[],"cards":[
                {"key":"TC-01","verdict":"pass","note":""},
                {"key":"TC-01","verdict":"returned","note":""}
            ]}),
        ] {
            assert_eq!(
                parse_review(&fenced(REVIEW_INFO, payload))
                    .err()
                    .assert_value_with("invalid review")
                    .code,
                ErrorCode::PlanOutputInvalid
            );
        }
    }

    #[test]
    fn schema_fuzz_10_000_seeded_cases_are_deterministic() {
        let mut seed = 0x68f4_9479_a766_903bu64;
        let cycle = plan(vec![draft("TC-01", &["TC-02"]), draft("TC-02", &["TC-01"])]);
        let oversized_cards = plan((0..=6).map(|i| draft(&format!("TC-{i:02}"), &[])).collect());
        let final_plan = plan(vec![draft("TC-01", &[])]);
        let unicode_at = PROPOSAL
            .rfind("提案")
            .assert_value_with("UTF-8 characters in JSON");
        let mut ok_count = 0;
        let mut bad_count = 0;
        for i in 0..10_000 {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            let cut = seed as usize % (PROPOSAL.len() + 1);
            let noise = format!("g{:x} ♯\u{fffd}\0", seed);
            if i % 10 == 8 {
                let valid = format!("{noise}\n{PASS}\n{PASS}");
                let review_text =
                    String::from_utf8_lossy(&valid.as_bytes()[..seed as usize % (valid.len() + 1)]);
                let result =
                    || parse_review(&review_text).map_err(|error| (error.code, error.message));
                let first = result();
                assert_eq!(first, result(), "review {i}");
                if first.is_ok() {
                    ok_count += 1;
                } else {
                    bad_count += 1;
                }
                continue;
            }
            let (input, expect_ok) = match i % 10 {
                0 => (format!("{noise}\n{PROPOSAL}\n{noise}"), Some(true)),
                1 => (
                    String::from_utf8_lossy(&PROPOSAL.as_bytes()[..cut]).into_owned(),
                    None,
                ),
                2 => (
                    PROPOSAL.replace("{\"summary\"", &format!("{noise}{{\"summary\"")),
                    Some(false),
                ),
                3 => (
                    format!(
                        "{PROPOSAL}\n{noise}\n{}",
                        final_plan.replace("A plan", &format!("Plan {seed:x}"))
                    ),
                    Some(true),
                ),
                4 => (format!("{noise}\n{cycle}"), Some(false)),
                5 => {
                    let mut card = draft("TC-01", &[]);
                    card["writeScope"] = json!([format!("../escape-{seed:x}")]);
                    (format!("{PROPOSAL}\n{}", plan(vec![card])), Some(false))
                }
                6 => (format!("{noise}\n{oversized_cards}"), Some(false)),
                7 => (
                    format!("{PROPOSAL}\n{PROPOSAL}\n{noise}\n{final_plan}"),
                    Some(true),
                ),
                _ => (
                    String::from_utf8_lossy(
                        &PROPOSAL.as_bytes()[..unicode_at + 1 + seed as usize % 2],
                    )
                    .into_owned(),
                    Some(false),
                ),
            };
            let result = || {
                parse_plan(&input, PlanKind::Proposal).map_err(|error| (error.code, error.message))
            };
            let first = result();
            assert_eq!(first, result(), "plan {i}");
            if let Some(expect_ok) = expect_ok {
                assert_eq!(first.is_ok(), expect_ok, "plan {i}");
            }
            if let Err((code, _)) = first {
                assert_eq!(code, ErrorCode::PlanOutputInvalid);
                bad_count += 1;
            } else {
                ok_count += 1;
            }
        }
        assert_eq!(ok_count + bad_count, 10_000);
        assert!(ok_count >= 3000 && bad_count >= 4000);
    }

    fn truncation_of(input: &str) -> String {
        format!(
            "[已截断 {} 字节 · sha256={}]",
            input.len(),
            hex::encode(Sha256::digest(input.as_bytes()))
        )
    }

    #[test]
    fn prompts_keep_contract_and_small_sections_under_configured_and_absolute_limits() {
        let huge = "大段内容".repeat(30_000);
        let feedback = ["A small important finding"];
        for agy_max in [2048, AGY_ARG_MAX_BYTES, usize::MAX] {
            let limits = PromptLimits {
                agy_max_bytes: agy_max,
                global_max_bytes: usize::MAX,
            };
            let text = build_prompt(
                PromptInput::R1Review {
                    role: Role::Gemini,
                    other_proposal: &huge,
                    own_proposal: "An independent proposal",
                    previous_round: &feedback,
                },
                &limits,
            )
            .assert_value_with("bounded");
            assert!(text.len() <= agy_max.min(AGY_ARG_MAX_BYTES));
            assert!(text.contains(&truncation_of(&huge)));
            assert!(text.contains(REVIEW_INFO) && text.contains(feedback[0]));
            assert!(text.contains("An independent proposal") && !text.contains("大段内容"));
        }
        let project_paths = "src/项目路径.rs\n".repeat(1000);
        let limits = PromptLimits::default();
        for role in [Role::Claude, Role::Gemini] {
            let prompt = build_prompt(
                PromptInput::Proposal {
                    role,
                    request: "Request",
                    project_paths: &project_paths,
                },
                &limits,
            )
            .assert_value_with("proposal");
            assert!(prompt.contains(PLAN_INFO) && prompt.contains("Request"));
            assert!(prompt.contains(&truncation_of(&project_paths)));
            assert_eq!(prompt.contains("6000 字符"), role == Role::Claude);
        }
        let errors = [
            build_prompt(
                PromptInput::Proposal {
                    role: Role::Codex,
                    request: "",
                    project_paths: "",
                },
                &limits,
            ),
            build_prompt(
                PromptInput::Synthesis {
                    mode: SynthesisMode::Adopt {
                        role: Role::Controller,
                        decision: DecisionId(1),
                    },
                    request: "",
                    claude_proposal: "",
                    gemini_proposal: "",
                    reviews: &[],
                    dispute: "",
                },
                &limits,
            ),
        ];
        for error in errors {
            assert_eq!(
                error.err().assert_value_with("invalid role").code,
                ErrorCode::InvalidArgument
            );
        }
        let tiny = PromptLimits {
            agy_max_bytes: 10,
            ..limits
        };
        let triage = score("架构", 0, &TriageConfig::default());
        assert_eq!(
            build_prompt(
                PromptInput::TriageReview {
                    request: "",
                    triage: &triage
                },
                &tiny
            )
            .err()
            .assert_value_with("tiny limit")
            .code,
            ErrorCode::PromptTooLarge
        );
        let controller = build_prompt(
            PromptInput::TriageReview {
                request: &huge,
                triage: &triage,
            },
            &limits,
        )
        .assert_value_with("triage");
        assert!(controller.len() <= AGY_ARG_MAX_BYTES && controller.contains("scoreX10=83"));
    }

    #[test]
    fn prompts_cover_remaining_templates_and_summary_facts_are_valid_bounded_json() {
        let limits = PromptLimits::default();
        let huge = "超".repeat(50_000);
        let drafts = parse_plan(&plan(vec![draft("TC-01", &[])]), PlanKind::Synthesis)
            .assert_value_with("plan")
            .task_cards
            .assert_value_with("cards");
        let card = &drafts[0];
        for mode in [
            SynthesisMode::Combine,
            SynthesisMode::WithDispute(DecisionId(1)),
            SynthesisMode::Replan(DecisionId(1)),
            SynthesisMode::Adopt {
                role: Role::Claude,
                decision: DecisionId(1),
            },
            SynthesisMode::Adopt {
                role: Role::Gemini,
                decision: DecisionId(1),
            },
        ] {
            let synthesis = build_prompt(
                PromptInput::Synthesis {
                    mode,
                    request: "Request",
                    claude_proposal: &huge,
                    gemini_proposal: "Gemini proposal",
                    reviews: &["Review one", "Review two"],
                    dispute: "Decision receipt",
                },
                &limits,
            )
            .assert_value_with("synthesis");
            assert!(synthesis.len() <= PROMPT_MAX_BYTES && synthesis.contains("taskCards 必填"));
            assert!(
                synthesis.contains(&truncation_of(&huge)) && synthesis.contains("Gemini proposal")
            );
            assert!(
                synthesis.contains("Review one")
                    && synthesis.contains("Review two")
                    && synthesis.contains("Decision receipt")
            );
        }
        for (input, expected, ceiling) in [
            (
                PromptInput::R2Review { cards: &drafts },
                REVIEW_INFO,
                AGY_ARG_MAX_BYTES,
            ),
            (
                PromptInput::CardRevision {
                    returned: &drafts,
                    feedback: &huge,
                },
                PLAN_INFO,
                PROMPT_MAX_BYTES,
            ),
            (
                PromptInput::Execution {
                    card,
                    feedback: &huge,
                },
                "writeScope",
                PROMPT_MAX_BYTES,
            ),
            (
                PromptInput::R3Review {
                    card,
                    diff: &huge,
                    outputs: "file: sha256",
                },
                REVIEW_INFO,
                PROMPT_MAX_BYTES,
            ),
        ] {
            let prompt = build_prompt(input, &limits).assert_value_with("template");
            assert!(
                prompt.len() <= ceiling && prompt.contains(expected) && prompt.contains("TC-01")
            );
            if ceiling == PROMPT_MAX_BYTES {
                assert!(prompt.contains(&truncation_of(&huge)));
            }
        }
        let medium_diff = "d".repeat(R3_DIFF_MAX_BYTES + 1);
        let prompt = build_prompt(
            PromptInput::R3Review {
                card,
                diff: &medium_diff,
                outputs: "manifest",
            },
            &limits,
        )
        .assert_value_with("diff");
        assert!(prompt.contains(&truncation_of(&medium_diff)) && prompt.contains("manifest"));

        let small = json!({"triage":"L2","decisions":["receipt"]});
        let big = json!({"tooBig":huge,"triage":"L3","cards":["TC-01"]});
        for facts in [&small, &big] {
            let prompt =
                build_prompt(PromptInput::Summary { facts }, &limits).assert_value_with("summary");
            let body = prompt
                .split_once("\n## 事实 JSON\n")
                .assert_value_with("facts")
                .1;
            assert!(prompt.len() <= AGY_ARG_MAX_BYTES && body.len() <= SUMMARY_FACTS_MAX_BYTES);
            let parsed: Value = serde_json::from_str(body).assert_value_with("still valid JSON");
            if facts == &big {
                let original = serde_json::to_string(facts).assert_value_with("original JSON");
                let retained = serde_json::to_string(&parsed["facts"]).assert_value_with("subset");
                let expected = format!(
                    "[已截断 {} 字节 · sha256={}]",
                    original.len() - retained.len(),
                    hex::encode(Sha256::digest(original.as_bytes()))
                );
                assert_eq!(parsed["truncation"].as_str(), Some(expected.as_str()));
                assert_eq!(parsed["facts"], json!({"triage":"L3","cards":["TC-01"]}));
            } else {
                assert_eq!(&parsed, facts);
            }
        }
    }
}
