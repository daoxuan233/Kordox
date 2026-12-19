pub(crate) mod contract_bus;
mod prompt;
mod pump;
mod quota_scope;
mod scheduling;
mod service;
mod temp;

pub(crate) use scheduling::StepControl;
pub(crate) use service::QueuedStep;
pub use service::{StepOutcome, StepSpawn, StepStarted};

use crate::{
    error::{AppError, ErrorCode},
    ipc::{
        dto::{SessionSummary, SpanView},
        events::{AgentEventPayload, TranscriptTickPayload},
    },
    paths::AppPaths,
    sandbox::{CardIsolation, FilesystemSandboxStore, VerificationSource},
    storage::{
        repo::spans::{SpanCompletion, SpanRecord, SpanUsage},
        Storage,
    },
};
use std::{path::PathBuf, sync::Arc, time::Duration};

/// Unreported devices never satisfy an isolation requirement.
pub trait RemoteSandboxCaps: Send + Sync {
    fn caps(&self, device: &str) -> Option<arr_kernel_api::sandbox::SandboxCaps>;
}

pub enum RunEvent {
    Span(Box<SpanView>),
    Agent(AgentEventPayload),
    Transcript(TranscriptTickPayload),
    Session(SessionSummary),
    Error(AppError),
}

#[derive(Clone)]
pub struct RunService {
    base: PathBuf,
    sandbox_base: PathBuf,
    pub(crate) data_dir: PathBuf,
    pub(crate) sandbox: Arc<FilesystemSandboxStore>,
    isolation: Option<CardIsolation>,
    pub(crate) verifier: Option<crate::verification::ProfileVerifier>,
    verifier_launcher: Option<Arc<dyn arr_kernel_api::exec::ProcessLauncher>>,
    host_sandbox: Option<Arc<dyn arr_kernel_api::sandbox::SandboxProvider>>,
    remote_sandbox: Option<Arc<dyn RemoteSandboxCaps>>,
    hooks: Arc<crate::kernel::HookRegistry>,
    direct_writes: Arc<tokio::sync::Mutex<()>>,
    emit: Arc<dyn Fn(RunEvent) + Send + Sync>,
    scheduler: Arc<scheduling::Scheduler>,
    idle_timeout: Duration,
}

fn explicit_non_git(config: &serde_json::Value) -> bool {
    config["mode"] != "direct" && (config["repoKind"] == "non_git" || config["nonGit"] == true)
}

impl RunService {
    pub(crate) fn step_prompt_overhead(refs: &[String], suffix: Option<&str>) -> usize {
        prompt::request_text("", refs, suffix).len()
    }
    pub fn new(paths: &AppPaths, emit: impl Fn(RunEvent) + Send + Sync + 'static) -> Self {
        Self {
            base: paths.temp_dir.clone(),
            sandbox_base: paths.sandbox_work_dir.clone(),
            data_dir: paths.data_dir.clone(),
            sandbox: Arc::new(FilesystemSandboxStore::new(paths)),
            isolation: None,
            verifier: None,
            verifier_launcher: None,
            host_sandbox: None,
            remote_sandbox: None,
            hooks: Arc::new(crate::kernel::HookRegistry::default()),
            direct_writes: Arc::default(),
            emit: Arc::new(emit),
            scheduler: Arc::default(),
            // Alias v2 configures the total deadline only. Leave room for
            // silent tools and remote calls before declaring the stream idle.
            idle_timeout: Duration::from_secs(15 * 60),
        }
    }

    pub fn with_kernel(mut self, kernel: &crate::kernel::Kernel) -> Self {
        self.hooks = kernel.execution_hooks();
        self.verifier =
            kernel
                .verifier_provider()
                .map(|provider| crate::verification::ProfileVerifier {
                    provider,
                    decode: None,
                });
        self.isolation = kernel.isolation_provider().map(|provider| CardIsolation {
            provider,
            hooks: self.hooks.clone(),
        });
        Arc::make_mut(&mut self.sandbox).exec =
            arr_kernel_api::exec::ExecServices::from_capabilities(kernel.capabilities());
        self
    }

    pub fn with_verifier_decoder(mut self, decode: crate::verification::ProfileDecoder) -> Self {
        if let Some(verifier) = &mut self.verifier {
            verifier.decode = Some(decode);
        }
        self
    }

