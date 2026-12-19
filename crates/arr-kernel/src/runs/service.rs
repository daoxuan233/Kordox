use arr_kernel_api::{
    exec::{StreamParser, TreeReceipt},
    sandbox::{FsStrength, NetNeed, SandboxCaps},
};
use arr_types::drivers::{valid_session_ref, validate_resume_args, DriverStateSpec};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeSet, HashSet},
    env,
    future::Future,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{
    sync::{oneshot, watch},
    time::{sleep_until, Instant},
};
use tracing::Instrument;

use super::{
    prompt, pump,
    scheduling::{cancelled, inactive, worker_stopped, Registration, Slot, Slots, StepControl},
    temp::{self, Workspace},
    RunEvent, RunService,
};
use crate::{
    aliases::model::{AliasConfig, ErrorHint},
    approval::guard::{Action, AdmissionTarget, Guard},
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ipc::dto::{
        NetworkEnforcement, NetworkLevel, Project, RunStartReq, RunStartRes, RunTarget,
        SeatNetworkView, SeatRef, SpanState, SpanView, StepKind, StepState, TranscriptStream,
    },
    paths::{canonical_or_missing, within},
    policy::{PlacementBatch, PlacementCheck, PlacementContext, PlacementTarget, PolicyEngine},
    runner::{
        self,
        contract::{
            AbortReason, AgentEventStream, AgentInvokeRequest, ArgTemplate, ExecutionHandle,
            LaunchPlan, RawLine, ResolvedInvocation, RunProfile, RunnerKind, RunnerSet,
            RuntimeArgs,
        },
    },
    sandbox::{CardAttempt, HarvestCtx, HarvestReport, SandboxSeed},
    storage::{
        repo::{
            spans::{InterruptedSession, NewSpan, RemoteSandboxTicket, SessionBinding, SpanRecord},
            transcripts::TranscriptEntry,
        },
        Storage,
    },
};

pub struct StepSpawn {
    pub output_schema: Option<runner::OutputSchemaRef>,
    pub turn_id: String,
    pub parent_span_id: Option<String>,
    pub target: RunTarget,
    pub prompt: String,
    pub refs: Vec<String>,
    pub profile: RunProfile,
    pub seed: Option<SandboxSeed>,
}

pub struct StepStarted {
    pub(crate) control: StepControl,
    pub span_id: String,
    pub done: oneshot::Receiver<StepOutcome>,
    pub(crate) runner: RunnerKind,
    pub(crate) work_dir: PathBuf,
}

pub struct StepOutcome {
    pub(crate) admission: crate::orchestrator::budget::LaunchAdmission,
    pub span: SpanView,
    pub final_text: Option<String>,
    pub harvest: Option<HarvestReport>,
    pub(crate) external_approval_only: bool,
}

pub(crate) struct QueuedStep {
    pub started: StepStarted,
    launch: oneshot::Sender<()>,
}

impl QueuedStep {
    pub fn launch(self) -> StepStarted {
        let _ = self.launch.send(());
        self.started
    }
}

impl SeatNetworkView {
    fn net_need(&self, executable: &str) -> NetNeed {
        match self.level {
            NetworkLevel::Off => NetNeed::Offline,
            NetworkLevel::Open => NetNeed::open_proxy(),
            NetworkLevel::Api | NetworkLevel::Allowlist => {
                let mut allow_hosts = arr_types::catalog::pinned_network(executable)
                    .map(|pin| pin.api_hosts.clone())
                    .unwrap_or_default();
                if self.level == NetworkLevel::Allowlist {
                    allow_hosts.extend_from_slice(&self.hosts);
                    allow_hosts.sort_unstable();
                    allow_hosts.dedup();
                }
                NetNeed::Proxy { allow_hosts }
            }
        }
    }
}

impl RunService {
    fn remote_wrap_caps(
        &self,
        runners: &RunnerSet,
        kind: &str,
        device: &str,
        net: &NetNeed,
    ) -> Option<SandboxCaps> {
        let caps = match kind {
            "ssh" => runners.get(kind).ok()?.cached_sandbox_caps(device),
            "lan" => self.sandbox_caps(device),
            _ => None,
        }?;
        RemoteSandboxTicket::supports(caps, FsStrength::Standard, net.required(), false)
            .then_some(caps)
    }

    /// A native filesystem sandbox is not proof of a network flag. Only report
    /// a proxy for a route which actually requests an OS-enforced wrapper.
    pub fn seat_network_enforcement(
        &self,
        runners: &RunnerSet,
        config: &AliasConfig,
        seat: &SeatRef,
        view: &SeatNetworkView,
    ) -> NetworkEnforcement {
        let id = &seat.executable_id;
        let device = &seat.device_id;
        if !config
            .aliases
            .get(&seat.alias_id)
            .is_some_and(|a| a.enabled && a.executable == *id)
            || runner::readonly_carrier(config, id, device) != Some(runner::Carrier::Wrap)
        {
            return NetworkEnforcement::None;
        }
        let enforced = if device == "local" {
            runners.contains("local")
                && config
                    .executables
                    .get(id)
                    .is_some_and(|e| e.enabled && e.local_enabled)
                && !declaration(config, id).1.is_some_and(|state| {
                    matches!(state.login, arr_types::drivers::DriverLogin::OsKeychain)
                })
                && runner::cli_capable(self.sandbox_caps(device))
        } else {
            config.cnp_write_nodes.contains(device)
                && config.nodes.get(device).is_some_and(|node| {
                    node.enabled
                        && node.agents.contains(id)
                        && runners.contains(&node.runner)
                        && config.runners.get(&node.runner).is_some_and(|r| r.enabled)
                        && self
                            .remote_wrap_caps(runners, &node.runner, device, &view.net_need(id))
                            .is_some()
                })
        };
        if enforced {
            NetworkEnforcement::Proxy
        } else {
            NetworkEnforcement::None
        }
    }

    pub fn with_kernel_events(
        mut self,
        sink: crate::orchestrator::events::KernelEventSink,
    ) -> Self {
        Arc::make_mut(&mut self.hooks).contracts.events = Some(sink);
        self
    }

    pub async fn start(
        &self,
        db: &Storage,
        config: Arc<AliasConfig>,
        runners: &RunnerSet,
        req: RunStartReq,
    ) -> Result<RunStartRes, AppError> {
        self.start_as(
            arr_kernel_api::ActorContext::desktop(),
            db,
            config,
            runners,
            req,
        )
        .await
    }

    pub async fn start_as(
        &self,
        actor: arr_kernel_api::ActorContext,
        db: &Storage,
        config: Arc<AliasConfig>,
        runners: &RunnerSet,
        req: RunStartReq,
    ) -> Result<RunStartRes, AppError> {
        self.start_prepared_as(actor, db, config, runners, None, req)
            .await
    }

    pub(crate) async fn start_prepared_as(
        &self,
        actor: arr_kernel_api::ActorContext,
        db: &Storage,
        config: Arc<AliasConfig>,
        runners: &RunnerSet,
        new_project: Option<String>,
        mut req: RunStartReq,
    ) -> Result<RunStartRes, AppError> {
        if actor.channel().is_companion() {
            let project = new_project.clone();
            db.guarded(
                Guard::new(actor.clone(), Action::ReadOnlyChat, req.session_id.clone()),
                move |guard, tx| {
                    let project = match project {
                        Some(project) => Some(project),
                        None => AdmissionTarget::Session.project(tx, &guard.action.target_id)?,
                    };
                    guard.precheck_scope(tx, project.as_deref())?;
                    guard.authorize(tx, project.as_deref()).map(|_| ())
                },
            )
            .await?;
        }
        let project = match &new_project {
            None => active_project(db, &req.session_id).await?,
            Some(id) => {
                db.get_project(id)
                    .await?
                    .filter(|p| p.archived_at.is_none())
                    .ok_or_else(|| AppError::new(ErrorCode::NotFound, "Active project not found"))?
                    .project
            }
        };
        let config = crate::policy::PolicyEngine::runtime_config(db, &config).await?;
        let sequence = db.turn_sequence(&req.session_id).await?;
        let confirm = req.confirm.take();
        let expected_sequence = confirm.as_ref().map(|_| sequence);
        let resolved = resolve(
            &config,
            req.target.clone(),
            RunProfile::ReadOnlyChat,
            PlacementCheck::Plan,
        );
        let r = PlacementContext::audit_result_as(&actor, db, &req.session_id, resolved).await?;
        let placement = PlacementBatch::new(
            json!({
                "operation": "run_start", "projectId": project.id, "sequence": sequence.to_string(), "request": req,
                "aliasesRevision": config.revision,
            }),
            PolicyEngine::from_config(&config)?,
            [PlacementTarget::invocation(&r)],
        ).approve_as(&actor, db, Some(&project.id), &req.session_id, confirm, now_utc_ms()).await?;
        if actor.channel().is_companion() && new_project.is_none() {
            Guard::new(actor.clone(), Action::ReadOnlyChat, req.session_id.clone())
                .admit_scoped(db, AdmissionTarget::Session)
                .await?;
        }
        let (_, root) = self
            .checked_roots(&project.root_path, RunProfile::ReadOnlyChat)
            .await?;
        let refs = temp::filesystem(move || temp::read_refs(&root, &req.refs)).await?;
        let names: Vec<_> = refs.iter().map(|r| r.rel_path.clone()).collect();
        let (turns, done) = if config.limits.history_max_turns != 0 {
            let done: HashSet<_> = db
                .list_spans(&req.session_id)
                .await?
                .into_iter()
                .filter(|s| s.view.state == SpanState::Done)
                .map(|s| s.view.id)
                .collect();
            (db.list_turns(&req.session_id).await?, done)
        } else {
            (Vec::new(), HashSet::new())
        };
        let prompt = prompt::assemble(
            &req.prompt,
            &names,
            r.prompt_suffix.as_deref(),
            &config.limits,
            &r.prompt_delivery,
            turns
                .iter()
                .filter(|t| t.reply_span_id.as_ref().is_some_and(|id| done.contains(id))),
        )?;
        let (mut input, slots) = self.prepare(
            runners,
            config,
            &project,
            r,
            prompt,
            refs,
            RunProfile::ReadOnlyChat,
            placement,
        )?;
        let turn = if let Some(project) = new_project {
            db.start_chat_session(
                actor.clone(),
                req.session_id.clone(),
                project,
                req.prompt,
                names,
            )
            .await
        } else {
            db.append_turn_at_sequence(&req.session_id, req.prompt, names, expected_sequence)
                .await
        };
        let turn = PlacementContext::audit_result_as(&actor, db, &req.session_id, turn).await?;
        input.placement =
            input
                .placement
                .bind_run(project.id, None, None, turn.id.clone(), turn.seq);
        let span = db
            .create_span(input.new_span(turn.id.clone(), None))
            .await?
            .view;
        let id = span.id.clone();
        let (ack, ready) = oneshot::channel();
        let job = Job {
            service: self.clone(),
            db: db.clone(),
            runners: runners.clone(),
            run: self.scheduler.register(id.clone()),
            ack: Some(ack),
            tree_result: Ok(()),
            done: None,
        };
        tokio::spawn(job.run(span, slots, input, None));
        ready.await.map_err(|_| worker_stopped())??;
        Ok(RunStartRes {
            turn_id: turn.id,
            span_id: id,
        })
    }

