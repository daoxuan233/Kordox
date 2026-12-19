//! Commands shared by both schedulers and the standard plan's durable inputs.

use super::core::{
    self, rules::EffortMax, state::DecisionScope, triage::Triage, DecisionId, DecisionInput, Event,
    RulesConfig, RunSnapshot, SandboxPlacement, SpanBinding, StepFailure, StepId, StepToken,
    Transition,
};
use crate::{
    aliases::model::AliasConfig,
    approval::confirm,
    error::{AppError, ErrorCode},
    ipc::dto::{
        DecisionChoiceKind, OrchestrationRunView, OrchestrationState as State, ReviewConfig, Slot,
        SpanView, TriageView, VerifiedLevel,
    },
    runner::contract::RunnerKind,
    storage::repo::decisions::{DecisionActor, DecisionResolution, DecisionSubmission},
};
use arr_kernel_api::ConfirmGate;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{path::PathBuf, sync::Arc};
use tokio::{
    sync::{mpsc, oneshot},
    task::JoinHandle,
};

pub(super) enum Command {
    Decide(
        Box<DecisionSubmission>,
        Option<Arc<AliasConfig>>,
        oneshot::Sender<Result<OrchestrationRunView, AppError>>,
    ),
    Cancel(
        Box<arr_kernel_api::ActorContext>,
        Option<String>,
        Option<String>,
        oneshot::Sender<Result<(), AppError>>,
    ),
    InterruptSubordinates(oneshot::Sender<Result<(), AppError>>),
}

pub(super) struct ActorHandle {
    pub tx: mpsc::Sender<Command>,
    pub task: JoinHandle<()>,
}

pub(super) type StepKey = (usize, usize);

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Journal {
    pub(super) version: u8,
    pub(super) initial: TriageView,
    pub(super) decision_ids: Vec<String>,
    pub(super) events: Vec<Logged>,
}

impl Journal {
    pub(super) fn new(triage: Triage) -> Self {
        Self {
            version: 1,
            initial: triage.into(),
            decision_ids: vec![],
            events: vec![],
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Logged {
    #[serde(default)]
    pub(super) prereg: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) assessed: Option<String>,
    pub(super) at: i64,
    pub(super) max_allowed: bool,
    pub(super) max_verified: Option<VerifiedLevel>,
    pub(super) action: Action,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) enum Action {
    AwaitingBudget(StepKey),
    Interrupted(Observed),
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
        #[serde(default, skip_serializing_if = "Option::is_none")]
        harvest_context: Option<String>,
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

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Decide {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) new_max_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) budget_run: Option<String>,
    pub(super) id: usize,
    #[serde(skip)]
    pub(super) target_id: String,
    pub(super) rev: u64,
    pub(super) choice: DecisionChoiceKind,
    pub(super) effort_max: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) confirm: Option<ConfirmGate>,
    pub(super) note: Option<String>,
}

#[cfg(test)]
#[test]
fn pre_budget_journal_entry_keeps_its_ordinary_decision() -> Result<(), serde_json::Error> {
    let event: Logged = serde_json::from_value(json!({
        "at": 1, "max_allowed": false, "max_verified": null,
        "action": {"Decide": {"id":1, "rev":0, "choice":"stop", "effort_max":false, "note":null}}
    }))?;
    let Action::Decide(command) = event.action else {
        panic!("not a decision")
    };
    assert_eq!(command.id, 1);
    assert_eq!(command.choice, DecisionChoiceKind::Stop);
    assert!(command.budget_run.is_none() && command.new_max_tokens.is_none());
    Ok(())
}

