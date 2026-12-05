use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeSet, HashSet},
    env,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{
    sync::{oneshot, watch},
    time::{sleep_until, Instant},
};

use super::{
    prompt, pump,
    scheduling::{cancelled, inactive, worker_stopped, Registration, Slot, Slots},
    temp::{self, Workspace},
    RunEvent, RunService,
};
use crate::{
    aliases::model::{AliasConfig, ErrorHint},
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ipc::dto::{
        Project, Role, RunStartReq, RunStartRes, RunTarget, SpanState, SpanView, StepKind,
        StepState, TranscriptStream,
    },
    paths::{canonical_or_missing, within},
    runner::{
        self,
        contract::{
            AbortReason, AgentEventStream, AgentInvokeRequest, ArgTemplate, ExecutionHandle,
            RawLine, ResolvedInvocation, RunProfile, RunnerKind, RunnerSet, RuntimeArgs,
        },
        parsers::StreamParser,
    },
    sandbox::{HarvestCtx, HarvestReport, SandboxSeed, SandboxStore},
    storage::{
        repo::{spans::NewSpan, transcripts::TranscriptEntry},
        Storage,
    },
};

pub struct StepSpawn {
    pub turn_id: String,
    pub parent_span_id: Option<String>,
    pub target: RunTarget,
    pub prompt: String,
    pub refs: Vec<String>,
    pub profile: RunProfile,
    pub seed: Option<SandboxSeed>,
}

pub struct StepStarted {
    pub span_id: String,
    pub done: oneshot::Receiver<StepOutcome>,
    pub(crate) runner: RunnerKind,
    pub(crate) work_dir: PathBuf,
}

pub struct StepOutcome {
    pub span: SpanView,
    pub final_text: Option<String>,
    pub harvest: Option<HarvestReport>,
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

impl RunService {
    pub async fn start(
        &self,
        db: &Storage,
        config: Arc<AliasConfig>,
        runners: &RunnerSet,
        req: RunStartReq,
    ) -> Result<RunStartRes, AppError> {
        let project = active_project(db, &req.session_id).await?;
        let config = crate::policy::PolicyEngine::runtime_config(db, &config).await?;
        let r = resolve(&config, req.target, RunProfile::ReadOnlyChat)?;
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
        let (input, slots) =
            self.prepare(config, &project, r, prompt, refs, RunProfile::ReadOnlyChat)?;
        let turn = db.append_turn(&req.session_id, req.prompt, names).await?;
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
        let config = crate::policy::PolicyEngine::runtime_config(db, &config).await?;
        Ok(self.queue_step(db, config, runners, step).await?.launch())
    }

    // The actor uses the same start_step path, but lets the worker spawn
    // only after the queued span has been bound in a committed transition.
    pub(crate) async fn queue_step(
        &self,
        db: &Storage,
        config: Arc<AliasConfig>,
        runners: &RunnerSet,
        step: StepSpawn,
    ) -> Result<QueuedStep, AppError> {
        if step.profile == RunProfile::SandboxWrite
            && (step.target.role != Role::Codex || step.seed.is_none())
        {
            return Err(sandbox_forbidden());
        }
        let r = resolve(&config, step.target, step.profile)?;
        let turn = db
            .get_turn(&step.turn_id)
            .await?
            .ok_or_else(|| AppError::new(ErrorCode::NotFound, "Turn not found"))?;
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
            let card = run.task_cards.iter().find(|card| {
                card.card_key == seed.card_key && card.write_scope == seed.write_scope
            });
            let sandbox = card
                .and_then(|card| {
                    run.steps
                        .iter()
                        .find(|view| {
                            view.kind == StepKind::Execution
                                && view.state == StepState::Pending
                                && view.attempt == seed.attempt
                                && view.task_card_id.as_ref() == Some(&card.id)
                        })
                        .map(|view| (card.id.clone(), view.id.clone()))
                })
                .filter(|_| run.turn_id == turn.id && seed.project_root == root)
                .ok_or_else(|| {
                    crate::sandbox::violation("Sandbox seed does not match its execution step")
                })?;
            if run.write_isolation == crate::ipc::dto::WriteIsolationMode::GitWorktree {
                seed.project_root = crate::sandbox::worktree::WorktreeManager::new(&self.data_dir)
                    .seed_root(db, &project.id, &root, &run.id)
                    .await?;
            }
            (Vec::new(), seed.write_scope.clone(), Some((seed, sandbox)))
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
        let (mut input, slots) = self.prepare(config, &project, r, prompt, refs, step.profile)?;
        input.sandbox = sandbox;
        let span = db
            .create_span(input.new_span(turn.id, step.parent_span_id))
            .await?
            .view;
        let started_id = span.id.clone();
        let (done, outcome) = oneshot::channel();
        let (launch, permit) = oneshot::channel();
        let started = StepStarted {
            work_dir: base.join(&started_id).join("work"),
            runner: span.runner.clone(),
            span_id: started_id.clone(),
            done: outcome,
        };
        let job = Job {
            service: self.clone(),
            db: db.clone(),
            runners: runners.clone(),
            run: self.scheduler.register(started_id),
            ack: None,
            done: Some(done),
        };
        tokio::spawn(job.run(span, slots, input, Some(permit)));
        Ok(QueuedStep { started, launch })
    }

