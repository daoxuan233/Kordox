mod adversarial;
mod judge;
pub mod report;
mod routing;
pub(crate) mod schedule;
pub(in crate::orchestrator) mod stats;
mod template;

use std::{
    collections::{BTreeMap, HashSet},
    sync::Arc,
};

use arr_ccp::wire::{RaceSeat, StartedSeat};
use arr_kernel_api::{isolation::IsolationMode, ActorContext, ConfirmGate};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use ts_rs::TS;

use super::{budget, workflow::WorkflowTemplateSpec, DispatchRequest, OrchestratorEngine};
use crate::{
    aliases::model::AliasConfig,
    error::{AppError, ErrorCode},
    ids::new_id,
    ipc::dto::{
        AdversarialSpec, BudgetLimitsV2, ExecutionMode, OrchStartReq, RaceStarted, RunBudgetReq,
        RunIsolationReq, WriteIsolationMode,
    },
    storage::Storage,
};

use judge::ScoredRace;
pub(crate) use template::workflow_id;

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename = "RaceSpecDto")]
pub struct RaceSpec {
    pub project_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub session_id: Option<String>,
    pub prompt: String,
    pub refs: Vec<String>,
    pub seats: Vec<RaceSeat>,
    pub budget: BudgetLimitsV2,
    #[serde(default)]
    pub adversarial: AdversarialSpec,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target: Option<String>,
}

pub(crate) struct RaceLaunch {
    pub template: WorkflowTemplateSpec,
    pub worktree_pins: BTreeMap<String, String>,
    pub origin: Option<Value>,
    pub schedule_pins: Option<RaceSchedulePins>,
}