impl Decide {
    pub(super) fn resolution(&self, verified: Option<&ConfirmGate>) -> DecisionResolution {
        DecisionResolution {
            choice: self.choice,
            note: self.note.clone(),
            actor: DecisionActor::User,
            choice_json: Some(match self.new_max_tokens {
                Some(n) => json!({"newMaxTokens": n, "confirm": verified}),
                None => json!({"effortMax": self.effort_max, "confirm": verified}),
            }),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Observed {
    pub(super) step: StepKey,
    pub(super) span_id: String,
    started_at: Option<i64>,
    remote_job: Option<String>,
}

impl Observed {
    pub(super) fn new(token: StepToken, span: &SpanView) -> Self {
        Self {
            step: key(token),
            span_id: span.id.clone(),
            started_at: span.started_at,
            remote_job: span.remote_job_id.clone(),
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
        binding.remote_job_id.clone_from(&self.remote_job);
        Ok(())
    }
}

impl Logged {
    pub(super) fn apply_scoped(
        &self,
        snapshot: &RunSnapshot,
        review: &ReviewConfig,
        text: Option<&str>,
        scope: DecisionScope<'_>,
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
            } => {
                snapshot.assign_transport(token(*step), runner.clone());
                Event::StepStarted {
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
                        remote_job_id: None,
                    },
                }
            }
            Action::Finish {
                step,
                observed,
                failure,
                harvest_context,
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
                            remote_job_id: observed.as_ref().and_then(|o| o.remote_job.clone()),
                            external_approval_only: confirm::external_approval_only(failure),
                        },
                    }
                } else {
                    let text = self.assessed.as_deref().or(text).unwrap_or_default();
                    let output = if snapshot.step(StepId(step.0)).is_some_and(|s| {
                        crate::storage::lane::slot(s.spawn.spec.role) == Slot::Planner
                            && !s.spawn.spec.subordinate()
                    }) {
                        text.char_indices()
                            .nth(8000)
                            .map_or(text, |(at, _)| &text[..at])
                    } else {
                        text
                    };
                    if harvest_context.is_some() {
                        Event::StepHarvested {
                            step: token(*step),
                            at,
                            output: output.to_owned(),
                        }
                    } else {
                        Event::StepDone {
                            step: token(*step),
                            at,
                            output: output.to_owned(),
                        }
                    }
                }
            }
            Action::AwaitingBudget(step) => Event::AwaitingBudget {
                step: token(*step),
                at,
            },
            Action::Interrupted(observed) => {
                observed.apply(&mut snapshot)?;
                Event::StepInterrupted {
                    step: token(observed.step),
                    at,
                }
            }
            Action::Decide(command) if command.budget_run.is_some() => Event::BudgetDecision {
                input: core::BudgetDecisionInput {
                    options: DecisionInput {
                        effort_max: command.effort_max,
                        confirm: command.confirm.clone(),
                    },
                    new_max_tokens: command.new_max_tokens,
                    run_id: command.budget_run.clone().unwrap_or_default(),
                    decision_id: command.target_id.clone(),
                },
                choice: command.choice,
                rev: command.rev,
                note: command.note.clone(),
                at,
            },
            Action::Decide(command) => Event::Decide {
                decision: DecisionId(command.id),
                rev: command.rev,
                choice: command.choice,
                at,
                options: DecisionInput {
                    effort_max: command.effort_max,
                    confirm: command.confirm.clone(),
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
        core::state::transition_scoped(
            &snapshot,
            event,
            &RulesConfig {
                review: review.clone(),
                effort_max: EffortMax {
                    allowed: self.max_allowed,
                    verified: self.max_verified,
                },
            },
            scope,
            self.prereg,
        )
    }
}

pub(super) fn restore_triage(view: TriageView) -> Triage {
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

fn key(step: StepToken) -> StepKey {
    (step.id.0, step.dispatch)
}
fn token((id, dispatch): StepKey) -> StepToken {
    StepToken {
        id: StepId(id),
        dispatch,
    }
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
    AppError::new(ErrorCode::RunNotActive, "没有正在运行的下属步骤。")
}
pub(super) fn recovery_error() -> AppError {
    AppError::new(
        ErrorCode::DbError,
        "Could not restore the orchestration checkpoint",
    )
}
pub(super) fn span_error(span: &SpanView, external_approval_only: bool) -> AppError {
    let code = span.error_code.as_deref().unwrap_or("PROCESS_SPAWN_FAILED");
    let message = span
        .error_message
        .as_deref()
        .unwrap_or("Step worker ended without a result");
    if external_approval_only {
        arr_cnp::rpc::remote_redispatch_required(message)
    } else {
        AppError::from_wire(code, message)
    }
}
