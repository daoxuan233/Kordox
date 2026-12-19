#![forbid(unsafe_code)]

pub(crate) mod budget;
pub mod core;
pub(crate) mod dag_runtime;
pub(crate) mod effects;
#[doc(hidden)]
pub mod events;
pub(crate) mod evidence;
pub(crate) mod kernel_events;
mod legacy_import;
pub(crate) mod m4_decision;
mod mailbox;
pub(crate) mod memory;
pub(crate) mod merge_queue;
pub(crate) mod plan_driver;
pub(crate) mod race;
mod report;
pub mod workflow;

use std::{collections::BTreeMap, sync::Arc};

use tokio::sync::{mpsc, oneshot, watch, Mutex};

use crate::{
    aliases::{model::AliasConfig, ModelAliasRegistry},
    approval::{
        guard::{Action, AdmissionTarget, DispatchMode, Guard},
        service::{
            approve_write, commit_isolation, run_guarded, DispatchApproval, IsolationRequest,
            WriteSeatRequest,
        },
    },
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ipc::{
        dto::{
            InterruptScope, OrchCancelReq, OrchDecideReq, OrchGetReq, OrchInterruptReq,
            OrchStartReq, OrchStartRes, OrchTriagePreviewReq, OrchWaitAndResumeReq,
            OrchestrationRunView, Role, RouteEntryView, RunEventsPageReq, RunEventsPageRes,
            StepKind, StepState, TriagePreview, WriteIsolationMode, RUN_EVENTS_PAGE_MAX,
        },
        events::OrchRunEvent,
    },
    policy::{PlacementBatch, PlacementCheck, PlacementContext, PolicyEngine},
    projects::write_lock::ProjectWriteLock,
    runner::contract::{RunnerKind, RunnerSet},
    runs::RunService,
    storage::{
        repo::{
            audit_logs::AuditEntry,
            orchestration::{NewRun, RunVerification},
        },
        Storage,
    },
};

use self::{
    dag_runtime::DagScheduler,
    mailbox::{ActorHandle, Command},
    plan_driver::{host::UnifiedHost, Engine},
    race::RaceLaunch,
    workflow::{WorkflowTemplateSpec, BUILTIN_LAYOUT_DESIGN},
};