    pub async fn start_step(
        &self,
        db: &Storage,
        config: Arc<AliasConfig>,
        runners: &RunnerSet,
        step: StepSpawn,
    ) -> Result<StepStarted, AppError> {
        let config = crate::policy::PolicyEngine::seat_config(db, &config).await?;
        let placement = PlacementContext::default();
        Ok(self
            .queue_step(db, config, runners, step, placement, None)
            .await?
            .launch())
    }

    // The actor uses the same start_step path, but lets the worker spawn
    // only after the queued span has been bound in a committed transition.
    pub(crate) async fn queue_step(
        &self,
        db: &Storage,
        config: Arc<AliasConfig>,
        runners: &RunnerSet,
        step: StepSpawn,
        placement: PlacementContext,
        context: Option<runner::ContextDispatch>,
    ) -> Result<QueuedStep, AppError> {
        self.try_queue_step(db, config, runners, step, placement, (context, None))
            .await?
            .ok_or_else(worker_stopped)
    }

    pub(crate) async fn try_queue_step(
        &self,
        db: &Storage,
        config: Arc<AliasConfig>,
        runners: &RunnerSet,
        step: StepSpawn,
        placement: PlacementContext,
        (context, automatic_step): (Option<runner::ContextDispatch>, Option<&str>),
    ) -> Result<Option<QueuedStep>, AppError> {
        if context.is_some() && step.profile != RunProfile::ReadOnlyChat {
            return Err(crate::sandbox::violation(
                "Managed context requires a read-only review",
            ));
        }
        if step.profile == RunProfile::SandboxWrite && step.seed.is_none() {
            return Err(sandbox_forbidden());
        }
        let r = PlacementContext::audit_result(
            db,
            &step.turn_id,
            resolve(
                &config,
                step.target,
                step.profile,
                PlacementCheck::Enforce(&placement),
            ),
        )
        .await?;
        crate::storage::repo::exe_caps::authorize_seat(db, &config, &r, step.profile).await?;
        let turn = db
            .get_turn(&step.turn_id)
            .await?
            .ok_or_else(|| AppError::new(ErrorCode::NotFound, "Turn not found"))?;
        PlacementContext::audit_result(db, &turn.id, placement.check_span_turn(&turn.id)).await?;
        let project = active_project(db, &turn.session_id).await?;
        let (base, root) = self.checked_roots(&project.root_path, step.profile).await?;
        if let Some(parent) = &step.parent_span_id {
            if db
                .get_span(parent)
                .await?
                .is_none_or(|record| record.view.turn_id != turn.id)
            {
                return Err(AppError::new(
                    ErrorCode::InvalidArgument,
                    "Step parent must belong to the same turn",
                ));
            }
        }
        let (refs, names, sandbox) = if step.profile == RunProfile::SandboxWrite {
            let mut seed = step.seed.ok_or_else(sandbox_forbidden)?;
            let run = db.get_run_view(&seed.run_id).await?;
            placement.check_card(&seed.card_key)?;
            placement.check_scope(&run.project_id, Some(&run.id), &turn)?;
            let card = run.task_cards.iter().find(|card| {
                card.card_key == seed.card_key && card.write_scope == seed.write_scope
            });
            let sandbox = card
                .and_then(|card| {
                    run.steps
                        .iter()
                        .find(|view| {
                            view.kind == StepKind::Execution
                                && (view.state == StepState::Pending
                                    || (view.state == StepState::Running
                                        && automatic_step == Some(view.id.as_str())))
                                && view.attempt == seed.attempt
                                && view.task_card_id.as_ref() == Some(&card.id)
                        })
                        .map(|view| (card.id.clone(), view.id.clone()))
                })
                .filter(|_| run.turn_id == turn.id && seed.project_root == root)
                .ok_or_else(|| {
                    crate::sandbox::violation("Sandbox seed does not match its execution step")
                })?;
            let legacy = run
                .isolation
                .as_ref()
                .is_some_and(|config| config["legacySeed"] == true);
            let git = Self::git_write_project(db, &run, &root).await?;
            let isolated = git && !legacy;
            if isolated && !self.has_isolation() {
                return Err(AppError::new(
                    ErrorCode::ExecutionModeForbidden,
                    "Git write execution requires a card isolation provider",
                ));
            }
            if !git
                && run
                    .isolation
                    .as_ref()
                    .is_some_and(|config| config["mode"] == "direct")
            {
                return Err(AppError::new(
                    ErrorCode::ExecutionModeForbidden,
                    "Direct write requires a Git shadow snapshot",
                ));
            }
            if legacy && run.write_isolation == crate::ipc::dto::WriteIsolationMode::GitWorktree {
                seed.project_root = crate::sandbox::worktree::WorktreeManager::new(&self.data_dir)
                    .with_exec(runners.exec().clone())
                    .with_baselines(self.sandbox.shared_baselines())
                    .seed_root(db, &project.id, &root, &run.id)
                    .await?;
            }
            (
                Vec::new(),
                seed.write_scope.clone(),
                Some(SandboxInput {
                    seed,
                    identity: sandbox,
                    isolated,
                    restricted: !git,
                }),
            )
        } else {
            let refs = temp::filesystem(move || temp::read_refs(&root, &step.refs)).await?;
            let names = refs.iter().map(|r| r.rel_path.clone()).collect();
            (refs, names, None)
        };
        let prompt = prompt::assemble(
            &step.prompt,
            &names,
            r.prompt_suffix.as_deref(),
            &config.limits,
            &r.prompt_delivery,
            std::iter::empty(),
        )?;
        let (mut input, slots) = self.prepare(
            runners,
            config,
            &project,
            r,
            prompt,
            refs,
            step.profile,
            placement,
        )?;
        input.sandbox = sandbox;
        input.output_schema = step.output_schema;
        input.context = context;
        input.resume = input
            .find_resume(self, db, runners, &turn.id, automatic_step)
            .await;
        if automatic_step.is_some() && input.resume.is_none() {
            return Ok(None);
        }
        if let Some(context) = input
            .context
            .as_ref()
            .filter(|_| input.resolved.runner == RunnerKind::Local)
        {
            db.remember_context_bundle(&context.manifest, Some(&context.run_id))
                .await?;
        }
        let new = input.new_span(turn.id, step.parent_span_id);
        let span = match &input.resume {
            Some(resume) => db.create_resumed_span(new, &resume.source).await?,
            None => db.create_span(new).await?,
        }
        .view;
        let started_id = span.id.clone();
        let retry = input
            .sandbox
            .as_ref()
            .filter(|s| s.seed.base_head.is_some());
        if let Some(retry) = retry {
            super::contract_bus::bind_requeue(db, &retry.identity.1, &span.id).await?;
        }
        let (done, outcome) = oneshot::channel();
        let (launch, permit) = oneshot::channel();
        let run = self.scheduler.register(started_id.clone());
        let started = StepStarted {
            control: run.control(),
            work_dir: base.join(&started_id).join("work"),
            runner: span.runner.clone(),
            span_id: started_id.clone(),
            done: outcome,
        };
        let job = Job {
            service: self.clone(),
            db: db.clone(),
            runners: runners.clone(),
            run,
            tree_result: Ok(()),
            ack: None,
            done: Some(done),
        };
        tokio::spawn(job.run(span, slots, input, Some(permit)));
        Ok(Some(QueuedStep { started, launch }))
    }

    pub(crate) async fn orchestration_refs(
        &self,
        root_path: &str,
        refs: Vec<String>,
        write_isolation: Option<crate::ipc::dto::WriteIsolationMode>,
    ) -> Result<Vec<String>, AppError> {
        let (_, root) = self
            .checked_roots(root_path, RunProfile::ReadOnlyChat)
            .await?;
        temp::filesystem(move || {
            if let Some(isolation) = write_isolation {
                crate::preflight::check_write_git(&root, isolation)?;
            }
            Ok(temp::read_refs(&root, &refs)?
                .into_iter()
                .map(|r| r.rel_path)
                .collect())
        })
        .await
    }

    fn workspace_base(&self, profile: RunProfile) -> &Path {
        match profile {
            RunProfile::ReadOnlyChat => &self.base,
            RunProfile::SandboxWrite => &self.sandbox_base,
        }
    }

    async fn checked_roots(
        &self,
        root: &str,
        profile: RunProfile,
    ) -> Result<(PathBuf, PathBuf), AppError> {
        let root = PathBuf::from(root);
        let bases = [
            self.base.clone(),
            self.sandbox_base.clone(),
            self.data_dir.clone(),
        ];
        let workspace = self.workspace_base(profile).to_owned();
        temp::filesystem(move || {
            let invalid = || {
                AppError::new(
                    ErrorCode::ProjectPathInvalid,
                    "Project must be outside the run workspace",
                )
            };
            let normalize = |path: &Path| canonical_or_missing(path).map_err(|_| invalid());
            if dunce::canonicalize(&root).ok().as_ref() != Some(&root) || !root.is_dir() {
                return Err(invalid());
            }
            for base in &bases {
                let base = normalize(base)?;
                if within(&base, &root) || within(&root, &base) {
                    return Err(invalid());
                }
            }
            if profile == RunProfile::SandboxWrite {
                // Codex may grant write access to OS temp even with an external cwd.
                let os_temp = dunce::canonicalize(env::temp_dir()).map_err(|_| invalid())?;
                if within(&root, &os_temp) || within(&os_temp, &root) {
                    return Err(AppError::new(
                        ErrorCode::ProjectPathInvalid,
                        "Sandbox execution requires a project outside the temporary directory",
                    ));
                }
            }
            Ok((normalize(&workspace)?, root))
        })
        .await
    }

