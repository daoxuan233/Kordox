use std::collections::HashSet;

use super::{t1::MethodServices, t2::Approval};
use crate::{
    companion::invalid,
    error::AppError,
    ipc::dto::{
        BudgetLimitsV2, ExecutionMode, OrchStartReq, RunBudgetReq, RunIsolationReq,
        WriteIsolationMode,
    },
    orchestrator::{
        race::{start_race_as, LaunchOptions, RaceSpec},
        DispatchRequest,
    },
    storage::Storage,
};
use arr_ccp::wire::{Independence, OrchStartParams, OrchStartResult};
use arr_kernel_api::{isolation::IsolationMode, ActorContext};
use serde_json::Value;

pub(super) use crate::orchestrator::race::workflow_id;

pub(super) async fn start(
    db: &Storage,
    services: &MethodServices,
    actor: ActorContext,
    params: OrchStartParams,
    approval: Option<Approval>,
) -> Result<Value, AppError> {
    let (task, plan, direct) = match params {
        OrchStartParams::PlanOnly(p) => (p, true, false),
        OrchStartParams::SandboxWrite(p) => (p, false, false),
        OrchStartParams::Direct(p) => (p, false, true),
        OrchStartParams::Race(p) => {
            let (id, fresh_project) = super::t1::session(db, &p.project_id, p.session_id).await?;
            let mut models = HashSet::new();
            let low = p
                .seats
                .iter()
                .any(|s| !models.insert(s.model.trim().to_lowercase()));
            let spec = RaceSpec {
                project_id: p.project_id,
                session_id: Some(id),
                prompt: p.prompt,
                refs: p.refs,
                seats: p.seats,
                budget: BudgetLimitsV2 {
                    v: 2,
                    max_tokens: p.max_budget_tokens,
                    max_cost_micros: 0,
                    warn_ratio: 0.8,
                },
                adversarial: Default::default(),
                target: None,
            };
            let started = start_race_as(
                &actor,
                spec,
                LaunchOptions {
                    engine: &services.engine,
                    config: services.config.clone(),
                    dispatch_gate: approval.map(|a| a.gate),
                    schedule: None,
                    fresh_project,
                },
            )
            .await?;
            return serde_json::to_value(OrchStartResult {
                run_id: started.run_id,
                seats: started.seats,
                independence: low.then_some(Independence::Low),
            })
            .map_err(|_| invalid());
        }
    };
    let (session_id, project) = super::t1::session(db, &task.project_id, task.session_id).await?;
    let request = OrchStartReq {
        session_id,
        workflow_id: task.template_id,
        prompt: task.prompt,
        refs: task.refs,
        mode: Default::default(),
        review: None,
        pins: Default::default(),
        confirm: None,
        execution: if plan {
            ExecutionMode::PlanOnly
        } else {
            ExecutionMode::Sandbox
        },
        write_isolation: Some(if direct {
            WriteIsolationMode::WriteLock
        } else {
            WriteIsolationMode::GitWorktree
        }),
        isolation: Some(RunIsolationReq {
            mode: if direct {
                IsolationMode::Direct
            } else {
                IsolationMode::Worktree
            },
            ..Default::default()
        }),
        budget: Some(RunBudgetReq {
            max_tokens: task.max_budget_tokens,
        }),
    };
    let input = DispatchRequest {
        request,
        dispatch_gate: approval.as_ref().map(|a| a.gate.clone()),
        budget_tokens: Some(task.max_budget_tokens),
    };

    let run_id = services
        .engine
        .start_prepared_as(actor, services.config.clone(), input, project, None)
        .await?
        .run_id;
    serde_json::to_value(OrchStartResult {
        run_id,
        seats: vec![],
        independence: None,
    })
    .map_err(|_| invalid())
}