pub(crate) async fn custom_template(
    db: &Storage,
    workflow_id: Option<&str>,
) -> Result<Option<WorkflowTemplateSpec>, AppError> {
    match workflow_id {
        None | Some(BUILTIN_LAYOUT_DESIGN | workflow::BUILTIN_KORDOX_STANDARD) => Ok(None),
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
    !matches!(
        workflow_id,
        None | Some(BUILTIN_LAYOUT_DESIGN | workflow::BUILTIN_KORDOX_STANDARD)
    )
}

async fn dispatch_next(
    db: &Storage,
    queued: crate::runs::QueuedStep,
) -> Result<crate::runs::StepStarted, AppError> {
    match db.admit_span(&queued.started.span_id, false).await? {
        budget::LaunchAdmission::Admitted => Ok(queued.launch()),
        // Dropping the permit wakes the worker without acquiring a slot.
        budget::LaunchAdmission::AwaitingBudget => Ok(queued.started),
    }
}

type WaitCommands = Arc<std::sync::Mutex<BTreeMap<String, mpsc::Sender<dag_runtime::WaitCommand>>>>;

struct Services {
    race_scheduler: Arc<race::schedule::Scheduler>,
    db: Storage,
    runs: RunService,
    runners: RunnerSet,
    write_locks: ProjectWriteLock,
    context: Option<Arc<arr_kernel_api::context::ContextServices>>,
    wait_commands: WaitCommands,
}

type Emit = Arc<dyn Fn(OrchRunEvent) + Send + Sync>;

/// Companion dispatch can require a separate gate alongside the seat and
/// isolation confirmations. In Direct mode, supply the dispatch gate through
/// `DispatchRequest.dispatch_gate`, not the seat's `request.confirm`.
/// Keep these transport inputs out of desktop IPC.
pub struct DispatchRequest {
    pub request: OrchStartReq,
    pub dispatch_gate: Option<arr_kernel_api::ConfirmGate>,
    pub budget_tokens: Option<u64>,
}

impl From<OrchStartReq> for DispatchRequest {
    fn from(request: OrchStartReq) -> Self {
        Self {
            request,
            dispatch_gate: None,
            budget_tokens: None,
        }
    }
}

pub struct OrchestratorEngine {
    services: Arc<EngineInner>,
}

pub(crate) struct EngineHandle(std::sync::Weak<EngineInner>);

impl EngineHandle {
    fn upgrade(&self) -> Option<Arc<EngineInner>> {
        self.0.upgrade()
    }
}

struct EngineInner {
    race_scheduler: Arc<race::schedule::Scheduler>,
    db: Storage,
    runs: RunService,
    runners: RunnerSet,
    wait_commands: WaitCommands,
    actors: Mutex<BTreeMap<String, ActorHandle>>,
    shutdown: watch::Sender<bool>,
    kernel_events: std::sync::OnceLock<kernel_events::KernelEventSink>,
    options: std::sync::RwLock<EngineOptions>,
}

#[derive(Clone)]
struct EngineOptions {
    write_locks: ProjectWriteLock,
    context: Option<Arc<arr_kernel_api::context::ContextServices>>,
    aliases: Option<Arc<ModelAliasRegistry>>,
    emit: Emit,
    placement_clock: Arc<dyn Fn() -> i64 + Send + Sync>,
}

impl EngineInner {
    pub(crate) fn is_shutting_down(&self) -> bool {
        *self.shutdown.borrow()
    }

    async fn lock_actors(
        &self,
    ) -> Result<tokio::sync::MutexGuard<'_, BTreeMap<String, ActorHandle>>, AppError> {
        // stop() joins workers under this lock; a worker may need the caller's project lock.
        let mut shutdown = self.shutdown.subscribe();
        loop {
            if *shutdown.borrow_and_update() {
                return Err(mailbox::actor_stopped());
            }
            tokio::select! {
                biased;
                changed = shutdown.changed() => changed.map_err(|_| mailbox::actor_stopped())?,
                actors = self.actors.lock() => {
                    if self.is_shutting_down() {
                        return Err(mailbox::actor_stopped());
                    }
                    return Ok(actors);
                }
            }
        }
    }

    fn options(&self) -> EngineOptions {
        self.options
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    // Actors pin the host's current services, but never own the actor registry.
    fn actor_services(&self, options: &EngineOptions) -> Arc<Services> {
        Arc::new(Services {
            race_scheduler: self.race_scheduler.clone(),
            db: self.db.clone(),
            runs: self.runs.clone(),
            runners: self.runners.clone(),
            wait_commands: self.wait_commands.clone(),
            write_locks: options.write_locks.clone(),
            context: options.context.clone(),
        })
    }
}

impl OrchestratorEngine {
    pub fn new(db: Storage, runs: RunService, runners: RunnerSet) -> Self {
        Self {
            services: Arc::new(EngineInner {
                race_scheduler: Default::default(),
                db,
                runs,
                runners,
                wait_commands: Default::default(),
                actors: Mutex::default(),
                shutdown: watch::channel(false).0,
                kernel_events: Default::default(),
                options: std::sync::RwLock::new(EngineOptions {
                    write_locks: ProjectWriteLock::default(),
                    context: None,
                    aliases: None,
                    emit: Arc::new(|_| {}),
                    placement_clock: Arc::new(now_utc_ms),
                }),
            }),
        }
    }

    fn handle(&self) -> EngineHandle {
        EngineHandle(Arc::downgrade(&self.services))
    }

    pub fn with_kernel_events(self, sink: events::KernelEventSink) -> Self {
        if self.services.kernel_events.set(sink.clone()).is_ok() {
            memory::distill::start(&self.services, &sink);
            evidence::start(
                &self.services,
                sink.clone(),
                self.services.shutdown.subscribe(),
            );
            merge_queue::scheduler::start(
                self.services.db.clone(),
                self.services.runs.clone(),
                sink,
                self.services.shutdown.subscribe(),
                self.handle(),
            );
        }
        self
    }

    fn configure(self, update: impl FnOnce(&mut EngineOptions)) -> Self {
        update(
            &mut self
                .services
                .options
                .write()
                .unwrap_or_else(std::sync::PoisonError::into_inner),
        );
        self
    }

    pub fn with_context(
        self,
        context: Option<Arc<arr_kernel_api::context::ContextServices>>,
    ) -> Self {
        self.configure(|options| options.context = context)
    }

    pub fn with_write_locks(self, locks: ProjectWriteLock) -> Self {
        self.configure(|options| options.write_locks = locks)
    }

    pub fn with_aliases(self, aliases: Arc<ModelAliasRegistry>) -> Self {
        self.configure(|options| options.aliases = Some(aliases))
    }

    pub fn with_emitter(self, emit: impl Fn(OrchRunEvent) + Send + Sync + 'static) -> Self {
        self.configure(|options| options.emit = Arc::new(emit))
    }

    pub fn node_status_updated(&self) {
        crate::transport::cnp::notify_node_status();
    }

    pub fn with_placement_clock(self, clock: impl Fn() -> i64 + Send + Sync + 'static) -> Self {
        self.configure(|options| options.placement_clock = Arc::new(clock))
    }

    pub async fn triage_preview(
        &self,
        config: &AliasConfig,
        req: OrchTriagePreviewReq,
    ) -> Result<TriagePreview, AppError> {
        let db = &self.services.db;
        let config = PolicyEngine::seat_config(db, config).await?;
        let settings = db.settings_get().await?;
        let pins = db.planned_route_pins(settings.route_pins).await?;
        let triage = effects::score(&config, &req.prompt, req.refs.len());
        let (route, issues) = effects::routes(
            &config,
            triage.level,
            settings.route_mode,
            &pins,
            false,
            PlacementCheck::Enforce(&PlacementContext::default()),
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
        self.start_as(arr_kernel_api::ActorContext::desktop(), config, req)
            .await
    }

    pub async fn start_as(
        &self,
        actor: arr_kernel_api::ActorContext,
        config: Arc<AliasConfig>,
        input: impl Into<DispatchRequest>,
    ) -> Result<OrchStartRes, AppError> {
        self.start_prepared_as(actor, config, input.into(), None, None)
            .await
    }

    pub(crate) async fn start_prepared_as(
        &self,
        actor: arr_kernel_api::ActorContext,
        config: Arc<AliasConfig>,
        input: DispatchRequest,
        new_project: Option<String>,
        race: Option<(WorkflowTemplateSpec, BTreeMap<String, String>)>,
    ) -> Result<OrchStartRes, AppError> {
        self.start_prepared_with_race_as(
            actor,
            config,
            input,
            new_project,
            race.map(RaceLaunch::from),
        )
        .await
    }

    pub(crate) async fn start_prepared_with_race_as(
        &self,
        actor: arr_kernel_api::ActorContext,
        config: Arc<AliasConfig>,
        input: DispatchRequest,
        new_project: Option<String>,
        race: Option<RaceLaunch>,
    ) -> Result<OrchStartRes, AppError> {
        self.services
            .start_prepared_with_race_as(actor, config, input, new_project, race)
            .await
    }
}

impl EngineInner {
    async fn start_prepared_as(
        &self,
        actor: arr_kernel_api::ActorContext,
        config: Arc<AliasConfig>,
        input: DispatchRequest,
        new_project: Option<String>,
        race: Option<(WorkflowTemplateSpec, BTreeMap<String, String>)>,
    ) -> Result<OrchStartRes, AppError> {
        self.start_prepared_with_race_as(
            actor,
            config,
            input,
            new_project,
            race.map(RaceLaunch::from),
        )
        .await
    }

    async fn start_prepared_with_race_as(
        &self,
        actor: arr_kernel_api::ActorContext,
        config: Arc<AliasConfig>,
        input: DispatchRequest,
        new_project: Option<String>,
        race: Option<RaceLaunch>,
    ) -> Result<OrchStartRes, AppError> {
        use crate::ipc::dto::ExecutionMode;
        let DispatchRequest {
            request: mut req,
            dispatch_gate,
            budget_tokens,
        } = input;
        let db = &self.db;
        if req.prompt.trim().is_empty() || req.prompt.contains('\0') {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "A nonempty prompt without NUL is required",
            ));
        }
        let companion = actor.channel().is_companion();
        let requested = req.budget.as_ref().map(|b| b.max_tokens);
        if requested.is_some_and(|n| n > budget::MAX_SAFE)
            || budget_tokens
                .is_some_and(|n| n > budget::MAX_SAFE || requested.is_some_and(|m| m != n))
        {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "Invalid run budget",
            ));
        }
        let budget_tokens = requested.or(budget_tokens);
        // A client request ID identifies the same run before any dispatch preflight.
        let (id, start_event) = if let Some(key) = actor.request_id() {
            if key.trim().is_empty() || key.chars().count() > 128 || key.contains('\0') {
                return Err(AppError::new(
                    ErrorCode::InvalidArgument,
                    "Invalid start request ID",
                ));
            }
            let id = events::start_run_id(&actor, key);
            let intent =
                crate::companion::router::dispatch_context(&actor).map(|(_, intent)| intent);
            let fp = events::digest(&intent.unwrap_or_else(|| {
                let mut request = serde_json::json!(req);
                if new_project.is_some() {
                    // A fresh Companion dispatch reserves a session ID before calling us.
                    request["sessionId"] = serde_json::Value::Null;
                }
                serde_json::json!({
                    "request": request, "project": new_project, "dispatchGate": dispatch_gate,
                    "budget": budget_tokens, "race": race.as_ref().map(|r| &r.template),
                })
            }));
            (
                id,
                events::StartRequest {
                    key: key.into(),
                    fp,
                },
            )
        } else {
            let id = crate::ids::new_id();
            let fp = events::digest(&serde_json::json!({"request": req, "budget": budget_tokens}));
            (id.clone(), events::StartRequest { key: id, fp })
        };
        let keyed_start = if actor.request_id().is_some() {
            let actors = self.lock_actors().await?;
            if let Some(receipt) = db.start_event_receipt(&id, &actor, &start_event).await? {
                return Ok(receipt);
            }
            Some(actors)
        } else {
            None
        };
        let fresh = new_project.is_some();
        let project_id = if let Some(project) = new_project {
            if !companion && race.as_ref().is_none_or(|r| r.origin.is_none()) {
                return Err(mailbox::stale());
            }
            project
        } else {
            if companion {
                let guard = Guard::pending(actor.clone(), "run.dispatch", req.session_id.clone());
                db.guarded(guard, |guard, tx| {
                    let project = AdmissionTarget::Session.project(tx, &guard.action.target_id)?;
                    guard.precheck_scope(tx, project.as_deref())
                })
                .await?;
            }
            db.get_session(&req.session_id)
                .await?
                .ok_or_else(|| AppError::new(ErrorCode::NotFound, "Session was not found"))?
                .summary
                .project_id
        };
        let settings = db.settings_get().await?;
        let sequence = db.turn_sequence(&req.session_id).await?;
        let mut confirm = req.confirm.take();
        let isolation_confirm = req
            .isolation
            .as_mut()
            .and_then(|isolation| isolation.confirm.take());
        let request = serde_json::json!(req);
        let review = req.review.unwrap_or(settings.review);
        let mut initial = budget::initial(&actor, budget_tokens.unwrap_or(0));
        let (workflow, race_trees) = match race {
            Some(race) => {
                workflow::validate_workflow_template(&race.template)?;
                let (graph, pins) = race.prepare(
                    &mut initial,
                    &self.race_scheduler,
                    (fresh && !companion).then(|| project_id.clone()),
                )?;
                (Some(graph), Some(pins))
            }
            None => (custom_template(db, req.workflow_id.as_deref()).await?, None),
        };
        let execution = workflow.as_ref().map_or(req.execution, |template| {
            dag_runtime::execution_mode(template, req.execution)
        });
        let writes = workflow
            .as_ref()
            .map_or(execution == ExecutionMode::Sandbox, |template| {
                dag_runtime::has_writes(template, execution)
            });
        let mut isolation = req.write_isolation.unwrap_or_else(|| {
            workflow
                .as_ref()
                .map_or(settings.write_isolation, |template| {
                    template.isolation.write_isolation
                })
        });
        let isolation_req = req.isolation.unwrap_or_default();
        let direct = isolation_req.mode == arr_kernel_api::isolation::IsolationMode::Direct;
        let allow_hooks = isolation_req.allow_repo_hooks == Some(true);
        let dispatch = if companion {
            let project = project_id.clone();
            if allow_hooks {
                let guard = Guard::new(
                    actor.clone(),
                    Action::TrustRepoHooks,
                    req.session_id.clone(),
                );
                let scope = project.clone();
                db.guarded(guard, move |guard, tx| {
                    guard.authorize(tx, Some(&scope)).map(|_| ())
                })
                .await?;
            }
            let mode = if direct {
                DispatchMode::Direct
            } else if writes {
                DispatchMode::SandboxWrite
            } else {
                DispatchMode::PlanOnly
            };
            let mut guard = Guard::with_budget(
                actor.clone(),
                Action::TaskDispatch(mode),
                req.session_id.clone(),
                budget_tokens,
            );
            // The wire method is orch.start; the admission audit is run.dispatch.
            guard.action.name = "run.dispatch";
            let gate = dispatch_gate.or_else(|| {
                confirm.take_if(|gate| gate.reason == arr_kernel_api::ConfirmReason::TaskDispatch)
            });
            let mut payload = request.clone();
            if let Some(budget) = budget_tokens {
                payload["maxBudgetTokens"] = serde_json::json!(budget);
            }
            if let Some((factors, intent)) = crate::companion::router::dispatch_context(&actor) {
                guard.action.factors = Some(factors);
                payload = intent;
            }
            let approval = DispatchApproval {
                guard,
                project,
                payload,
                confirm: gate,
            };
            Some(approval.preflight(db).await?)
        } else {
            None
        };
        let expected_sequence = confirm.as_ref().map(|_| sequence);
        let base = config;
        let config = PolicyEngine::seat_config(db, &base).await?;
        let project = db
            .get_project(&project_id)
            .await?
            .ok_or_else(|| AppError::new(ErrorCode::NotFound, "Project was not found"))?;
        let project_root = std::path::Path::new(&project.project.root_path);
        let non_git = writes && !crate::sandbox::is_git(project_root)?;
        if (direct || allow_hooks) && (!writes || non_git) {
            return Err(AppError::new(
                ErrorCode::ExecutionModeForbidden,
                "Direct write and repository hooks require a Git write run",
            ));
        }
        if writes && !non_git && !self.runs.has_isolation() {
            return Err(AppError::new(
                ErrorCode::ExecutionModeForbidden,
                "Git write execution requires the isolation module",
            ));
        }
        if direct || non_git {
            isolation = WriteIsolationMode::WriteLock;
        }
        let mut isolation_config = serde_json::json!(isolation_req);
        if writes {
            isolation_config["repoKind"] =
                serde_json::json!(if non_git { "non_git" } else { "git" });
        }
        let verify = if writes {
            crate::verification::freeze(db, &self.runs, &project_id, project_root.to_owned())
                .await?
        } else {
            None
        };
        let verification = if let Some((snapshot, spec)) = verify {
            use crate::storage::repo::verify_profiles::VerifyProfileSource;
            if (direct || non_git)
                && snapshot.source == VerifyProfileSource::RepoFile
                && spec.defaults.mode != arr_kernel_api::verify::VerifyMode::Skip
            {
                return Err(AppError::new(
                    ErrorCode::ExecutionModeForbidden,
                    "Repository verification requires managed Git card worktrees; configure mode = \"skip\" or enable Git worktree isolation",
                ));
            }
            if workflow.is_none() && snapshot.source == VerifyProfileSource::RepoFile {
                return Err(AppError::new(
                    ErrorCode::ExecutionModeForbidden,
                    "A repository verification profile requires a DAG workflow",
                ));
            }
            if workflow.is_none()
                || ((direct || non_git) && snapshot.source == VerifyProfileSource::Detected)
            {
                RunVerification::Off
            } else if snapshot.source == VerifyProfileSource::Detected
                && db.skip_detected_verification(&project_id).await?
            {
                RunVerification::SkipDetected
            } else {
                RunVerification::Frozen(snapshot.id)
            }
        } else if writes
            && !direct
            && !non_git
            && workflow.is_some()
            && db.skip_detected_verification(&project_id).await?
        {
            RunVerification::SkipDetected
        } else {
            RunVerification::Off
        };
        let refs = self
            .runs
            .orchestration_refs(
                &project.project.root_path,
                req.refs,
                writes.then_some(isolation),
            )
            .await?;
        let triage = effects::score(&config, &req.prompt, refs.len());
        let route = if let Some(template) = &workflow {
            effects::SlotResolver {
                db,
                config: &config,
                placement: PlacementCheck::Plan,
            }
            .routes(template, execution)
            .await
        } else {
            req.pins = db.planned_route_pins(req.pins).await?;
            let (route, issues) = effects::routes(
                &config,
                triage.level,
                req.mode,
                &req.pins,
                writes,
                PlacementCheck::Plan,
            );
            issues.into_iter().next().map_or(Ok(route), Err)
        };
        let mut route =
            PlacementContext::audit_result_as(&actor, db, &req.session_id, route).await?;
        if non_git {
            for entry in route
                .iter_mut()
                .filter(|entry| entry.slot == Some(arr_types::WorkflowSlot::Executor))
            {
                entry
                    .adjustments
                    .push(arr_types::RouteAdjustment::RestrictedSeed {
                        slot: arr_types::WorkflowSlot::Executor,
                    });
            }
        }
        let mut pending_seat = None;
        if workflow.is_none() && writes {
            let seat = route
                .iter()
                .find(|entry| entry.slot == Some(arr_types::WorkflowSlot::Executor))
                .and_then(|entry| entry.seat.clone())
                .ok_or_else(|| {
                    AppError::new(ErrorCode::ExecutionModeForbidden, "Missing execution seat")
                })?;
            let gate = confirm
                .take_if(|gate| gate.reason == arr_kernel_api::ConfirmReason::UnsandboxedWrite);
            let request = WriteSeatRequest {
                actor: actor.clone(),
                project_id: project_id.clone(),
                seat,
                confirm: gate,
            };
            if companion {
                pending_seat = Some(request);
            } else {
                approve_write(db, request).await?;
            }
        }
        let options = self.options();
        let placement = PlacementBatch::new(
            serde_json::json!({
                "operation": "orch_start", "projectId": project_id, "sequence": sequence.to_string(),
                "request": request, "aliasesRevision": config.revision,
                "workflow": workflow, "execution": execution, "writeIsolation": isolation,
                "review": review,
            }),
            PolicyEngine::from_config(&config)?,
            route.iter().filter_map(|entry| config.route_target(entry)),
        ).approve_as(&actor, db, Some(&project_id), &req.session_id, confirm, (options.placement_clock)()).await?;
        let isolation_request = (direct || allow_hooks).then(|| {
            let payload = serde_json::json!({
                "projectId": project_id, "projectRoot": project.project.root_path, "sequence": sequence.to_string(),
                "prompt": req.prompt, "isolation": isolation_config, "workflowId": req.workflow_id,
                "aliasesRevision": config.revision,
            });
            IsolationRequest {
                actor: actor.clone(),
                session_id: req.session_id.clone(),
                payload,
                confirm: isolation_confirm,
            }
        });
        let mut admission = None;
        if let Some(dispatch) = dispatch {
            if fresh {
                admission = Some((dispatch, pending_seat, isolation_request));
            } else {
                dispatch
                    .admit(db, pending_seat, isolation_request, id.clone())
                    .await?;
            }
        } else if let Some(request) = isolation_request {
            let audit_run_id = id.clone();
            run_guarded(db, request, move |guard, tx, checked| {
                commit_isolation(guard, tx, checked, &audit_run_id)
            })
            .await?;
        }
        let write_lease = if writes && isolation == WriteIsolationMode::WriteLock {
            Some(options.write_locks.acquire(&project_id, &id)?)
        } else {
            None
        };
        let mut actors = match keyed_start {
            Some(actors) => actors,
            None => self.lock_actors().await?,
        };
        if self.is_shutting_down() {
            return Err(mailbox::actor_stopped());
        }
        actors.retain(|_, handle| !handle.task.is_finished());
        let session_id = req.session_id.clone();
        let engine = if workflow.is_some() {
            Engine::Graph
        } else {
            Engine::Standard
        };
        let start_event = start_event.with_plan(plan_driver::host::start_plan(
            engine,
            execution,
            review.clone(),
        ));
        let record = db
            .create_run_with_isolation(
                id.clone(),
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
                isolation_config,
                req.workflow_id,
                workflow,
                expected_sequence.or((direct || allow_hooks).then_some(sequence)),
                verification,
                Some(initial),
                race_trees,
                admission,
                start_event,
            )
            .await
            .map_err(|err| {
                if err.code == ErrorCode::OrchInvalidTransition {
                    AppError::new(ErrorCode::InvalidArgument, err.message)
                } else {
                    err
                }
            });
        let (record, created) = match record {
            Ok((record, false)) => {
                return Ok(OrchStartRes {
                    run_id: record.view.id,
                    turn_id: record.view.turn_id,
                })
            }
            result => PlacementContext::audit_result_as(&actor, db, &session_id, result).await?,
        };
        debug_assert!(created);
        let placement = placement.bind_run(
            record.view.project_id.clone(),
            Some(record.view.id.clone()),
            None,
            record.view.turn_id.clone(),
            sequence.saturating_add(1),
        );
        let res = OrchStartRes {
            run_id: record.view.id.clone(),
            turn_id: record.view.turn_id.clone(),
        };
        let (ready, wait) = oneshot::channel();
        let services = self.actor_services(&options);
        let handle = match engine {
            Engine::Graph => {
                DagScheduler::new(services, options.emit, record.view, Some(base), write_lease)
                    .await?
                    .with_placement(placement)
                    .spawn(self.shutdown.subscribe(), Some(ready))
            }
            Engine::Standard => UnifiedHost::new(
                services,
                options.emit,
                record,
                Some(config),
                triage,
                write_lease,
            )
            .await?
            .with_placement(placement)
            .spawn(self.shutdown.subscribe(), Some(ready)),
        };
        actors.insert(res.run_id.clone(), handle);
        drop(actors);
        wait.await.map_err(|_| mailbox::actor_stopped())??;
        Ok(res)
    }
}