    #[allow(clippy::too_many_arguments)]
    fn prepare(
        &self,
        runners: &RunnerSet,
        config: Arc<AliasConfig>,
        project: &Project,
        mut resolved: ResolvedInvocation,
        prompt: prompt::Prompt,
        refs: Vec<temp::Reference>,
        profile: RunProfile,
        placement: PlacementContext,
    ) -> Result<(Pending, Arc<Slots>), AppError> {
        if resolved.runner == RunnerKind::Local
            && runners
                .exec()
                .launch_plan(&resolved.program, resolved.program_kind)
                == LaunchPlan::BatchFallback
        {
            arr_kernel_api::exec::validate_launch_path(&resolved.program, resolved.program_kind)?;
        }
        // Custom drivers never take the native path, even with stale Native seat evidence.
        if let Some(driver) = config
            .custom_driver_specs
            .get(&resolved.executable)
            .filter(|d| d.state.is_some())
        {
            use arr_types::environment::contains_case;
            let declared = &driver.credential_passthrough.allow_env_names;
            let allowed = config.policies.passthrough_for(&resolved.executable);
            let strip = config.policies.env_strip.effective();
            resolved.env.remove.extend(
                env::vars_os()
                    .filter_map(|(k, _)| k.into_string().ok())
                    .filter(|name| {
                        let requested = contains_case(declared, name);
                        let granted = contains_case(allowed, name);
                        (requested
                            || granted
                            || strip.matches(name)
                            || arr_types::redact::sensitive_env_name(name))
                            && !(requested && granted)
                    }),
            );
        }
        let mut env_keys = isolate_environment(
            &mut resolved,
            &project.root_path,
            &prompt.text,
            project.remote_project_id.as_deref(),
        )?;
        let strip = config.policies.env_strip.effective();
        env_keys.retain(|key| audit_env_name(&strip, key));
        let parser = runners.exec().drivers()?.parser(resolved.parser);
        let slots = self.scheduler.slots(&config, &resolved)?;
        Ok((
            Pending {
                output_schema: None,
                resume: None,
                config,
                resolved,
                parser,
                prompt,
                refs,
                env_keys,
                remote_project: project.remote_project_id.clone(),
                profile,
                sandbox: None,
                context: None,
                placement,
            },
            slots,
        ))
    }

    pub(crate) async fn stop_step(&self, id: &str, reason: AbortReason) -> Result<(), AppError> {
        self.scheduler
            .stop(id, reason, true)
            .await
            .unwrap_or_else(|| Err(inactive()))
    }

    pub async fn cancel(&self, db: &Storage, span_id: &str) -> Result<(), AppError> {
        self.cancel_as(arr_kernel_api::ActorContext::desktop(), db, span_id)
            .await
    }

    pub async fn cancel_as(
        &self,
        actor: arr_kernel_api::ActorContext,
        db: &Storage,
        span_id: &str,
    ) -> Result<(), AppError> {
        self.cancel_expected_as(actor, db, span_id, None).await
    }

    pub(crate) async fn cancel_expected_as(
        &self,
        actor: arr_kernel_api::ActorContext,
        db: &Storage,
        span_id: &str,
        expected: Option<String>,
    ) -> Result<(), AppError> {
        crate::orchestrator::admit_stop(db, actor, span_id, expected, false).await?;
        if let Some(result) = self.scheduler.cancel(span_id).await {
            return result;
        }
        match db.get_span(span_id).await? {
            Some(_) => Err(inactive()),
            None => Err(AppError::new(ErrorCode::NotFound, "Span not found")),
        }
    }
}

async fn active_project(db: &Storage, session_id: &str) -> Result<Project, AppError> {
    let session = db
        .get_session(session_id)
        .await?
        .filter(|s| s.archived_at.is_none())
        .ok_or_else(|| AppError::new(ErrorCode::NotFound, "Active session not found"))?;
    db.get_project(&session.summary.project_id)
        .await?
        .filter(|p| p.archived_at.is_none())
        .map(|p| p.project)
        .ok_or_else(|| AppError::new(ErrorCode::NotFound, "Active project not found"))
}

fn resolve(
    config: &AliasConfig,
    t: RunTarget,
    profile: RunProfile,
    placement: PlacementCheck<'_>,
) -> Result<ResolvedInvocation, AppError> {
    let (resolved, warnings) = config.resolve_with_placement(
        t.role,
        t.alias.as_deref(),
        t.effort,
        t.node.as_deref(),
        profile,
        placement,
    )?;
    for warning in warnings {
        tracing::warn!(%warning, "Alias resolution warning");
    }
    runner::local_cli::check_delivery(resolved.program_kind, &resolved.prompt_delivery)?;
    Ok(resolved)
}

fn sandbox_forbidden() -> AppError {
    AppError::new(
        ErrorCode::ExecutionModeForbidden,
        "A write step requires a seed, isolation and an authorized seat",
    )
}

struct SandboxInput {
    seed: SandboxSeed,
    identity: (String, String),
    isolated: bool,
    restricted: bool,
}

fn invalid_state() -> AppError {
    AppError::new(
        ErrorCode::ExecutionModeForbidden,
        "Invalid CLI state directory",
    )
}

fn state_segment(value: &str) -> Result<String, AppError> {
    use std::fmt::Write;
    let stem = value
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    if value.is_empty()
        || value.ends_with('.')
        || matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        )
        || matches!(
            stem.strip_prefix("COM")
                .or_else(|| stem.strip_prefix("LPT")),
            Some("1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "0")
        )
    {
        return Err(invalid_state());
    }
    let mut segment = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"._-".contains(&byte) {
            segment.push(char::from(byte));
        } else {
            write!(segment, "%{byte:02X}").map_err(|_| invalid_state())?;
        }
    }
    Ok(segment)
}

fn managed_state_dir(data: &Path, driver: &str, scope: &str) -> Result<PathBuf, AppError> {
    use std::fs;
    let mut path = dunce::canonicalize(data).map_err(|_| invalid_state())?;
    for part in [
        "cli-state".to_owned(),
        state_segment(driver)?,
        state_segment(scope)?,
    ] {
        path.push(part);
        let builder = &mut fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        match builder.create(&path) {
            Ok(()) => (),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => (),
            Err(_) => return Err(invalid_state()),
        }
        if !crate::paths::plain_path(&path)
            || !path.is_dir()
            || dunce::canonicalize(&path).ok().as_ref() != Some(&path)
        {
            return Err(invalid_state());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700))
                .map_err(|_| invalid_state())?;
        }
    }
    Ok(path)
}

fn relative_parts(path: &str) -> Result<Vec<&str>, AppError> {
    let mut parts = Vec::new();
    for part in path.split(['/', '\\']) {
        if part.is_empty()
            || part.ends_with(['.', ' '])
            || part.contains(':')
            || part.chars().any(char::is_control)
            || !matches!(
                Path::new(part).components().next(),
                Some(std::path::Component::Normal(_))
            )
        {
            return Err(invalid_state());
        }
        parts.push(part);
    }
    Ok(parts)
}

impl RunService {
    /// The desktop supplies the real home; the IPC caller supplies neither
    /// a filesystem path nor a quota scope. Never audit file contents.
    pub async fn import_state_files(
        &self,
        db: &Storage,
        config: AliasConfig,
        driver: String,
        home: PathBuf,
        confirmed: bool,
    ) -> Result<(), AppError> {
        use crate::paths::plain_path;
        use arr_types::drivers::DriverLogin;
        let data = self.data_dir.clone();
        let guard = Guard::new(
            arr_kernel_api::ActorContext::desktop(),
            Action::CliStateImport,
            driver.clone(),
        );
        db.guarded(guard, move |guard, tx| {
            guard.authorize(tx, None)?;
            if !confirmed {
                return Err(AppError::new(
                    ErrorCode::ConfirmationRequired,
                    "Confirm this state file import",
                ));
            }
            let state = declaration(&config, &driver).1.ok_or_else(invalid_state)?;
            let DriverLogin::StateFile { files } = &state.login else {
                return Err(runner::denied());
            };
            if files.is_empty() || files.len() > 32 {
                return Err(invalid_state());
            }
            let source_root = state.home_relative.as_deref().ok_or_else(invalid_state)?;
            let mut scopes = config
                .aliases
                .values()
                .filter(|a| a.executable == driver)
                .map(|a| {
                    SessionBinding::quota_scope(&data, &a.provider, a.account.as_deref(), None)
                });
            let scope = scopes.next().ok_or_else(invalid_state)??;
            for other in scopes {
                if other? != scope {
                    return Err(invalid_state());
                }
            }
            let home = dunce::canonicalize(home).map_err(|_| invalid_state())?;
            let mut staged = Vec::new();
            for file in files {
                let mut src = home.clone();
                let mut dest = managed_state_dir(&data, &driver, &scope)?;
                let mut parts = relative_parts(source_root)?;
                let skip = if state.env_var.is_empty() {
                    0
                } else {
                    parts.len()
                };
                parts.extend(relative_parts(file)?);
                for (idx, part) in parts.iter().enumerate() {
                    src.push(part);
                    if !plain_path(&src)
                        || dunce::canonicalize(&src).ok().as_ref() != Some(&src)
                        || !within(&src, &home)
                    {
                        return Err(invalid_state());
                    }
                    if idx < skip {
                        continue;
                    }
                    dest.push(part);
                    if idx + 1 < parts.len() {
                        let builder = &mut std::fs::DirBuilder::new();
                        #[cfg(unix)]
                        {
                            use std::os::unix::fs::DirBuilderExt;
                            builder.mode(0o700);
                        }
                        if let Err(e) = builder.create(&dest) {
                            if e.kind() != std::io::ErrorKind::AlreadyExists {
                                return Err(invalid_state());
                            }
                        }
                        if !plain_path(&dest)
                            || dunce::canonicalize(&dest).ok().as_ref() != Some(&dest)
                            || !dest.is_dir()
                        {
                            return Err(invalid_state());
                        }
                    }
                }
                if !src.is_file()
                    || dest.symlink_metadata().is_ok() && (!plain_path(&dest) || !dest.is_file())
                {
                    return Err(invalid_state());
                }
                let mut source = std::fs::File::open(&src).map_err(|_| invalid_state())?;
                let mut output =
                    tempfile::NamedTempFile::new_in(dest.parent().ok_or_else(invalid_state)?)
                        .map_err(|_| invalid_state())?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    output
                        .as_file()
                        .set_permissions(std::fs::Permissions::from_mode(0o600))
                        .map_err(|_| invalid_state())?;
                }
                std::io::copy(&mut source, &mut output).map_err(|_| invalid_state())?;
                staged.push((output, dest));
            }
            guard.append(
                tx,
                arr_kernel_api::AuditOutcome::Succeeded,
                json!({"files":staged.len(),"confirmed":true}),
            )?;
            for (file, path) in staged {
                file.persist(path).map_err(|_| invalid_state())?;
            }
            Ok(())
        })
        .await
    }
}

impl SessionBinding {
    pub fn fingerprint(path: &Path, state: &DriverStateSpec) -> Result<String, AppError> {
        use notify_debouncer_full::file_id::{get_file_id, FileId};
        if !path.is_absolute() || !path.is_dir() {
            return Err(invalid_state());
        }
        let path = dunce::canonicalize(path).map_err(|_| invalid_state())?;
        let identity = match get_file_id(&path).map_err(|_| invalid_state())? {
            FileId::Inode {
                device_id,
                inode_number,
            } => format!("ino:{device_id}:{inode_number}"),
            FileId::HighRes {
                volume_serial_number,
                file_id,
            } => format!("id:{volume_serial_number}:{file_id}"),
            FileId::LowRes {
                volume_serial_number,
                file_index,
            } => format!("idx:{volume_serial_number}:{file_index}"),
        };
        let mut spec = json!(state);
        spec.sort_all_objects();
        let version = Sha256::digest(spec.to_string().as_bytes());
        let digest = Sha256::new()
            .chain_update(path.to_str().ok_or_else(invalid_state)?.as_bytes())
            .chain_update([0])
            .chain_update(version)
            .finalize();
        Ok(format!("{}:{identity}", hex::encode(digest)))
    }