    pub fn with_verifier_launcher(
        mut self,
        launcher: Arc<dyn arr_kernel_api::exec::ProcessLauncher>,
    ) -> Self {
        self.verifier_launcher = Some(launcher);
        self
    }

    pub fn with_sandbox_provider(
        mut self,
        provider: Arc<dyn arr_kernel_api::sandbox::SandboxProvider>,
    ) -> Self {
        self.host_sandbox = Some(provider);
        self
    }

    pub fn with_remote_sandbox(mut self, remote: Arc<dyn RemoteSandboxCaps>) -> Self {
        self.remote_sandbox = Some(remote);
        self
    }

    pub(crate) fn sandbox_caps(
        &self,
        device: &str,
    ) -> Option<arr_kernel_api::sandbox::SandboxCaps> {
        if device == "local" {
            self.host_sandbox.as_ref().map(|host| host.caps())
        } else {
            self.remote_sandbox.as_ref()?.caps(device)
        }
    }

    pub(crate) fn verifier_process(
        &self,
    ) -> Result<&dyn arr_kernel_api::exec::ProcessLauncher, AppError> {
        self.verifier_launcher.as_deref().ok_or_else(|| {
            AppError::new(
                ErrorCode::ExecutionModeForbidden,
                "SandboxDenied: verifier isolation unavailable",
            )
        })
    }

    pub(crate) async fn verification_worktree(
        &self,
        db: &Storage,
        run: &crate::ipc::dto::OrchestrationRunView,
        card: &crate::ipc::dto::TaskCardView,
    ) -> Result<VerificationSource, AppError> {
        let isolation = self.isolation.as_ref().ok_or_else(|| {
            AppError::new(
                ErrorCode::ExecutionModeForbidden,
                "Verification requires worktree isolation",
            )
        })?;
        self.sandbox
            .verification_worktree(db, isolation, run, card)
            .await
    }

    pub(crate) fn verification_git_env(
        &self,
        profile_allows_hooks: bool,
    ) -> Result<std::collections::BTreeMap<String, String>, AppError> {
        self.sandbox.verification_git_env(profile_allows_hooks)
    }

    pub fn shared_baselines(&self) -> crate::sandbox::harvest_gate::SharedBaselines {
        self.sandbox.shared_baselines()
    }

    pub(crate) fn has_isolation(&self) -> bool {
        self.isolation.is_some()
    }

    pub async fn reconcile_card_worktrees(&self, db: &Storage) -> Result<(), AppError> {
        match &self.isolation {
            Some(isolation) => self.sandbox.reconcile_cards(db, isolation).await,
            None => Ok(()),
        }
    }

    pub(crate) async fn integrate_cards(
        &self,
        db: &Storage,
        run: &crate::ipc::dto::OrchestrationRunView,
    ) -> Result<(), AppError> {
        self.require_card_isolation(db, run, false).await?;
        match &self.isolation {
            Some(isolation) if run.execution == crate::ipc::dto::ExecutionMode::Sandbox => {
                self.sandbox.integrate_cards(db, isolation, run).await
            }
            _ => Ok(()),
        }
    }

    pub(crate) fn uses_run_integration(run: &crate::ipc::dto::OrchestrationRunView) -> bool {
        run.execution == crate::ipc::dto::ExecutionMode::Sandbox
            && !run.isolation.as_ref().is_some_and(|config| {
                config["legacySeed"] == true
                    || config["mode"] == "direct"
                    || explicit_non_git(config)
            })
    }

    pub(crate) async fn git_write_project(
        db: &Storage,
        run: &crate::ipc::dto::OrchestrationRunView,
        root: &std::path::Path,
    ) -> Result<bool, AppError> {
        let config = run.isolation.as_ref();
        if config.is_some_and(explicit_non_git) {
            return Ok(false);
        }
        let git = crate::sandbox::is_git(root)?;
        if !git
            && !config.is_some_and(|c| c["legacySeed"] == true && c["repoKind"].is_null())
            && (config.is_some_and(|c| {
                // Older worktree runs may have stopped before recording any checkout.
                c["repoKind"] == "git"
                    || c["mode"] == "direct"
                    || (c["mode"] == "worktree" && c["legacySeed"] != true)
            }) || db.worktree(&run.id).await?.is_some()
                || !db.card_worktrees(&run.id).await?.is_empty())
        {
            return Err(AppError::new(
                ErrorCode::WorktreeProvisionFailed,
                "Git metadata for this write run is missing",
            ));
        }
        Ok(git)
    }