impl From<(WorkflowTemplateSpec, BTreeMap<String, String>)> for RaceLaunch {
    fn from((template, worktree_pins): (WorkflowTemplateSpec, BTreeMap<String, String>)) -> Self {
        Self {
            template,
            worktree_pins,
            origin: None,
            schedule_pins: None,
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RaceSchedulePins {
    pub schedule_id: String,
    pub window_end_ms: i64,
    pub consent_audit_seq: i64,
}

pub(crate) struct RunPins {
    pub trees: BTreeMap<String, String>,
    pub schedule: Option<RaceSchedulePins>,
    pub clock: schedule::Clock,
    pub fresh_project: Option<String>,
}

impl RaceLaunch {
    pub(super) fn prepare(
        self,
        initial: &mut budget::Initial,
        scheduler: &schedule::Scheduler,
        fresh_project: Option<String>,
    ) -> Result<(WorkflowTemplateSpec, RunPins), AppError> {
        if let Some(origin) = self.origin {
            if let Some(value) = origin.pointer("/race/budget") {
                let budget: BudgetLimitsV2 =
                    serde_json::from_value(value.clone()).map_err(|_| invalid("spec.budget"))?;
                budget.check("spec.budget")?;
                initial.limits = Some(budget.limits());
            }
            initial.origin = origin;
        }
        Ok((
            self.template,
            RunPins {
                trees: self.worktree_pins,
                schedule: self.schedule_pins,
                clock: scheduler.clock(),
                fresh_project,
            },
        ))
    }
}

pub(crate) struct LaunchOptions<'a> {
    pub engine: &'a OrchestratorEngine,
    pub config: Arc<AliasConfig>,
    pub dispatch_gate: Option<ConfirmGate>,
    pub schedule: Option<RaceSchedulePins>,
    pub fresh_project: Option<String>,
}

pub(crate) fn invalid(path: &str) -> AppError {
    AppError::new(ErrorCode::InvalidArgument, format!("Invalid {path}"))
}

impl BudgetLimitsV2 {
    fn limits(self) -> budget::BudgetLimits {
        budget::BudgetLimits {
            max_tokens: self.max_tokens,
            max_cost_micros: self.max_cost_micros,
            warn_ratio: self.warn_ratio,
        }
    }

    pub(crate) fn check(self, path: &str) -> Result<(), AppError> {
        if self.v != budget::SCHEMA_VERSION {
            return Err(invalid(&format!("{path}.v")));
        }
        self.limits().validate().map_err(|_| invalid(path))
    }
}

impl RaceSpec {
    pub(crate) fn validate(&self) -> Result<WorkflowTemplateSpec, AppError> {
        if self.project_id.trim().is_empty() {
            return Err(invalid("spec.projectId"));
        }
        if self.prompt.trim().is_empty() || self.prompt.contains('\0') {
            return Err(invalid("spec.prompt"));
        }
        if !(2..=4).contains(&self.seats.len()) {
            return Err(invalid("spec.seats"));
        }
        let mut ids = HashSet::new();
        for (i, s) in self.seats.iter().enumerate() {
            if s.seat_id.trim().is_empty() || !ids.insert(s.seat_id.trim()) {
                return Err(invalid(&format!("spec.seats[{i}].seatId")));
            }
            if s.model.trim().is_empty() {
                return Err(invalid(&format!("spec.seats[{i}].model")));
            }
        }
        self.budget.check("spec.budget")?;
        template_for(self)
    }
}

fn template_for(spec: &RaceSpec) -> Result<WorkflowTemplateSpec, AppError> {
    if spec.adversarial.enabled {
        return adversarial::template_v2(spec);
    }
    template::template(&spec.seats)
}

fn reconcile_tick(db: &Storage, now: i64) {
    judge::reconcile(db, now);
}

fn record_observations(
    _tx: &rusqlite::Transaction<'_>,
    _race: &ScoredRace,
) -> Result<(), AppError> {
    stats::record(_tx, _race)
}

async fn after_scored(db: &Storage, run_id: &str, now: i64) -> Result<(), AppError> {
    report::write(db, run_id, now).await
}

pub(crate) async fn start_race_as(
    actor: &ActorContext,
    spec: RaceSpec,
    launch: LaunchOptions<'_>,
) -> Result<RaceStarted, AppError> {
    let engine = launch.engine;
    let companion = actor.channel().is_companion();
    let template = if companion {
        template_for(&spec)?
    } else {
        spec.validate()?
    };
    let workflow_id = template.id.clone();
    // The run's normal verification snapshot may describe a dirty working tree.
    // Pin the actual target commit independently, before dispatching any seat.
    let anchor = if spec.adversarial.enabled {
        Some(
            crate::sandbox::VerificationSource::race_target(
                &engine.services.db,
                &engine.services.runs,
                &spec.project_id,
                spec.target.as_deref(),
            )
            .await?
            .1,
        )
    } else {
        None
    };
    let (session_id, project) = match spec.session_id {
        Some(id) => {
            if !companion
                && engine
                    .services
                    .db
                    .get_session(&id)
                    .await?
                    .is_none_or(|s| s.summary.project_id != spec.project_id)
            {
                return Err(invalid("spec.sessionId"));
            }
            (id, launch.fresh_project)
        }
        None => (new_id(), Some(spec.project_id)),
    };
    // Reserve real card_worktrees keys before a seat can queue behind a shared budget.
    let trees: BTreeMap<_, _> = template
        .nodes
        .iter()
        .map(|n| (n.id.clone(), new_id()))
        .collect();
    let seats = spec
        .seats
        .into_iter()
        .zip(trees.values())
        .map(|(seat, id)| StartedSeat {
            seat_id: seat.seat_id,
            worktree_id: id.clone(),
        })
        .collect();
    let max_tokens = spec.budget.max_tokens;
    let input = DispatchRequest {
        request: OrchStartReq {
            session_id,
            workflow_id: Some(workflow_id.clone()),
            prompt: spec.prompt,
            refs: spec.refs,
            mode: Default::default(),
            review: None,
            pins: Default::default(),
            confirm: None,
            execution: ExecutionMode::Sandbox,
            write_isolation: Some(WriteIsolationMode::GitWorktree),
            isolation: Some(RunIsolationReq {
                mode: IsolationMode::Worktree,
                ..Default::default()
            }),
            budget: Some(RunBudgetReq { max_tokens }),
        },
        dispatch_gate: launch.dispatch_gate,
        budget_tokens: Some(max_tokens),
    };
    let mut race = RaceLaunch::from((template, trees));
    if !companion {
        let mut origin = budget::initial(actor, max_tokens).origin;
        origin["race"] = json!({"budget":spec.budget,"target":spec.target,"scheduleId":launch.schedule.as_ref().map(|p|&p.schedule_id)});
        if let Some(head) = anchor {
            origin["race"]["targetHead"] = json!(head);
            origin["race"]["adversarial"] = json!(spec.adversarial);
        }
        race.origin = Some(origin);
        race.schedule_pins = launch.schedule;
    }
    judge::register(engine);
    let run_id = engine
        .start_prepared_with_race_as(actor.clone(), launch.config, input, project, Some(race))
        .await?
        .run_id;
    Ok(RaceStarted {
        run_id,
        workflow_id,
        seats,
    })
}

impl OrchestratorEngine {
    #[doc(hidden)]
    pub async fn legacy_race_for_test(
        &self,
        _: arr_kernel_api::TestOnly,
        config: Arc<AliasConfig>,
        request: OrchStartReq,
        seats: &[RaceSeat],
        trees: BTreeMap<String, String>,
    ) -> Result<String, AppError> {
        let graph = template::template(seats)?;
        let receipt = self
            .start_prepared_as(
                ActorContext::desktop(),
                config,
                request.into(),
                None,
                Some((graph, trees)),
            )
            .await?;
        Ok(receipt.run_id)
    }

    pub async fn race_start(
        &self,
        config: Arc<AliasConfig>,
        spec: RaceSpec,
    ) -> Result<RaceStarted, AppError> {
        start_race_as(
            &ActorContext::desktop(),
            spec,
            LaunchOptions {
                engine: self,
                config,
                dispatch_gate: None,
                schedule: None,
                fresh_project: None,
            },
        )
        .await
    }
}