    pub fn resume_args(
        &self,
        stored: &str,
        session_ref: Option<&str>,
        runner: &RunnerKind,
        step: StepState,
        driver: (Option<&[String]>, Option<&DriverStateSpec>),
        worktree_ready: bool,
    ) -> Option<Vec<std::ffi::OsString>> {
        let (args, state) = (driver.0?, driver.1?);
        let id = session_ref.filter(|id| valid_session_ref(id))?;
        let previous: Self = serde_json::from_str(stored).ok()?;
        if *runner != RunnerKind::Local
            || step != StepState::Running
            || !worktree_ready
            || state.env_var.is_empty()
            || state.validate().is_err()
            || validate_resume_args(args).is_err()
            || self.quota_scope.starts_with("unknown:")
            || previous.quota_scope.starts_with("unknown:")
            || self.quota_scope.is_empty()
            || self.state_dir.is_empty()
            || self.state_dir == "unavailable"
            || self.canonical().ok()? != stored
        {
            return None;
        }
        Some(
            args.iter()
                .map(|arg| {
                    if arg == "{session_ref}" {
                        id
                    } else {
                        arg.as_str()
                    }
                })
                .map(Into::into)
                .collect(),
        )
    }
}

struct CliSession {
    binding: SessionBinding,
    overlay: Option<(Vec<String>, PathBuf)>,
}

fn declaration<'a>(
    config: &'a AliasConfig,
    id: &str,
) -> (Option<&'a [String]>, Option<&'a DriverStateSpec>) {
    if let Some(driver) = config.custom_driver_specs.get(id) {
        (driver.resume_args.as_deref(), driver.state.as_ref())
    } else if let Some(exe) = config.executables.get(id) {
        (exe.resume_args.as_deref(), exe.state.as_ref())
    } else {
        (None, None)
    }
}

fn native_directory(r: &ResolvedInvocation, state: &DriverStateSpec) -> Option<PathBuf> {
    let value = |name: &str| {
        r.env.set.get(name).map(PathBuf::from).or_else(|| {
            (r.env.inherit && !arr_types::environment::contains_case(&r.env.remove, name))
                .then(|| env::var_os(name).map(PathBuf::from))
                .flatten()
        })
    };
    let mut paths = state.env_var.iter().filter_map(|key| value(key));
    if let Some(first) = paths.next() {
        return paths.all(|p| p == first).then_some(first);
    }
    let home = value(if cfg!(windows) { "USERPROFILE" } else { "HOME" })?;
    Some(home.join(state.home_relative.as_deref()?))
}

async fn cli_session(
    data: &Path,
    config: &AliasConfig,
    r: &ResolvedInvocation,
) -> Result<Option<CliSession>, AppError> {
    if r.runner != RunnerKind::Local {
        return Ok(None);
    }
    let Some(state) = declaration(config, &r.executable).1 else {
        return Ok(None);
    };
    state.validate()?;
    let seat = crate::storage::repo::exe_caps::invocation_seat(r);
    let cap = config
        .caps(&seat.executable_id, &seat.device_id)
        .and_then(|c| c.sandbox.declared.as_ref());
    let custom = config.custom_driver_specs.contains_key(&seat.executable_id);
    let is_native = matches!(cap, Some(arr_types::SandboxCap::Native { .. })) && !custom;
    let managed =
        runner::carrier(config, &seat.executable_id, &seat.device_id) == runner::Carrier::Wrap;
    let native = (is_native && !managed)
        .then(|| native_directory(r, state))
        .flatten();
    let state = state.clone();
    let scope = super::quota_scope::resolve(data, config, r)?;
    let data = data.to_owned();
    temp::filesystem(move || {
        let (state_dir, overlay) = if managed {
            let dir = managed_state_dir(&data, &seat.executable_id, &scope)?;
            (
                SessionBinding::fingerprint(&dir, &state)?,
                (!state.env_var.is_empty()).then_some((state.env_var, dir)),
            )
        } else {
            // A native CLI may create its default directory at first login. Do
            // not create it for the user or grant reuse without an identity.
            let identity = native.and_then(|dir| SessionBinding::fingerprint(&dir, &state).ok());
            (identity.unwrap_or_else(|| "unavailable".into()), None)
        };
        Ok(Some(CliSession {
            binding: SessionBinding {
                driver_id: seat.executable_id,
                device_id: seat.device_id,
                quota_scope: scope,
                state_dir,
            },
            overlay,
        }))
    })
    .await
}

impl SessionBinding {
    pub async fn worktree_ready(
        exec: &runner::ExecServices,
        path: Option<&Path>,
        checkpoint: Option<&str>,
    ) -> bool {
        use arr_kernel_api::exec::{SpawnSpec, StdinPlan};
        let Some(path) = path else {
            return checkpoint.is_none();
        };
        if !path.is_absolute()
            || !path.is_dir()
            || !crate::paths::plain_path(path)
            || !path.join(".git").exists()
        {
            return false;
        }
        let Some(sha) = checkpoint else { return true };
        if !matches!(sha.len(), 40 | 64) || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
            return false;
        }
        let Ok(launcher) = exec.process() else {
            return false;
        };
        let Ok((git, kind)) = launcher.resolve_program(Path::new("git")) else {
            return false;
        };
        if matches!(
            kind,
            runner::contract::ProgramKind::Bat | runner::contract::ProgramKind::Cmd
        ) {
            return false;
        }
        let env = runner::contract::EnvPlan {
            inherit: true,
            remove: env::vars_os()
                .filter_map(|(k, _)| k.into_string().ok())
                .filter(|k| k.to_ascii_uppercase().starts_with("GIT_"))
                .collect(),
            set: [
                ("GIT_NO_REPLACE_OBJECTS".into(), "1".into()),
                ("GIT_NO_LAZY_FETCH".into(), "1".into()),
            ]
            .into(),
        };
        let mut spec = SpawnSpec::new(git, path.into(), env);
        spec.args = ["merge-base", "--is-ancestor", sha, "HEAD"]
            .into_iter()
            .map(Into::into)
            .collect();
        spec.stdin = StdinPlan::CloseImmediately;
        spec.timeout = Duration::from_secs(10);
        let Ok(mut child) = launcher.spawn(spec).await else {
            return false;
        };
        let mut clean = true;
        if let Some(mut lines) = child.lines() {
            while let Some(line) = lines.recv().await {
                clean &= line.is_ok();
            }
        }
        child
            .wait()
            .await
            .is_ok_and(|exit| clean && exit.code == Some(0))
    }
}

impl InterruptedSession {
    async fn candidate_worktree_ready(&self, exec: &runner::ExecServices, required: bool) -> bool {
        (!required || self.worktree.is_some())
            && SessionBinding::worktree_ready(
                exec,
                self.worktree.as_deref(),
                self.checkpoint.as_deref(),
            )
            .await
    }

    async fn dispatch_worktree_ready(
        &self,
        exec: &runner::ExecServices,
        actual: Option<&Path>,
    ) -> bool {
        let Some(actual) = actual else {
            return self.worktree.is_none() && self.checkpoint.is_none();
        };
        let Some(recorded) = self.worktree.as_deref() else {
            return false;
        };
        let (Ok(old), Ok(current)) = (dunce::canonicalize(recorded), dunce::canonicalize(actual))
        else {
            return false;
        };
        old == current
            && SessionBinding::worktree_ready(exec, Some(actual), self.checkpoint.as_deref()).await
    }
}

struct Resume {
    source: InterruptedSession,
    args: Vec<std::ffi::OsString>,
}

struct Pending {
    output_schema: Option<runner::OutputSchemaRef>,
    resume: Option<Resume>,
    config: Arc<AliasConfig>,
    resolved: ResolvedInvocation,
    parser: Box<dyn StreamParser>,
    prompt: prompt::Prompt,
    refs: Vec<temp::Reference>,
    env_keys: BTreeSet<String>,
    remote_project: Option<String>,
    profile: RunProfile,
    sandbox: Option<SandboxInput>,
    context: Option<runner::ContextDispatch>,
    placement: PlacementContext,
}

impl Pending {
    async fn find_resume(
        &mut self,
        service: &RunService,
        db: &Storage,
        runners: &RunnerSet,
        turn: &str,
        automatic_step: Option<&str>,
    ) -> Option<Resume> {
        let r = &self.resolved;
        let driver = declaration(&self.config, &r.executable);
        if r.runner != RunnerKind::Local || driver.0.is_none() || driver.1.is_none() {
            return None;
        }
        let target = self.sandbox.as_ref().map(|s| s.identity.1.clone());
        let source = match automatic_step {
            Some(step) => db.automatic_session(turn.to_owned(), step.to_owned()).await,
            None => db.interrupted_session(turn.to_owned(), target).await,
        }
        .ok()??;
        let session = cli_session(&service.data_dir, &self.config, r)
            .await
            .ok()??;
        let ready = source
            .candidate_worktree_ready(runners.exec(), self.sandbox.is_some())
            .await;
        let args = session.binding.resume_args(
            &source.binding,
            Some(&source.session_ref),
            &r.runner,
            StepState::Running,
            driver,
            ready,
        )?;
        Some(Resume { source, args })
    }

    fn new_span(&self, turn_id: String, parent_span_id: Option<String>) -> NewSpan {
        let r = &self.resolved;
        NewSpan {
            turn_id,
            parent_span_id,
            role: crate::storage::lane::role(crate::storage::lane::slot(r.role)),
            slot: Some(crate::storage::lane::slot(r.role)),
            seat: Some(json!(crate::storage::repo::exe_caps::invocation_seat(r))),
            provider: r.provider.clone(),
            executable: r.executable.clone(),
            model_alias: r.alias.clone(),
            cli_model: r.cli_model.clone(),
            effort: r.effort,
            exec_node: r.node.clone(),
            runner: r.runner.clone(),
            aliases_revision: r.aliases_revision.clone(),
            parser_caps: self.parser.capabilities().span,
        }
    }
}

struct Running {
    _prepared: Option<Arc<arr_kernel_api::sandbox::PreparedSandbox>>,
    session: Option<pump::SessionBindingCtx>,
    stream: AgentEventStream,
    ws: Workspace,
    parser: Box<dyn StreamParser>,
    hints: Vec<ErrorHint>,
    kind: RunnerKind,
    started: Instant,
    deadline: Instant,
    profile: RunProfile,
    harvest: Option<(crate::sandbox::SeedGate, HarvestCtx)>,
    card: Option<CardAttempt>,
    _direct: Option<tokio::sync::OwnedMutexGuard<()>>,
    _slot: Slot,
}

struct Job {
    tree_result: Result<(), AppError>,
    service: RunService,
    db: Storage,
    runners: RunnerSet,
    run: Registration,
    ack: Option<oneshot::Sender<Result<(), AppError>>>,
    done: Option<oneshot::Sender<StepOutcome>>,
}