    pub(crate) async fn require_card_isolation(
        &self,
        db: &Storage,
        run: &crate::ipc::dto::OrchestrationRunView,
        pending_writes: bool,
    ) -> Result<(), AppError> {
        if run.execution != crate::ipc::dto::ExecutionMode::Sandbox
            || run
                .isolation
                .as_ref()
                .is_some_and(|config| config["legacySeed"] == true || explicit_non_git(config))
        {
            return Ok(());
        }
        let git_writes = pending_writes
            && Self::git_write_project(db, run, &project_root(db, run).await?).await?;
        if !self.has_isolation()
            && (git_writes
                || (Self::uses_run_integration(run)
                    && FilesystemSandboxStore::has_unintegrated_cards(db, run).await?))
        {
            return Err(AppError::new(
                ErrorCode::ExecutionModeForbidden,
                "Resuming Git writes or integrating harvested cards requires the isolation module",
            ));
        }
        Ok(())
    }

    pub(crate) async fn reset_run_cards(
        &self,
        db: &Storage,
        run: &crate::ipc::dto::OrchestrationRunView,
    ) -> Result<(), AppError> {
        let isolation = self.isolation.as_ref().ok_or_else(|| {
            AppError::new(
                ErrorCode::ExecutionModeForbidden,
                "Resetting a Git write run requires the isolation module",
            )
        })?;
        let root = project_root(db, run).await?;
        self.sandbox
            .reset_run_cards(db, isolation, run, &root)
            .await
    }

    pub(crate) async fn retire_run_cards(
        &self,
        db: &Storage,
        run: &crate::ipc::dto::OrchestrationRunView,
    ) {
        if let Some(isolation) = &self.isolation {
            if let Err(error) = self.sandbox.retire_run_cards(db, isolation, run).await {
                tracing::warn!(code = ?error.code, "Card worktree cleanup deferred to startup");
            }
        }
    }

    /// Set the maximum time without runner output (independent of the heartbeat).
    pub fn with_idle_timeout(mut self, limit: Duration) -> Self {
        self.idle_timeout = limit;
        self
    }

    pub fn init(paths: &AppPaths, emit: impl Fn(RunEvent) + Send + Sync + 'static) -> Self {
        for base in [&paths.temp_dir, &paths.sandbox_work_dir] {
            if let Err(error) = temp::sweep(base) {
                tracing::warn!(code = ?error.code, "Cannot sweep span workspaces");
            }
        }
        Self::new(paths, emit)
    }

    async fn publish(&self, db: &Storage, span: SpanView) -> Result<(), AppError> {
        let session_id = span.session_id.clone();
        (self.emit)(RunEvent::Span(Box::new(span)));
        let session = db
            .get_session(&session_id)
            .await?
            .ok_or_else(|| AppError::new(ErrorCode::NotFound, "Session disappeared"))?;
        (self.emit)(RunEvent::Session(session.summary));
        Ok(())
    }

    async fn finish(
        &self,
        db: &Storage,
        span: &str,
        completion: SpanCompletion,
        stdout_sha256: [u8; 32],
        usage: Option<SpanUsage>,
    ) -> Result<SpanRecord, AppError> {
        let record = db
            .complete_span(span, completion, stdout_sha256, usage)
            .await?;
        if let Err(err) = self.publish(db, record.view.clone()).await {
            (self.emit)(RunEvent::Error(err));
        }
        Ok(record)
    }
}

async fn project_root(
    db: &Storage,
    run: &crate::ipc::dto::OrchestrationRunView,
) -> Result<PathBuf, AppError> {
    let project = db
        .get_project(&run.project_id)
        .await?
        .ok_or_else(|| AppError::new(ErrorCode::NotFound, "Workflow project was not found"))?;
    Ok(PathBuf::from(project.project.root_path))
}