impl OrchestratorEngine {
    pub async fn get(&self, req: OrchGetReq) -> Result<OrchestrationRunView, AppError> {
        self.services.db.get_run_view(&req.run_id).await
    }

    pub async fn run_events_page(
        &self,
        req: RunEventsPageReq,
    ) -> Result<RunEventsPageRes, AppError> {
        if req.limit == 0 || req.after_seq < 0 {
            return Err(mailbox::invalid("Invalid run events cursor or limit"));
        }
        let limit = req.limit.min(RUN_EVENTS_PAGE_MAX) as usize;
        let mut rows = self
            .services
            .db
            .events_since(&req.run_id, req.after_seq, limit + 1)
            .await?;
        let has_more = rows.len() > limit;
        rows.truncate(limit);
        Ok(RunEventsPageRes {
            next_seq: rows.last().map_or(req.after_seq, |event| event.seq),
            items: rows.into_iter().map(events::timeline).collect(),
            has_more,
        })
    }

    pub async fn wait_and_resume(
        &self,
        config: Option<Arc<AliasConfig>>,
        req: OrchWaitAndResumeReq,
    ) -> Result<OrchestrationRunView, AppError> {
        if req.request_id.is_empty()
            || req.request_id.len() > 128
            || req.request_id.chars().any(char::is_control)
        {
            return Err(mailbox::invalid("Invalid wait-and-resume request ID"));
        }
        let view = self.services.db.get_run_view(&req.run_id).await?;
        let key = format!("resume-trigger:{}", req.request_id);
        if events::capacity::trigger_seen(&self.services.db, &req.run_id, &key).await? {
            return Ok(view);
        }
        if !is_custom(view.workflow_id.as_deref()) || mailbox::terminal(view.state) {
            return Err(mailbox::stale());
        }
        let mut parked = false;
        for step in &view.steps {
            if let Some(span) = &step.span_id {
                if events::capacity::wait_policy(&self.services.db, &req.run_id, &step.id, span)
                    .await?
                    .is_some()
                {
                    parked = true;
                    break;
                }
            }
        }
        if !parked {
            return Err(mailbox::stale());
        }
        self.actor(&req.run_id, config, true).await?;
        let tx = self
            .services
            .wait_commands
            .lock()
            .map_err(|_| mailbox::actor_stopped())?
            .get(&req.run_id)
            .cloned()
            .ok_or_else(mailbox::stale)?;
        let (reply, wait) = oneshot::channel();
        tx.send(dag_runtime::WaitCommand { key, reply })
            .await
            .map_err(|_| mailbox::stale())?;
        wait.await.map_err(|_| mailbox::stale())?
    }