impl Job {
    async fn launch_gate(
        &self,
        scope: Option<String>,
        gate: crate::storage::repo::spans::SandboxGate,
        retry: Option<SpanView>,
    ) -> Result<crate::storage::repo::spans::Admission, AppError> {
        if let Some(span) = retry {
            return super::contract_bus::admit_requeue(
                &self.db,
                span,
                scope.ok_or_else(sandbox_forbidden)?,
                gate,
            )
            .await;
        }
        if scope.is_none() && matches!(gate, crate::storage::repo::spans::SandboxGate::Native) {
            crate::orchestrator::budget::launch_gate(&self.db, &self.run.id)
                .await
                .map(Into::into)
        } else {
            self.db
                .admit_scoped_span(&self.run.id, true, scope, gate)
                .await
        }
    }

    fn acknowledge(&mut self, result: Result<(), AppError>) {
        if let Some(ack) = self.ack.take() {
            let _ = ack.send(result);
        }
    }

    async fn run(
        mut self,
        span: SpanView,
        slots: Arc<Slots>,
        input: Pending,
        permit: Option<oneshot::Receiver<()>>,
    ) {
        use crate::orchestrator::budget::LaunchAdmission;
        let launch = async {
            let span = if let Some(permit) = permit {
                tokio::select! {
                    biased;
                    _ = self.run.cancellation() => return Err(cancelled()),
                    ready = permit => if ready.is_err() {
                        let current = self.db.get_span(&span.id).await?.ok_or_else(worker_stopped)?;
                        if current.view.state == crate::ipc::dto::SpanState::Interrupted
                            && current.dispatched_at.is_none() && current.view.error_code.is_none() {
                            return Ok(None);
                        }
                        return Err(worker_stopped());
                    },
                }
                self.db
                    .get_span(&span.id)
                    .await?
                    .ok_or_else(worker_stopped)?
                    .view
            } else {
                span
            };
            self.launch(span, slots, input).await
        };
        let launched = launch.await;
        if let Err(error) = &launched {
            if arr_kernel_api::exec::tree_unconfirmed(error) {
                self.tree_result = Err(error.clone());
            }
        }
        let result = match launched {
            Ok(Some(running)) => self.collect(running).await,
            Ok(None) => {
                self.run.seal();
                let record = self.db.get_span(&self.run.id).await;
                if let Ok(Some(span)) = &record {
                    if let Err(error) = self.service.publish(&self.db, span.view.clone()).await {
                        (self.service.emit)(RunEvent::Error(error));
                    }
                }
                self.run.complete(self.tree_result);
                if let (Some(done), Ok(Some(span))) = (self.done, record) {
                    let _ = done.send(StepOutcome {
                        admission: LaunchAdmission::AwaitingBudget,
                        external_approval_only: false,
                        span: span.view,
                        final_text: None,
                        harvest: None,
                    });
                }
                return;
            }
            Err(err) => match self.run.seal() {
                Some(AbortReason::AppShutdown) => Ok(None),
                reason => {
                    let error = if reason.is_some() && self.tree_result.is_ok() {
                        cancelled()
                    } else {
                        err
                    };
                    let result = self
                        .service
                        .finish(
                            &self.db,
                            &self.run.id,
                            pump::completion(Some(error.clone()), None, None),
                            Sha256::digest([]).into(),
                            None,
                        )
                        .await;
                    self.acknowledge(result.as_ref().map_err(Clone::clone).and(Err(error)));
                    result.map(|span| Some((span, None)))
                }
            },
        };
        match result {
            Ok(outcome) => {
                self.run.complete(self.tree_result);
                if let (Some(done), Some((span, harvest))) = (self.done, outcome) {
                    let _ = done.send(StepOutcome {
                        admission: LaunchAdmission::Admitted,
                        final_text: span.view.final_text.clone(),
                        external_approval_only: span.external_approval_only,
                        span: span.view,
                        harvest,
                    });
                }
            }
            Err(error) => {
                (self.service.emit)(RunEvent::Error(error.clone()));
                self.run.complete(self.tree_result.and(Err(error)));
            }
        };
    }

    async fn wait_for_slot(&mut self, slots: &Arc<Slots>) -> Result<Slot, AppError> {
        let acquire = slots.acquire();
        tokio::pin!(acquire);
        tokio::select! {
            biased;
            _ = self.run.cancellation() => return Err(cancelled()),
            slot = &mut acquire => return slot,
            _ = std::future::ready(()) => (),
        }
        // The acquire is now registered in the semaphore's queue. For a
        // free slot, preserve the existing synchronous launch acknowledgement.
        self.acknowledge(Ok(()));
        tokio::select! {
            biased;
            _ = self.run.cancellation() => Err(cancelled()),
            slot = &mut acquire => slot,
        }
    }

