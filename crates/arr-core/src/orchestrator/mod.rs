#![forbid(unsafe_code)]

pub mod core;
pub(crate) mod dag_runtime;
pub(crate) mod effects;
mod report;
mod runtime;
pub mod workflow;

use std::{collections::HashMap, sync::Arc};

use tokio::sync::{mpsc, oneshot, watch, Mutex};

use crate::{
    aliases::model::AliasConfig,
    error::{AppError, ErrorCode},
    ipc::{
        dto::{
            InterruptScope, OrchCancelReq, OrchDecideReq, OrchGetReq, OrchInterruptReq,
            OrchStartReq, OrchStartRes, OrchTriagePreviewReq, OrchestrationRunView, TriagePreview,
            WriteIsolationMode,
        },
        events::OrchRunEvent,
    },
    projects::write_lock::ProjectWriteLock,
    runner::contract::RunnerSet,
    runs::RunService,
    storage::{
        repo::{audit_logs::AuditEntry, orchestration::NewRun},
        Storage,
    },
};

use self::{
    dag_runtime::DagScheduler,
    runtime::{Actor, ActorHandle, Command},
    workflow::{WorkflowTemplateSpec, BUILTIN_LAYOUT_DESIGN},
};

pub(crate) async fn custom_template(
    db: &Storage,
    workflow_id: Option<&str>,
) -> Result<Option<WorkflowTemplateSpec>, AppError> {
    match workflow_id {
        None | Some(BUILTIN_LAYOUT_DESIGN) => Ok(None),
        Some(id) => {
            let template = db.get_workflow_template(id).await?.ok_or_else(|| {
                AppError::new(ErrorCode::NotFound, "Workflow template was not found")
            })?;
            workflow::validate_workflow_template(&template)?;
            Ok(Some(template))
        }
    }
}

fn is_custom(workflow_id: Option<&str>) -> bool {
    workflow_id.is_some_and(|id| id != BUILTIN_LAYOUT_DESIGN)
}

struct Services {
    db: Storage,
    runs: RunService,
    runners: RunnerSet,
    write_locks: ProjectWriteLock,
}

type Emit = Arc<dyn Fn(OrchRunEvent) + Send + Sync>;

pub struct OrchestratorEngine {
    services: Arc<Services>,
    actors: Mutex<HashMap<String, ActorHandle>>,
    shutdown: watch::Sender<bool>,
    emit: Emit,
}

impl OrchestratorEngine {
    pub fn new(db: Storage, runs: RunService, runners: RunnerSet) -> Self {
        Self {
            services: Arc::new(Services {
                db,
                runs,
                runners,
                write_locks: ProjectWriteLock::default(),
            }),
            actors: Mutex::default(),
            shutdown: watch::channel(false).0,
            emit: Arc::new(|_| {}),
        }
    }

    pub fn with_write_locks(mut self, locks: ProjectWriteLock) -> Self {
        if let Some(services) = Arc::get_mut(&mut self.services) {
            services.write_locks = locks;
        }
        self
    }

    pub fn with_emitter(mut self, emit: impl Fn(OrchRunEvent) + Send + Sync + 'static) -> Self {
        self.emit = Arc::new(emit);
        self
    }

    pub async fn triage_preview(
        &self,
        config: &AliasConfig,
        req: OrchTriagePreviewReq,
    ) -> Result<TriagePreview, AppError> {
        let config = crate::policy::PolicyEngine::runtime_config(&self.services.db, config).await?;
        let settings = self.services.db.settings_get().await?;
        let triage = effects::score(&config, &req.prompt, req.refs.len());
        let (route, issues) = effects::routes(
            &config,
            triage.level,
            settings.route_mode,
            &settings.route_pins,
            false,
        );
        Ok(TriagePreview {
            triage: triage.into(),
            route,
            issues,
        })
    }