    pub async fn decide_as(
        &self,
        actor: arr_kernel_api::ActorContext,
        config: Option<Arc<AliasConfig>>,
        req: OrchDecideReq,
    ) -> Result<OrchestrationRunView, AppError> {
        use crate::storage::repo::decisions::DecisionSubmission;
        let attempt = DecisionSubmission::new(actor, req);
        let db = &self.services.db;
        if let Some(receipt) = db.inspect_decision(attempt.clone()).await? {
            return Ok(receipt);
        }
        let decision_id = attempt.req.decision_id.clone();
        let view = if m4_decision::target(db, &attempt.req).await? {
            let view = m4_decision::record_as(db, attempt.actor, attempt.req).await?;
            self.services.runs.wake_contract_reconciler();
            view
        } else {
            let dispatch = async {
                let view = db.get_run_view(&attempt.req.run_id).await?;
                let config = match config {
                    Some(config) if !is_custom(view.workflow_id.as_deref()) => Some(
                        crate::policy::PolicyEngine::seat_config(&self.services.db, &config)
                            .await?,
                    ),
                    config => config,
                };
                let tx = self
                    .actor(&attempt.req.run_id, config.clone(), true)
                    .await?;
                let (reply, wait) = oneshot::channel();
                tx.send(Command::Decide(Box::new(attempt.clone()), config, reply))
                    .await
                    .map_err(|_| mailbox::stale())?;
                Ok(wait)
            }
            .await;
            let wait = match dispatch {
                Ok(wait) => wait,
                Err(error) => return db.decision_error(attempt, error).await,
            };
            match wait.await {
                Ok(outcome) => outcome?,
                Err(_) => return db.decision_error(attempt, mailbox::stale()).await,
            }
        };
        // Both paths have committed. Hooks and capture must never delay the reply.
        tokio::spawn(memory::capture::after_decision(self.handle(), decision_id));
        Ok(view)
    }