    pub(crate) async fn orchestration_refs(
        &self,
        db: &Storage,
        session_id: &str,
        refs: Vec<String>,
        write_isolation: Option<crate::ipc::dto::WriteIsolationMode>,
    ) -> Result<Vec<String>, AppError> {
        let project = active_project(db, session_id).await?;
        let (_, root) = self
            .checked_roots(&project.root_path, RunProfile::ReadOnlyChat)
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

    fn prepare(
        &self,
        config: Arc<AliasConfig>,
        project: &Project,
        mut resolved: ResolvedInvocation,
        prompt: prompt::Prompt,
        refs: Vec<temp::Reference>,
        profile: RunProfile,
    ) -> Result<(Pending, Arc<Slots>), AppError> {
        let mut env_keys = isolate_environment(
            &mut resolved,
            &project.root_path,
            &prompt.text,
            project.bridge_project_id.as_deref(),
        )?;
        let strip = config.policies.env_strip.effective();
        env_keys.retain(|key| audit_env_name(&strip, key));
        let parser = resolved.parser.create();
        let slots = self.scheduler.slots(&config, &resolved)?;
        Ok((
            Pending {
                config,
                resolved,
                parser,
                prompt,
                refs,
                env_keys,
                bridge_project: project.bridge_project_id.clone(),
                profile,
                sandbox: None,
            },
            slots,
        ))
    }

    pub(crate) async fn stop_step(&self, id: &str, reason: AbortReason) -> Result<(), AppError> {
        self.scheduler
            .stop(id, reason, true)
            .await
            .unwrap_or(Ok(()))
    }

    pub async fn cancel(&self, db: &Storage, span_id: &str) -> Result<(), AppError> {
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
) -> Result<ResolvedInvocation, AppError> {
    let (resolved, warnings) = config.resolve_with_profile(
        t.role,
        t.alias.as_deref(),
        t.effort,
        t.node.as_deref(),
        profile,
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
        "A sandbox step requires a seed and local Codex",
    )
}

type SandboxInput = (SandboxSeed, (String, String));

struct Pending {
    config: Arc<AliasConfig>,
    resolved: ResolvedInvocation,
    parser: Box<dyn StreamParser>,
    prompt: prompt::Prompt,
    refs: Vec<temp::Reference>,
    env_keys: BTreeSet<String>,
    bridge_project: Option<String>,
    profile: RunProfile,
    sandbox: Option<SandboxInput>,
}

impl Pending {
    fn new_span(&self, turn_id: String, parent_span_id: Option<String>) -> NewSpan {
        let r = &self.resolved;
        NewSpan {
            turn_id,
            parent_span_id,
            role: r.role,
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
    stream: AgentEventStream,
    ws: Workspace,
    parser: Box<dyn StreamParser>,
    hints: Vec<ErrorHint>,
    kind: RunnerKind,
    started: Instant,
    deadline: Instant,
    profile: RunProfile,
    harvest: Option<HarvestCtx>,
    _slot: Slot,
}

struct Job {
    service: RunService,
    db: Storage,
    runners: RunnerSet,
    run: Registration,
    ack: Option<oneshot::Sender<Result<(), AppError>>>,
    done: Option<oneshot::Sender<StepOutcome>>,
}

impl Job {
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
        let launch = async {
            let span = if let Some(permit) = permit {
                tokio::select! {
                    biased;
                    _ = self.run.cancellation() => return Err(cancelled()),
                    ready = permit => ready.map_err(|_| worker_stopped())?,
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
        let result = match launch.await {
            Ok(running) => self.collect(running).await,
            Err(err) => match self.run.seal() {
                Some(AbortReason::AppShutdown) => Ok(None),
                reason => {
                    let error = reason.map_or(err, |_| cancelled());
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
                self.run.complete(Ok(()));
                if let (Some(done), Some((span, harvest))) = (self.done, outcome) {
                    let _ = done.send(StepOutcome {
                        final_text: span.final_text.clone(),
                        span,
                        harvest,
                    });
                }
            }
            Err(error) => {
                (self.service.emit)(RunEvent::Error(error.clone()));
                self.run.complete(Err(error));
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
    ) -> Result<Running, AppError> {
        self.service.publish(&self.db, span).await?;
        let slot = self.wait_for_slot(&slots).await?;
        self.run.check_cancelled()?;
        let Pending {
            config,
            resolved,
            mut parser,
            prompt,
            refs,
            env_keys,
            bridge_project,
            profile,
            sandbox,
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
        let remote_seed = sandbox.as_ref().and_then(|(seed, _)| {
            matches!(resolved.runner.as_str(), "lan" | "ssh").then(|| seed.clone())
        });
        let store = self.service.sandbox.clone();
        let (ws, harvest) = temp::filesystem(move || {
            let ws = Workspace::create(&base, &id, &prompt.text, refs)?;
            let harvest = sandbox
                .map(|(seed, (task_card_id, step_id))| {
                    Ok::<_, AppError>(HarvestCtx {
                        task_card_id,
                        step_id,
                        seed: store.seed(&seed, &ws.work)?,
                    })
                })
                .transpose()?;
            Ok((ws, harvest))
        })
        .await?;
        parser.set_work_dir(&ws.work);
        let kind = resolved.runner.clone();
        let dispatch = async {
            self.run.check_cancelled()?;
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
            self.db.mark_span_dispatched(&self.run.id).await?;
            self.run.check_cancelled()?;
            let timeout = resolved.timeout;
            let initial_deadline = Instant::now().checked_add(timeout).ok_or_else(|| {
                AppError::new(ErrorCode::ConfigInvalid, "Process timeout is out of range")
            })?;
            // Do not drop an in-flight invoke on cancellation: it may already
            // have spawned. Take ownership of its handle before stopping it.
            let stream = runner::REMOTE_SEED
                .scope(
                    remote_seed,
                    runner::invoke(
                        &self.runners,
                        &self.db,
                        &config,
                        AgentInvokeRequest {
                            span_id: self.run.id.clone(),
                            resolved,
                            cwd: ws.work.clone(),
                            prompt_file: ws.prompt.clone(),
                            runtime: RuntimeArgs {
                                bridge_project,
                                task_id: None,
                            },
                            profile,
                        },
                    ),
                )
                .await?;
            let started = Instant::now();
            let deadline = started.checked_add(timeout).unwrap_or(initial_deadline);
            Ok((stream, started, deadline))
        }
        .await;
        match dispatch {
            Ok((stream, started, deadline)) => Ok(Running {
                stream,
                ws,
                parser,
                hints,
                kind,
                started,
                deadline,
                profile,
                harvest,
                _slot: slot,
            }),
            Err(error) => {
                temp::filesystem(move || {
                    drop(ws);
                    Ok(())
                })
                .await?;
                Err(error)
            }
        }
    }

    async fn collect(
        &mut self,
        running: Running,
    ) -> Result<Option<(SpanView, Option<HarvestReport>)>, AppError> {
        let Running {
            stream,
            ws,
            mut parser,
            hints,
            kind,
            started,
            deadline,
            profile,
            harvest,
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
        let (failure, abort) = match forced {
            Some((AbortReason::AppShutdown, _, result))
                if launch_error.is_none() && !pump.guard_triggered() =>
            {
                // Leave the span active in SQLite for startup recovery.
                temp::filesystem(move || {
                    drop(ws);
                    Ok(())
                })
                .await?;
                return result.map(|()| None);
            }
            Some((_, error, result)) => (Some(error), result),
            None => (None, Ok(())),
        };
        let result = pump.finish(parser, ws, harvest, failure).await;
        if let Some(error) = launch_error {
            self.acknowledge(result.as_ref().map_err(Clone::clone).and(Err(error)));
        }
        let outcome = result?;
        abort?;
        Ok(Some(outcome))
    }

    async fn abort(
        &self,
        kind: &RunnerKind,
        handle: &ExecutionHandle,
        reason: AbortReason,
    ) -> Result<(), AppError> {
        match self.runners.get(kind)?.abort(handle, reason).await {
            // The process may have exited while the final pipe bytes were
            // still being archived. The pump still owns terminal publication.
            Err(error) if error.code == ErrorCode::RunNotActive => Ok(()),
            result => result,
        }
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

fn path_text(path: &Path) -> Result<&str, AppError> {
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
        && !arr_cnp::redact::sensitive_env_name(key)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;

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