    pub async fn start(
        &self,
        config: Arc<AliasConfig>,
        req: OrchStartReq,
    ) -> Result<OrchStartRes, AppError> {
        use crate::ipc::dto::ExecutionMode;
        let db = &self.services.db;
        let base = config;
        let config = crate::policy::PolicyEngine::runtime_config(db, &base).await?;
        if req.prompt.trim().is_empty() || req.prompt.contains('\0') {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "A nonempty prompt without NUL is required",
            ));
        }
        if req.prompt.len() as u64 > config.limits.max_prompt_bytes {
            return Err(AppError::new(
                ErrorCode::PromptTooLarge,
                "Orchestration prompt exceeds the byte budget",
            ));
        }
        let settings = db.settings_get().await?;
        let review = req.review.unwrap_or(settings.review);
        let workflow = custom_template(db, req.workflow_id.as_deref()).await?;
        let execution = workflow.as_ref().map_or(req.execution, |template| {
            dag_runtime::execution_mode(template, req.execution)
        });
        let writes = workflow
            .as_ref()
            .map_or(execution == ExecutionMode::Sandbox, |template| {
                dag_runtime::has_writes(template, execution)
            });
        let isolation = req.write_isolation.unwrap_or_else(|| {
            workflow
                .as_ref()
                .map_or(settings.write_isolation, |template| {
                    template.isolation.write_isolation
                })
        });
        let refs = self
            .services
            .runs
            .orchestration_refs(db, &req.session_id, req.refs, writes.then_some(isolation))
            .await?;
        let triage = effects::score(&config, &req.prompt, refs.len());
        let route = if let Some(template) = &workflow {
            effects::SlotResolver {
                db,
                config: &config,
            }
            .routes(template, execution)
            .await?
        } else {
            let (route, issues) =
                effects::routes(&config, triage.level, req.mode, &req.pins, writes);
            if let Some(err) = issues.into_iter().next() {
                return Err(err);
            }
            route
        };
        let id = crate::ids::new_id();
        let write_lease = if writes && isolation == WriteIsolationMode::WriteLock {
            let session = db
                .get_session(&req.session_id)
                .await?
                .ok_or_else(|| AppError::new(ErrorCode::NotFound, "Session was not found"))?;
            Some(
                self.services
                    .write_locks
                    .acquire(&session.summary.project_id, &id)?,
            )
        } else {
            None
        };
        let mut actors = self.actors.lock().await;
        if *self.shutdown.borrow() {
            return Err(runtime::actor_stopped());
        }
        actors.retain(|_, handle| !handle.task.is_finished());
        let record = db
            .create_run_with_isolation(
                id,
                NewRun {
                    session_id: req.session_id,
                    user_prompt: req.prompt,
                    refs,
                    mode: req.mode,
                    execution,
                    pins: req.pins,
                    review,
                    aliases_revision: config.revision.clone(),
                    triage: Some(triage.clone().into()),
                    route,
                },
                isolation,
                req.workflow_id,
                workflow,
            )
            .await
            .map_err(|err| {
                if err.code == ErrorCode::OrchInvalidTransition {
                    AppError::new(ErrorCode::InvalidArgument, err.message)
                } else {
                    err
                }
            })?;
        let res = OrchStartRes {
            run_id: record.view.id.clone(),
            turn_id: record.view.turn_id.clone(),
        };
        let (ready, wait) = oneshot::channel();
        let handle = if is_custom(record.view.workflow_id.as_deref()) {
            DagScheduler::new(
                self.services.clone(),
                self.emit.clone(),
                record.view,
                Some(base),
                write_lease,
            )
            .await?
            .spawn(self.shutdown.subscribe(), Some(ready))
        } else {
            Actor::new(
                self.services.clone(),
                self.emit.clone(),
                record,
                Some(config),
                triage,
                write_lease,
            )
            .await?
            .spawn(self.shutdown.subscribe(), Some(ready))
        };
        actors.insert(res.run_id.clone(), handle);
        drop(actors);
        wait.await.map_err(|_| runtime::actor_stopped())??;
        Ok(res)
    }

    pub async fn get(&self, req: OrchGetReq) -> Result<OrchestrationRunView, AppError> {
        self.services.db.get_run_view(&req.run_id).await
    }

    pub async fn decide(
        &self,
        config: Option<Arc<AliasConfig>>,
        req: OrchDecideReq,
    ) -> Result<OrchestrationRunView, AppError> {
        let view = self.services.db.get_run_view(&req.run_id).await?;
        let config = match config {
            Some(config) if !is_custom(view.workflow_id.as_deref()) => {
                Some(crate::policy::PolicyEngine::runtime_config(&self.services.db, &config).await?)
            }
            config => config,
        };
        let tx = self.actor(&req.run_id, config.clone(), true).await?;
        let (reply, wait) = oneshot::channel();
        tx.send(Command::Decide(req, config, reply))
            .await
            .map_err(|_| runtime::stale())?;
        wait.await.map_err(|_| runtime::stale())?
    }

    pub async fn cancel(&self, req: OrchCancelReq) -> Result<(), AppError> {
        let tx = self.actor(&req.run_id, None, false).await?;
        let (reply, wait) = oneshot::channel();
        tx.send(Command::Cancel(req.reason, reply))
            .await
            .map_err(|_| runtime::actor_stopped())?;
        wait.await.map_err(|_| runtime::actor_stopped())?
    }

    pub async fn interrupt(&self, req: OrchInterruptReq) -> Result<(), AppError> {
        if req.scope == InterruptScope::WholeRun {
            let res = self
                .cancel(OrchCancelReq {
                    run_id: req.run_id.clone(),
                    reason: None,
                })
                .await;
            if res.is_ok() {
                let _ = self
                    .services
                    .db
                    .append_audit_log(AuditEntry {
                        actor: "user".into(),
                        action: "interrupt_whole_run".into(),
                        subject_type: Some("run".into()),
                        subject_id: Some(req.run_id),
                        payload: Some(serde_json::json!({"scope": "whole_run"})),
                    })
                    .await;
            }
            return res;
        }
        let tx = self
            .actors
            .lock()
            .await
            .get(&req.run_id)
            .filter(|handle| !handle.task.is_finished())
            .map(|handle| handle.tx.clone())
            .ok_or_else(runtime::no_subordinates)?;
        let (reply, wait) = oneshot::channel();
        tx.send(Command::InterruptSubordinates(reply))
            .await
            .map_err(|_| runtime::no_subordinates())?;
        wait.await.map_err(|_| runtime::no_subordinates())?
    }

    async fn actor(
        &self,
        id: &str,
        config: Option<Arc<AliasConfig>>,
        deciding: bool,
    ) -> Result<mpsc::Sender<Command>, AppError> {
        let mut actors = self.actors.lock().await;
        if *self.shutdown.borrow() {
            return Err(runtime::actor_stopped());
        }
        actors.retain(|_, handle| !handle.task.is_finished());
        if let Some(handle) = actors.get(id) {
            return Ok(handle.tx.clone());
        }
        let view = self.services.db.get_run_view(id).await?;
        if runtime::terminal(view.state) {
            return Err(if deciding {
                runtime::stale()
            } else {
                runtime::actor_stopped()
            });
        }
        let handle = if is_custom(view.workflow_id.as_deref()) {
            DagScheduler::new(self.services.clone(), self.emit.clone(), view, config, None)
                .await?
                .spawn(self.shutdown.subscribe(), None)
        } else {
            Actor::take_over(self.services.clone(), self.emit.clone(), view, config)
                .await?
                .spawn(self.shutdown.subscribe(), None)
        };
        let tx = handle.tx.clone();
        actors.insert(id.to_owned(), handle);
        Ok(tx)
    }

    /// Stop owned workers without issuing remote user-cancel commands, and wait
    /// until their storage handles have been released. The next open recovers them.
    pub async fn shutdown(self) {
        self.stop().await;
    }

    pub async fn stop(&self) {
        self.shutdown.send_replace(true);
        let actors = std::mem::take(&mut *self.actors.lock().await);
        for handle in actors.into_values() {
            if let Err(err) = handle.task.await {
                tracing::error!(%err, "Orchestration actor could not shut down");
            }
        }
    }
}

impl Drop for OrchestratorEngine {
    fn drop(&mut self) {
        self.shutdown.send_replace(true);
    }
}