    pub async fn cancel(&self, req: OrchCancelReq) -> Result<(), AppError> {
        self.cancel_as(arr_kernel_api::ActorContext::desktop(), req)
            .await
    }

    pub async fn cancel_as(
        &self,
        actor: arr_kernel_api::ActorContext,
        req: OrchCancelReq,
    ) -> Result<(), AppError> {
        self.cancel_expected_as(actor, None, req).await
    }

    pub(crate) async fn cancel_expected_as(
        &self,
        actor: arr_kernel_api::ActorContext,
        expected: Option<String>,
        req: OrchCancelReq,
    ) -> Result<(), AppError> {
        if actor.channel().is_companion() {
            let guard = Guard::new(actor.clone(), Action::RunStop, req.run_id.clone());
            let state = expected.clone();
            self.services
                .db
                .guarded(guard, move |guard, tx| {
                    let project = AdmissionTarget::Run.project(tx, &guard.action.target_id)?;
                    guard.precheck_scope(tx, project.as_deref())?;
                    guard.authorize(tx, project.as_deref())?;
                    // A finished run no longer has an actor to return RUN_STATE_STALE.
                    check_stop_state(tx, &guard.action.target_id, state.as_deref(), true)
                })
                .await?;
        }
        let tx = self.actor(&req.run_id, None, false).await?;
        let (reply, wait) = oneshot::channel();
        tx.send(Command::Cancel(
            Box::new(actor),
            expected,
            req.reason,
            reply,
        ))
        .await
        .map_err(|_| mailbox::actor_stopped())?;
        wait.await.map_err(|_| mailbox::actor_stopped())?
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
            .services
            .lock_actors()
            .await?
            .get(&req.run_id)
            .filter(|handle| !handle.task.is_finished())
            .map(|handle| handle.tx.clone())
            .ok_or_else(mailbox::no_subordinates)?;
        let (reply, wait) = oneshot::channel();
        tx.send(Command::InterruptSubordinates(reply))
            .await
            .map_err(|_| mailbox::no_subordinates())?;
        wait.await.map_err(|_| mailbox::no_subordinates())?
    }