    async fn launch(
        &mut self,
        span: SpanView,
        slots: Arc<Slots>,
        input: Pending,
    ) -> Result<Option<Running>, AppError> {
        PlacementContext::audit_result(
            &self.db,
            &span.id,
            input.placement.check_span_turn(&span.turn_id),
        )
        .await?;
        let step_id = span.step.as_ref().map(|s| s.step_id.clone());
        let retry = input
            .sandbox
            .as_ref()
            .is_some_and(|s| s.seed.base_head.is_some())
            .then(|| span.clone());
        let dispatch_card = input
            .sandbox
            .as_ref()
            .map(|s| (s.seed.run_id.clone(), s.identity.clone()));
        if step_id.is_some() {
            self.service.reconcile_drift(&self.db).await?;
        }
        self.service.publish(&self.db, span).await?;
        let slot = self.wait_for_slot(&slots).await?;
        self.run.check_cancelled()?;
        let Pending {
            output_schema,
            resume,
            mut config,
            mut resolved,
            mut parser,
            prompt,
            refs,
            env_keys,
            remote_project,
            profile,
            sandbox,
            context,
            placement,
        } = input;
        let hints = config
            .executables
            .get(&resolved.executable)
            .map(|exe| exe.error_hints.clone())
            .unwrap_or_default();
        let mut meta = json!({
            "aliasesRevision": resolved.aliases_revision, "argv": audit_args(&resolved),
            "transportId": resolved.runner.as_str(),
            "program": (resolved.runner == RunnerKind::Local).then(|| path_text(&resolved.program)).transpose()?,
            "programKind": resolved.program_kind,
            "envKeys": env_keys, "historyTurnIds": prompt.history_ids, "historyBytes": prompt.history_bytes,
            "refCount": refs.len(), "refs": refs, "promptSha256": hex::encode(Sha256::digest(prompt.text.as_bytes())),
            "promptBytes": prompt.text.len(), "profile": profile,
        });
        let base = self.service.workspace_base(profile).to_owned();
        let id = self.run.id.clone();
        let store = self.service.sandbox.clone();
        let local = resolved.runner == RunnerKind::Local;
        if context.is_some()
            && (profile != RunProfile::ReadOnlyChat
                || sandbox.as_ref().is_some_and(|input| !input.isolated))
        {
            return Err(crate::sandbox::violation(
                "Managed context requires a read-only review",
            ));
        }
        let local_context = if local { context.clone() } else { None };
        use crate::storage::repo::exe_caps::{
            authorize_seat, invocation_seat, WritePermit, WRITE_PERMIT,
        };
        let permit = sandbox.as_ref().map(|input| WritePermit {
            seat: invocation_seat(&resolved),
            custom: config
                .custom_driver_specs
                .contains_key(&resolved.executable),
            scope: input.seed.write_scope.clone(),
        });
        let binding = sandbox
            .as_ref()
            .filter(|input| input.isolated)
            .map(|input| {
                (
                    input.seed.run_id.clone(),
                    input.identity.0.clone(),
                    input.seed.attempt,
                )
            });
        let (git_card, sandbox) = match sandbox {
            Some(input) if input.isolated => (Some(input), None),
            other => (None, other),
        };
        if sandbox.as_ref().is_some_and(|input| input.restricted) {
            meta["isolation"] = json!("non_git_restricted_seed");
        }
        let hooks = self.service.hooks.clone();
        let reuse_overlay = match sandbox.as_ref() {
            Some(input) if input.seed.attempt > 1 => {
                !self
                    .db
                    .seed_overlay_blocked(
                        &input.seed.run_id,
                        &input.identity.0,
                        input.seed.attempt - 1,
                    )
                    .await?
            }
            _ => true,
        };
        let (mut ws, harvest, mut prompt_text) = temp::filesystem(move || {
            let ws = Workspace::create(&base, &id, &prompt.text, refs)?;
            let harvest = sandbox
                .map(|input| {
                    let (task_card_id, step_id) = input.identity;
                    let seed = store.stage_seed(&input.seed, &ws.work, reuse_overlay)?;
                    Ok::<_, AppError>((
                        crate::sandbox::SeedGate {
                            seed: input.seed,
                            task_card_id: task_card_id.clone(),
                            hooks,
                        },
                        HarvestCtx {
                            task_card_id,
                            step_id,
                            seed,
                        },
                    ))
                })
                .transpose()?;
            Ok((ws, harvest, prompt.text))
        })
        .await?;
        let remote_seed = harvest.as_ref().and_then(|(gate, _)| {
            matches!(resolved.runner.as_str(), "lan" | "ssh").then(|| gate.clone())
        });
        let mut direct_lock = None;
        let mut card = if let Some(input) = git_card {
            let isolation = self
                .service
                .isolation
                .as_ref()
                .ok_or_else(sandbox_forbidden)?;
            let run = self.db.get_run_view(&input.seed.run_id).await?;
            let direct = run
                .isolation
                .as_ref()
                .is_some_and(|config| config["mode"] == "direct");
            if direct {
                direct_lock = Some(self.service.direct_writes.clone().lock_owned().await);
            }
            self.run.check_cancelled()?;
            let card = self
                .service
                .sandbox
                .open_card(&self.db, isolation, &run, input.seed, input.identity)
                .await?;
            ws.work.clone_from(&card.checkout.path);
            card.apply_env(&mut resolved.env);
            meta["isolation"] = json!(if direct { "direct" } else { "worktree" });
            if let Some(notice) = &card.notice {
                meta["isolationNotice"] = json!(notice);
                tracing::info!(%notice, "Card worktree hydration");
            }
            Some(card)
        } else {
            None
        };
        parser.set_work_dir(&ws.work);
        let kind = resolved.runner.clone();
        let dispatch = async {
            self.run.check_cancelled()?;
            if let Some((run, card_id, attempt)) = binding {
                let executing = self.db.card_worktrees(&run).await?.into_iter().any(|row| {
                    row.task_card_id == card_id
                        && row.attempt == attempt
                        && row.state == crate::storage::repo::card_worktrees::State::Executing
                        && Path::new(&row.path) == ws.work
                });
                if !executing {
                    return Err(crate::sandbox::violation("Card checkout is not executing"));
                }
            }
            if let Some(context) = local_context {
                let work = ws.work.clone();
                let attempt = self.run.id.clone();
                let state = ws.prompt.parent().ok_or_else(sandbox_forbidden)?.to_owned();
                let owned = temp::filesystem(move || {
                    let receipt =
                        context
                            .provider
                            .materialize(&context.manifest, &work, &attempt, &state)?;
                    Ok((context.provider, receipt))
                })
                .await?;
                if let Some(card) = &mut card {
                    card.context = Some(owned);
                }
            }
            if let Some((run, (card, step))) = dispatch_card {
                use super::contract_bus::DispatchNotices;
                let summary = self
                    .service
                    .before_dispatch(&self.db, &run, &step, &card)
                    .await?;
                if retry.is_some() && !matches!(summary, DispatchNotices::Append(_)) {
                    return Err(crate::sandbox::violation(
                        "Requeue requires pending contract notices",
                    ));
                }
                if let DispatchNotices::Append(summary) = summary {
                    prompt::append_contracts(
                        &ws.prompt,
                        &mut prompt_text,
                        &summary.text,
                        config.limits.max_prompt_bytes,
                    )
                    .await?;
                    meta["contractNoticeIds"] = json!(summary.notice_ids);
                    meta["promptBytes"] = json!(prompt_text.len());
                    meta["promptSha256"] =
                        json!(hex::encode(Sha256::digest(prompt_text.as_bytes())));
                } else if matches!(summary, DispatchNotices::Empty) {
                    meta["contractNoticeIds"] = json!([]);
                }
            }
            meta["cwd"] = json!(path_text(&ws.work)?);
            let raw = RawLine {
                stream: TranscriptStream::Meta,
                bytes: meta.to_string().into_bytes(),
                received_at: now_utc_ms(),
            };
            self.db
                .append_transcript(&self.run.id, vec![TranscriptEntry::from_raw(0, raw)])
                .await?;
            self.run.check_cancelled()?;
            authorize_seat(&self.db, &config, &resolved, profile).await?;
            // Read-only and legacy routes can arrive without a caps snapshot.
            // Never substitute another seat's proof, or trust a stale one after queueing.
            let seat = invocation_seat(&resolved);
            let key = seat.clone();
            let evidence = self
                .db
                .read(move |c| {
                    crate::storage::repo::exe_caps::get(c, &key.executable_id, &key.device_id)
                })
                .await?;
            if let Some(cached) = config.caps(&seat.executable_id, &seat.device_id) {
                if Some(cached) != evidence.as_ref() {
                    return Err(runner::denied());
                }
            } else if let Some(caps) = evidence {
                Arc::make_mut(&mut config)
                    .exe_caps
                    .get_or_insert_default()
                    .insert((seat.executable_id.clone(), seat.device_id.clone()), caps);
            }
            let session = cli_session(&self.service.data_dir, &config, &resolved).await?;
            let (session, overlay) = session
                .map(|s| (Some(s.binding), s.overlay))
                .unwrap_or_default();
            let scope = match &session {
                Some(binding) => binding.quota_scope.clone(),
                None => super::quota_scope::resolve(&self.service.data_dir, &config, &resolved)?,
            };
            // Queue wait and checkout provisioning can invalidate earlier proof.
            // A span born with a source must never silently launch as a fresh one.
            if let Some(plan) = &resume {
                let old = &plan.source;
                let actual_wt = card.as_ref().map(|c| c.checkout.path.as_path());
                if step_id.as_ref() != Some(&old.step_id)
                    || session.as_ref().ok_or_else(invalid_state)?.canonical()? != old.binding
                    || !old
                        .dispatch_worktree_ready(self.runners.exec(), actual_wt)
                        .await
                {
                    return Err(invalid_state());
                }
            }
            use crate::storage::repo::spans::SandboxGate;
            use runner::{Carrier, SandboxGrant};
            let carrier = match (profile, permit.is_some()) {
                (RunProfile::ReadOnlyChat, false) => {
                    runner::readonly_carrier(&config, &resolved.executable, &seat.device_id)
                }
                (RunProfile::SandboxWrite, true) => Some(runner::carrier(
                    &config,
                    &resolved.executable,
                    &seat.device_id,
                )),
                _ => return Err(runner::denied()),
            };
            let driver = config.custom_driver_specs.get(&resolved.executable);
            let network = self.db.seat_network_get(seat.reference()).await?;
            let net = network.net_need(&resolved.executable);
            let output_schema = output_schema.and_then(|schema| {
                schema.enabled(
                    &driver?.invoke.capabilities,
                    config.caps(&resolved.executable, &seat.device_id)?,
                )
            });
            let mut grant = None;
            let mut keep = None;
            let mut weak_home = None;
            let gate = match carrier {
                Some(Carrier::Wrap) if !local && matches!(kind.as_str(), "lan" | "ssh") => {
                    match self.service.remote_wrap_caps(
                        &self.runners, kind.as_str(), &seat.device_id, &net,
                    ) {
                        Some(caps) => SandboxGate::Remote(Box::new(RemoteSandboxTicket::run(
                            &seat.device_id,
                            &self.run.id,
                            caps,
                            net,
                        )?)),
                        None => SandboxGate::Unavailable,
                    }
                }
                // Direct launch is not a write permit; the profile and cwd stay unchanged.
                None | Some(Carrier::Native) => {
                    grant = Some(SandboxGrant::Native);
                    SandboxGate::Native
                }
                Some(Carrier::Denied) => return Err(runner::denied()),
                Some(Carrier::Wrap) if !local => return Err(runner::denied()),
                Some(Carrier::Wrap) => {
                    let state = declaration(&config, &resolved.executable).1;
                    if state.is_some_and(|s| {
                        matches!(s.login, arr_types::drivers::DriverLogin::OsKeychain)
                    }) {
                        return Err(runner::denied());
                    }
                    let dir =
                        managed_state_dir(&self.service.data_dir, &resolved.executable, &scope)?;
                    let home = if overlay.is_some() {
                        dir.join("home")
                    } else {
                        dir.clone()
                    };
                    for path in [&home, &home.join("tmp")] {
                        if let Err(e) = std::fs::create_dir(path) {
                            if e.kind() != std::io::ErrorKind::AlreadyExists {
                                return Err(invalid_state());
                            }
                        }
                        if !crate::paths::plain_path(path) || !path.is_dir() {
                            return Err(invalid_state());
                        }
                    }
                    let allowed = config.policies.passthrough_for(&resolved.executable);
                    let env_allow = driver
                        .into_iter()
                        .flat_map(|d| &d.credential_passthrough.allow_env_names)
                        .filter(|key| arr_types::environment::contains_case(allowed, key))
                        .map(Into::into)
                        .collect();
                    let mut policy = arr_kernel_api::sandbox::SandboxPolicy {
                        read_roots: vec![ws.prompt.clone(), resolved.program.clone()],
                        write_roots: vec![ws.work.clone(), dir.clone()],
                        deny_roots: vec![],
                        home: home.clone(),
                        state_dir: Some(dir),
                        env_allow,
                        net,
                        local_sockets: false,
                        min_fs: arr_kernel_api::sandbox::FsStrength::Standard,
                    };
                    weak_home = Some(home);
                    let mut gate = SandboxGate::Unavailable;
                    if let Some(host) = self
                        .service
                        .host_sandbox
                        .as_ref()
                        .filter(|p| runner::cli_capable(Some(p.caps())))
                    {
                        // A profile can grant only existing paths. Stage read-only
                        // sidecars before prepare, never grant the whole temp root.
                        let prompt_index =
                            RunService::span_prompt_index(self.runners.exec(), &ws.prompt).await?;
                        policy
                            .read_roots
                            .extend(prompt_index.iter().filter(|p| **p != ws.prompt).cloned());
                        if let Some(schema) = output_schema {
                            policy.read_roots.push(schema.stage(&ws.prompt)?);
                        }
                        let audit = tracing::info_span!(
                            target: "arrangement_studio::audit::network", "seat_proxy",
                            span_id = %self.run.id, scope = %seat.scope_key(), level = ?network.level,
                            grant_audit_seq = ?network.grant_audit_seq
                        );
                        let prepared = host.prepare(&policy, &self.run.id).instrument(audit).await;
                        if let Ok(prepared) = prepared {
                            let ticket = prepared.ticket().clone();
                            if ticket.attempt != self.run.id
                                || ticket.fs < policy.min_fs
                                || ticket.fs != host.caps().fs
                                || ticket.net != policy.net.required()
                                || prepared.policy() != &policy
                                || ticket.profile_sha256
                                    != hex::encode(Sha256::digest(prepared.profile()))
                                || ticket.policy_sha256
                                    != hex::encode(Sha256::digest(
                                        serde_json::to_vec(&policy)
                                            .map_err(|_| runner::denied())?,
                                    ))
                            {
                                return Err(runner::denied());
                            }
                            let prepared = Arc::new(prepared);
                            keep = Some(prepared.clone());
                            gate = SandboxGate::Ticket(ticket.clone());
                            grant = Some(SandboxGrant::Wrapped {
                                host: host.clone(),
                                prepared,
                                ticket,
                                prompt_index,
                            });
                        } else {
                            // A later trigger (including an explicit weak grant)
                            // must use a fresh set of sidecars.
                            if output_schema.is_some() {
                                std::fs::remove_file(
                                    ws.prompt.with_file_name("output-schema.json"),
                                )
                                .map_err(|_| runner::denied())?;
                            }
                            if let Some(index) = prompt_index.filter(|p| *p != ws.prompt) {
                                std::fs::remove_file(index).map_err(|_| runner::denied())?;
                            }
                        }
                    }
                    gate
                }
            };
            let timeout = resolved.timeout;
            let initial_deadline = Instant::now().checked_add(timeout).ok_or_else(|| {
                AppError::new(ErrorCode::ConfigInvalid, "Process timeout is out of range")
            })?;
            let request = AgentInvokeRequest {
                span_id: self.run.id.clone(),
                resolved,
                cwd: ws.work.clone(),
                prompt_file: ws.prompt.clone(),
                runtime: RuntimeArgs {
                    remote_project,
                    task_id: None,
                },
                profile,
            };
            self.run.check_cancelled()?;
            use crate::storage::repo::spans::Admission;
            let admission = self
                .launch_gate(step_id.map(|_| scope), gate, retry)
                .await?;
            if let Admission::AwaitingBudget { reason } = admission {
                tracing::debug!(reason, "Launch withheld by run budget");
                return Ok(None);
            }
            if matches!(
                admission,
                Admission::AwaitingCapacity | Admission::AwaitingSandbox
            ) {
                return Ok(None);
            }
            self.run.check_cancelled()?;
            // Do not drop an in-flight invoke on cancellation: it may already
            // have spawned. Take ownership of its handle before stopping it.
            if matches!(admission, Admission::Weak) {
                grant = Some(SandboxGrant::Weak {
                    attempt: self.run.id.clone(),
                    home: weak_home.ok_or_else(runner::denied)?,
                });
            }
            // Provisioning and admission may have overlapped a downgrade. Never
            // launch an older proxy ticket or enable tools after revocation.
            if self.db.seat_network_get(seat.reference()).await? != network {
                return Err(runner::denied());
            }
            self.run.check_cancelled()?;
            if crate::orchestrator::race::schedule::expired(&self.run.id, None) {
                return Err(cancelled());
            }
            // A T2 grant for named hosts cannot become an unrestricted WebFetch
            // on an unwrapped or weak launch. Only an explicit T3 can do that.
            let web_tools = local && driver.is_none()
                && network.grant_audit_seq.is_some()
                && match network.level {
                    NetworkLevel::Off | NetworkLevel::Api => false,
                    NetworkLevel::Allowlist => matches!(grant, Some(SandboxGrant::Wrapped { .. })),
                    NetworkLevel::Open => true,
                }
                && arr_types::catalog::pinned_network(&seat.executable_id)
                    .is_some_and(|pin| pin.web_tools_args.is_some());
            let invoke = runner::SANDBOX_GRANT.scope(
                std::cell::RefCell::new(grant),
                runner::OUTPUT_SCHEMA.scope(
                    output_schema,
                    runner::local_cli::WEB_TOOLS.scope(
                        web_tools.then(|| seat.reference()),
                        runner::invoke(&self.runners, &self.db, &config, request, &placement),
                    ),
                ),
            );
            let stream = runner::REMOTE_CONTEXT
                .scope(
                    context.filter(|_| !local),
                    runner::REMOTE_SEED.scope(
                        remote_seed,
                        runner::CARD_CWD.scope(
                            card.as_ref().map(|card| card.checkout.path.clone()),
                            WRITE_PERMIT.scope(
                                permit,
                                runner::local_cli::STATE_DIR.scope(
                                    overlay,
                                    runner::CLI_RESUME.scope(resume.map(|plan| plan.args), invoke),
                                ),
                            ),
                        ),
                    ),
                )
                .await?;
            let started = Instant::now();
            let deadline = started.checked_add(timeout).unwrap_or(initial_deadline);
            Ok(Some((stream, started, deadline, session, keep)))
        }
        .await;
        match dispatch {
            Ok(None) => {
                if let Some(mut card) = card {
                    if let Some((provider, receipt)) = card.context.take() {
                        let work = card.checkout.path.clone();
                        if !matches!(
                            tokio::task::spawn_blocking(move || provider.release(&work, &receipt))
                                .await,
                            Ok(Ok(_))
                        ) {
                            tracing::warn!("Launch withdrawal: context release failed");
                        }
                    }
                }
                drop(direct_lock);
                drop(slot);
                temp::filesystem(move || {
                    drop(ws);
                    Ok(())
                })
                .await?;
                Ok(None)
            }
            Ok(Some((stream, started, deadline, session, keep))) => Ok(Some(Running {
                _prepared: keep,
                session,
                stream,
                ws,
                parser,
                hints,
                kind,
                started,
                deadline,
                profile,
                harvest,
                card,
                _direct: direct_lock,
                _slot: slot,
            })),
            Err(error) => {
                if arr_kernel_api::exec::tree_unconfirmed(&error) {
                    self.tree_result = Err(error.clone());
                    ws.preserve();
                }
                if let Some(card) = card {
                    if let Err(error) = self
                        .service
                        .sandbox
                        .fail_card(&self.db, card, self.tree_result.clone())
                        .await
                    {
                        tracing::warn!(code = ?error.code, "Card metadata check blocked failed dispatch");
                    }
                }
                let disposed = temp::filesystem(move || {
                    drop(ws);
                    Ok(())
                })
                .await;
                self.tree_result.clone().and(disposed)?;
                Err(error)
            }
        }
    }