    async fn actor(
        &self,
        id: &str,
        config: Option<Arc<AliasConfig>>,
        deciding: bool,
    ) -> Result<mpsc::Sender<Command>, AppError> {
        let mut actors = self.services.lock_actors().await?;
        actors.retain(|_, handle| !handle.task.is_finished());
        if let Some(handle) = actors.get(id) {
            return Ok(handle.tx.clone());
        }
        let view = self.services.db.get_run_view(id).await?;
        if mailbox::terminal(view.state) {
            return Err(if deciding {
                mailbox::stale()
            } else {
                mailbox::actor_stopped()
            });
        }
        let engine = legacy_import::take_over(&self.services.db, &view).await?;
        let options = self.services.options();
        let services = self.services.actor_services(&options);
        let handle = match engine {
            Engine::Graph => DagScheduler::new(services, options.emit, view, config, None)
                .await?
                .spawn(self.services.shutdown.subscribe(), None),
            Engine::Standard => UnifiedHost::take_over(services, options.emit, view, config)
                .await?
                .spawn(self.services.shutdown.subscribe(), None),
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
        self.services.shutdown.send_replace(true);
        let mut actors = self.services.actors.lock().await;
        // Await by reference: a cancelled stop leaves every unjoined actor
        // registered for the next caller. No new actors enter after shutdown.
        while let Some(mut actor) = actors.first_entry() {
            if let Err(err) = (&mut actor.get_mut().task).await {
                tracing::error!(%err, "Orchestration actor could not shut down");
            }
            actor.remove();
        }
        drop(actors);
        if self.services.kernel_events.get().is_some() {
            self.services.shutdown.closed().await;
        }
    }
}

impl Drop for OrchestratorEngine {
    fn drop(&mut self) {
        self.services.shutdown.send_replace(true);
    }
}

fn check_stop_state(
    tx: &rusqlite::Transaction<'_>,
    id: &str,
    expected: Option<&str>,
    run: bool,
) -> Result<(), AppError> {
    let Some(expected) = expected else {
        return Ok(());
    };
    let sql = if run {
        "SELECT state,updated_at FROM orchestration_runs WHERE id=?1"
    } else {
        "SELECT state,COALESCE(ended_at,started_at,queued_at) FROM execution_spans WHERE id=?1"
    };
    let (state, updated): (String, i64) =
        tx.query_row(sql, [id], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(crate::storage::repo::approval_audit::db_error)?;
    if state != expected {
        let mut error = AppError::new(ErrorCode::RunStateStale, "Run state changed");
        error.detail = Some(serde_json::json!({"state":state,"updatedAt":updated}));
        return Err(error);
    }
    Ok(())
}

// The same IMMEDIATE transaction compares the target and commits stop admission.
// For an orchestration the actor serializes this with all other commands.
pub(crate) async fn admit_stop(
    db: &Storage,
    actor: arr_kernel_api::ActorContext,
    id: &str,
    expected: Option<String>,
    run: bool,
) -> Result<(), AppError> {
    if !actor.channel().is_companion() {
        return Ok(());
    }
    db.guarded(
        Guard::new(actor, Action::RunStop, id.to_owned()),
        move |guard, tx| {
            let target = if run {
                AdmissionTarget::Run
            } else {
                AdmissionTarget::Span
            };
            let id = &guard.action.target_id;
            let project = target.project(tx, id)?;
            guard.precheck_scope(tx, project.as_deref())?;
            guard.authorize(tx, project.as_deref())?;
            check_stop_state(tx, id, expected.as_deref(), run)?;
            guard.admit(tx, project.as_deref(), &serde_json::Value::Null, None)
        },
    )
    .await
}

fn remote_lane(route: &[RouteEntryView], role: Role) -> bool {
    use crate::storage::lane::slot;
    route.iter().any(|r| {
        r.slot.unwrap_or_else(|| slot(r.role)) == slot(role) && r.runner != RunnerKind::Local
    })
}

pub(crate) fn builtin_remote_resume(
    tx: &rusqlite::Transaction<'_>,
    view: &OrchestrationRunView,
) -> Result<bool, AppError> {
    use crate::storage::lane;
    if is_custom(view.workflow_id.as_deref()) {
        return Ok(false);
    }
    // The projection stores the functional slot, not the two independent author lanes.
    // Proposals are queued in author order; R1 reviews the opposite author's proposal.
    let mut proposals = view.steps.iter().filter(|s| s.kind == StepKind::Proposal);
    let authors = (proposals.next(), proposals.next());
    for step in &view.steps {
        if !matches!(step.state, StepState::Pending | StepState::Running) {
            continue;
        }
        if let Some(span) = &step.span_id {
            let remote = tx
                .query_row(
                    "SELECT runner <> 'local' FROM execution_spans WHERE id=?1 AND turn_id=?2",
                    rusqlite::params![span, view.turn_id],
                    |row| row.get::<_, bool>(0),
                )
                .map_err(crate::storage::repo::approval_audit::db_error)?;
            if remote {
                return Ok(true);
            }
            continue;
        }
        let role = match (step.kind, authors) {
            (StepKind::Proposal, (_, Some(second))) => {
                lane::planner(usize::from(step.id == second.id))
            }
            (StepKind::R1Review, (Some(first), Some(_))) => lane::planner(usize::from(
                step.subject_step_id.as_ref() == Some(&first.id),
            )),
            _ => step.role,
        };
        if remote_lane(&view.route, role) {
            return Ok(true);
        }
    }
    Ok(false)
}