    async fn collect(
        &mut self,
        running: Running,
    ) -> Result<Option<(SpanRecord, Option<HarvestReport>)>, AppError> {
        let Running {
            _prepared,
            session,
            stream,
            mut ws,
            mut parser,
            hints,
            kind,
            started,
            deadline,
            profile,
            harvest,
            card,
            _direct,
            _slot,
        } = running;
        let launch_error = match self.db.mark_span_running(&self.run.id, None).await {
            Ok(span) => {
                (self.service.emit)(RunEvent::Span(Box::new(span.view)));
                self.acknowledge(Ok(()));
                None
            }
            Err(error) => Some(error),
        };
        let mut pump = pump::Pump::new(
            self.service.clone(),
            self.db.clone(),
            self.run.id.clone(),
            hints,
            profile,
        );
        let (activity, last_output) = watch::channel(started);
        pump.preserve_on_cancel = self.done.is_some();
        pump.session = session;
        let guard_signal = pump.guard_signal.clone();
        let forced = {
            let drain = pump.drain(
                stream.events,
                parser.as_mut(),
                &ws,
                &activity,
                launch_error.is_none(),
            );
            tokio::pin!(drain);
            let stop = if let Some(error) = &launch_error {
                Some((AbortReason::AppShutdown, error.clone()))
            } else {
                tokio::select! {
                    biased;
                    _ = guard_signal.notified() => Some((AbortReason::InterruptGuard,
                        AppError::new(ErrorCode::InterruptGuardTriggered, crate::guard::GUARD_STOPPED))),
                    reason = self.run.cancellation() => Some((reason, cancelled())),
                    _ = &mut drain => None,
                    error = timeout_error(deadline, self.service.idle_timeout, &last_output) => {
                        Some((AbortReason::Timeout, error))
                    }
                }
            };
            let draining = stop.is_some();
            let requested = self.run.seal();
            let stop = match stop {
                Some((AbortReason::InterruptGuard, _)) => stop,
                _ => requested.map(|reason| (reason, cancelled())).or(stop),
            };
            if let Some((reason, error)) = stop {
                let abort = self.abort(&kind, &stream.handle, reason);
                let result = if draining {
                    tokio::join!(drain, abort).1
                } else {
                    abort.await
                };
                Some((reason, error, result))
            } else {
                None
            }
        };
        let tree = confirm_tree(
            stream.cleanup,
            forced.as_ref().map(|(_, _, stop)| stop),
            kind != RunnerKind::Local && pump.observed_exit(),
            self.abort(&kind, &stream.handle, AbortReason::AppShutdown),
        )
        .await;
        self.tree_result = tree.map_err(arr_kernel_api::exec::unconfirmed_tree);
        if self.tree_result.is_ok()
            && forced.is_none()
            && matches!(kind.as_str(), "lan" | "ssh")
            && self.db.withdraw_rejected_remote_span(&self.run.id).await?
        {
            if let Some((provider, receipt)) = card.and_then(|mut card| card.context.take()) {
                let work = ws.work.clone();
                if !matches!(
                    tokio::task::spawn_blocking(move || provider.release(&work, &receipt)).await,
                    Ok(Ok(_))
                ) {
                    tracing::warn!("Remote withdrawal: context release failed");
                }
            }
            temp::filesystem(move || {
                drop(ws);
                Ok(())
            })
            .await?;
            if let Some(span) = self.db.get_span(&self.run.id).await? {
                self.service.publish(&self.db, span.view).await?;
            }
            return Ok(None);
        }
        let harvest = if self.tree_result.is_err() {
            ws.preserve();
            None
        } else {
            harvest
        };
        let failure = match forced {
            Some((AbortReason::AppShutdown, _, _))
                if launch_error.is_none() && !pump.guard_triggered() =>
            {
                if let Some(card) = card {
                    if let Err(error) = self
                        .service
                        .sandbox
                        .fail_card(&self.db, card, self.tree_result.clone())
                        .await
                    {
                        tracing::warn!(code = ?error.code, "Card metadata check blocked interrupted dispatch");
                    }
                }
                // Leave the span active in SQLite for startup recovery.
                temp::filesystem(move || {
                    drop(ws);
                    Ok(())
                })
                .await?;
                return Ok(None);
            }
            Some((_, error, _)) => Some(error),
            None => None,
        };
        pump.card = card.map(|card| (card, self.tree_result.clone()));
        let remote = matches!(kind.as_str(), "lan" | "ssh");
        let failure = self.tree_result.clone().err().or(failure);
        let result = pump.finish(parser, ws, harvest, failure, remote).await;
        drop(_direct);
        if let Some(error) = launch_error {
            self.acknowledge(result.as_ref().map_err(Clone::clone).and(Err(error)));
        }
        result.map(Some)
    }

    async fn abort(
        &self,
        kind: &RunnerKind,
        handle: &ExecutionHandle,
        reason: AbortReason,
    ) -> Result<(), AppError> {
        self.runners.get(kind)?.abort(handle, reason).await
    }
}

async fn confirm_tree(
    receipt: Option<TreeReceipt>,
    stop: Option<&Result<(), AppError>>,
    observed_remote_exit: bool,
    abort: impl Future<Output = Result<(), AppError>>,
) -> Result<(), AppError> {
    // A stop caller can time out before harvest finishes. Only the receipt
    // for this invocation knows the final state of both remote and local trees.
    match (receipt, stop) {
        (Some(receipt), _) => receipt.await,
        (None, Some(stop)) => stop.clone(),
        (None, None) if observed_remote_exit => Ok(()),
        (None, None) => abort.await,
    }
}

async fn timeout_error(
    deadline: Instant,
    idle_timeout: Duration,
    last_output: &watch::Receiver<Instant>,
) -> AppError {
    let idle_deadline = || {
        last_output
            .borrow()
            .checked_add(idle_timeout)
            .unwrap_or(deadline)
    };
    loop {
        sleep_until(deadline.min(idle_deadline())).await;
        let now = Instant::now();
        let message = if now >= deadline {
            "Process exceeded its total timeout"
        } else if now >= idle_deadline() {
            "Process exceeded its idle timeout"
        } else {
            continue;
        };
        return AppError::new(ErrorCode::ProcessTimeout, message);
    }
}

pub(super) fn path_text(path: &Path) -> Result<&str, AppError> {
    path.to_str().ok_or_else(|| {
        AppError::new(
            ErrorCode::InvalidArgument,
            "Run audit path is not valid UTF-8",
        )
    })
}

fn audit_args(r: &ResolvedInvocation) -> Vec<String> {
    r.args
        .iter()
        .map(|arg| match arg {
            ArgTemplate::Lit(s) => s.clone(),
            ArgTemplate::Path(p) => p.to_string_lossy().into_owned(),
            ArgTemplate::Runtime(slot) => format!("<{slot:?}>"),
        })
        .collect()
}

fn isolate_environment(
    r: &mut ResolvedInvocation,
    root: &str,
    prompt: &str,
    mapping: Option<&str>,
) -> Result<BTreeSet<String>, AppError> {
    fn normalized(s: &str) -> String {
        if cfg!(windows) {
            s.replace('\\', "/").to_lowercase()
        } else {
            s.to_owned()
        }
    }
    let root = normalized(root);
    let exposes_root = |s: &str| normalized(s).contains(&root);
    if exposes_root(prompt)
        || exposes_root(&r.program.to_string_lossy())
        || mapping.is_some_and(exposes_root)
        || audit_args(r).iter().any(|s| exposes_root(s))
        || r.env
            .set
            .iter()
            .any(|(k, v)| exposes_root(k) || exposes_root(v))
    {
        return Err(AppError::new(
            ErrorCode::UnsafeArgument,
            "Run input exposes the project root",
        ));
    }
    let mut keys = BTreeSet::new();
    if r.env.inherit {
        for (k, v) in env::vars_os() {
            let Some(key) = k.to_str() else { continue };
            if r.env
                .remove
                .iter()
                .any(|removed| removed.eq_ignore_ascii_case(key))
            {
                continue;
            }
            if exposes_root(key) || exposes_root(&v.to_string_lossy()) {
                r.env.remove.push(key.into());
            } else {
                keys.insert(key.to_owned());
            }
        }
    }
    keys.extend(r.env.set.keys().cloned());
    Ok(keys)
}

fn audit_env_name(strip: &crate::aliases::model::EnvStrip, key: &str) -> bool {
    !key.trim().is_empty()
        && !key.contains('=')
        && !key.chars().any(char::is_control)
        && !strip.matches(key)
        && !arr_types::redact::sensitive_env_name(key)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;

    #[tokio::test]
    async fn resume_worktree_requires_card_evidence_and_matches_actual_checkout(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let exec = runner::ExecServices::default();
        let dir = tempfile::tempdir()?;
        let a = dir.path().join("a");
        let b = dir.path().join("b");
        for path in [&a, &b] {
            std::fs::create_dir_all(path.join(".git"))?;
        }
        let mut source = InterruptedSession {
            automatic: false,
            step_id: "step".into(),
            span_id: "span".into(),
            session_ref: "session".into(),
            binding: String::new(),
            worktree: None,
            checkpoint: None,
        };
        assert!(source.candidate_worktree_ready(&exec, false).await);
        assert!(!source.candidate_worktree_ready(&exec, true).await);
        assert!(source.dispatch_worktree_ready(&exec, None).await);
        assert!(!source.dispatch_worktree_ready(&exec, Some(&a)).await);
        source.checkpoint = Some("invalid".into());
        assert!(!source.dispatch_worktree_ready(&exec, None).await);
        source.worktree = Some(a.clone());
        assert!(!source.dispatch_worktree_ready(&exec, Some(&a)).await);
        source.checkpoint = None;
        assert!(source.candidate_worktree_ready(&exec, true).await);
        assert!(!source.dispatch_worktree_ready(&exec, None).await);
        assert!(!source.dispatch_worktree_ready(&exec, Some(&b)).await);
        assert!(
            source
                .dispatch_worktree_ready(&exec, Some(&b.join("../a")))
                .await
        );
        std::fs::remove_dir(a.join(".git"))?;
        assert!(!source.dispatch_worktree_ready(&exec, Some(&a)).await);
        Ok(())
    }

    #[tokio::test]
    async fn only_native_builtins_can_fingerprint_the_default_home_directory(
    ) -> Result<(), Box<dyn std::error::Error>> {
        use arr_types::SandboxCap;

        let dir = tempfile::tempdir()?;
        let home = dunce::canonicalize(dir.path())?;
        std::fs::create_dir(home.join(".cli"))?;
        let mut config: AliasConfig =
            serde_json::from_str(include_str!("../../../../config/model-aliases.json"))?;
        config.executables.get_mut("codex").ok_or("codex")?.command =
            Some(path_text(&env::current_exe()?)?.into());
        let mut r = config.resolve(crate::ipc::dto::Role::Codex, None, None, None)?;
        r.env.inherit = false;
        let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        r.env.set.insert(key.into(), path_text(&home)?.into());
        let native = SandboxCap::Native {
            name: "fixture".into(),
            flags: vec![],
        };
        let home_only: DriverStateSpec = serde_json::from_value(
            json!({"envVar":[],"homeRelative":".cli","login":"env_credential"}),
        )?;
        let with_var = DriverStateSpec {
            env_var: vec!["CLI_STATE".into()],
            ..home_only.clone()
        };
        let seat_caps = |cap| {
            let mut caps = arr_types::ExeCaps::default();
            caps.sandbox.declared = cap;
            Some([(("codex".into(), "local".into()), caps)].into())
        };
        for (cap, state, is_native) in [
            (Some(native.clone()), &home_only, true),
            (Some(native.clone()), &with_var, true),
            (Some(SandboxCap::Wrappable), &home_only, false),
            (None, &with_var, false),
            (Some(SandboxCap::None), &with_var, false),
        ] {
            config.exe_caps = seat_caps(cap);
            config.executables.get_mut("codex").ok_or("codex")?.state = Some(state.clone());
            let session = cli_session(&home, &config, &r).await?.ok_or("session")?;
            assert!(session.overlay.is_none());
            if is_native {
                assert_eq!(
                    session.binding.state_dir,
                    SessionBinding::fingerprint(&home.join(".cli"), state)?
                );
            } else {
                assert_eq!(session.binding.state_dir, "unavailable");
            }
        }

        // A custom driver cannot opt into the native path via seat evidence.
        config.exe_caps = seat_caps(Some(native));
        config.custom_driver_specs.insert("codex".into(), serde_json::from_value(json!({
            "id":"codex", "displayName":"Fixture", "command":"fixture", "state":with_var,
            "invoke":{"baseArgs":[], "promptDelivery":{"mode":"stdin"}, "outputParser":"plain-text"},
            "profiles":{"readonly":{"extraArgs":[]}}
        }))?);
        let session = cli_session(&home, &config, &r).await?.ok_or("session")?;
        let (names, managed) = session.overlay.ok_or("managed overlay")?;
        assert_eq!(names, ["CLI_STATE"]);
        assert!(managed.starts_with(home.join("cli-state")));
        assert_eq!(
            session.binding.state_dir,
            SessionBinding::fingerprint(&managed, &with_var)?
        );
        Ok(())
    }

    #[test]
    fn resume_state_segments_are_reversible_and_reject_device_paths() -> Result<(), AppError> {
        assert_eq!(state_segment("unknown:codex")?, "unknown%3Acodex");
        assert_eq!(state_segment("label:a/b%3A\\")?, "label%3Aa%2Fb%253A%5C");
        for name in [
            "", ".", "..", "a.", "CON", "con.txt", "lpt9", "aux", "NUL", "CoM1.bin",
        ] {
            assert!(state_segment(name).is_err(), "{name}");
        }
        Ok(())
    }

    #[tokio::test]
    async fn stop_timeout_during_harvest_is_not_the_final_tree_receipt() {
        use arr_kernel_api::exec::unconfirmed_tree;
        let timeout = Err(unconfirmed_tree(AppError::new(
            ErrorCode::RemoteResultUnknown,
            "stop wait expired",
        )));
        for reaped in [true, false] {
            let (publish, done) = oneshot::channel();
            let receipt: TreeReceipt =
                Box::pin(async move { done.await.map_err(|_| worker_stopped())? });
            let tree = confirm_tree(Some(receipt), Some(&timeout), true, async {
                panic!("attempt already has a tree receipt")
            });
            tokio::pin!(tree);
            tokio::select! { biased;
                _ = &mut tree => panic!("returned before local harvest finished"),
                _ = std::future::ready(()) => (),
            }
            let final_result = if reaped {
                Ok(())
            } else {
                Err(unconfirmed_tree(AppError::new(
                    ErrorCode::ProcessSpawnFailed,
                    "local Git not reaped",
                )))
            };
            assert!(publish.send(final_result).is_ok());
            assert_eq!(
                tree.await.map_err(|e| e.code),
                if reaped {
                    Ok(())
                } else {
                    Err(ErrorCode::ProcessSpawnFailed)
                }
            );
        }
        assert!(confirm_tree(None, Some(&timeout), true, async { Ok(()) })
            .await
            .is_err());
    }

    #[test]
    fn launch_metadata_omits_credentials_and_windows_drive_entries() {
        let strip = crate::aliases::model::EnvStrip::default().effective();
        for key in [
            "=D:",
            "TEST_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "APP_PASSWORD",
            " ",
            "A\nB",
        ] {
            assert!(!audit_env_name(&strip, key), "{key}");
        }
        assert!(audit_env_name(&strip, "ProgramFiles(x86)"));
        assert!(audit_env_name(&strip, "HTTPS_PROXY"));
    }

    #[tokio::test]
    async fn project_cannot_overlap_any_application_root() -> Result<(), Box<dyn std::error::Error>>
    {
        use crate::paths::AppPaths;
        use std::fs;

        let fixture = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR"))?;
        let root = dunce::canonicalize(fixture.path())?;
        let data = root.join("data");
        let sandbox = root.join("sandbox-work");
        let temp = root.join("temp");
        let project = root.join("project");
        let paths = AppPaths {
            data_dir: data.clone(),
            db_path: data.join("test.db"),
            log_dir: root.join("logs"),
            config_dir: root.join("config"),
            aliases_path: root.join("aliases.json"),
            temp_dir: temp.clone(),
            sandbox_work_dir: sandbox.clone(),
        };
        fs::create_dir(&project)?;
        let service = RunService::new(&paths, |_| {});
        for (profile, base) in [
            (RunProfile::ReadOnlyChat, &temp),
            (RunProfile::SandboxWrite, &sandbox),
        ] {
            for bad in [&data, &sandbox, &temp] {
                let child = bad.join("project");
                fs::create_dir_all(&child)?;
                for bad in [&root, bad, &child] {
                    assert!(matches!(
                        service.checked_roots(path_text(bad)?, profile).await,
                        Err(error) if error.code == ErrorCode::ProjectPathInvalid
                    ));
                }
            }
            assert_eq!(
                service.checked_roots(path_text(&project)?, profile).await?,
                (base.clone(), project.clone())
            );
        }
        let temp_project = tempfile::tempdir()?;
        let temp_project = dunce::canonicalize(temp_project.path())?;
        let path = path_text(&temp_project)?;
        assert!(service
            .checked_roots(path, RunProfile::ReadOnlyChat)
            .await
            .is_ok());
        assert!(matches!(
            service.checked_roots(path, RunProfile::SandboxWrite).await,
            Err(error) if error.code == ErrorCode::ProjectPathInvalid
        ));
        Ok(())
    }

    #[test]
    fn non_utf8_audit_path_returns_an_error() -> Result<(), AppError> {
        #[cfg(unix)]
        let malformed = {
            use std::os::unix::ffi::OsStringExt;
            OsString::from_vec(vec![0xff])
        };
        #[cfg(windows)]
        let malformed = {
            use std::os::windows::ffi::OsStringExt;
            OsString::from_wide(&[0xd800])
        };
        let path = Path::new(&malformed);
        assert!(matches!(path_text(path), Err(e) if e.code == ErrorCode::InvalidArgument));
        assert_eq!(path_text(Path::new("valid"))?, "valid");
        Ok(())
    }
}
