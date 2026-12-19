use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

use arr_kernel::runner::contract::ProgramKind;
use arr_kernel_api::{
    exec::{PipeSpec, ProcessHandle, ProcessLauncher, ProcessPipes, SpawnSpec},
    isolation::{
        CardCheckout, CardHarvest, IsolationProvider, OrphanScan, ProvisionCard, ProvisionedCard,
        RunMerge, CAP_ISOLATION,
    },
    AppError, ErrorCode, KernelModule, ModuleManifest, Registrar,
};
use arr_mod_isolation::IsolationModule;
use async_trait::async_trait;

#[derive(Clone, Copy)]
pub enum HarvestModes {
    Executable,
    #[cfg(feature = "mod-gates")]
    Symlink,
    #[cfg(feature = "mod-gates")]
    UnconfirmedProvision,
}

impl KernelModule for HarvestModes {
    fn manifest(&self) -> ModuleManifest {
        IsolationModule.manifest()
    }

    fn register(&self, registrar: &mut dyn Registrar) -> Result<(), AppError> {
        let provider: Arc<dyn IsolationProvider> = Arc::new(*self);
        registrar.provide_typed(CAP_ISOLATION, Arc::new(provider))
    }
}

#[async_trait]
impl IsolationProvider for HarvestModes {
    async fn provision_card_worktree(
        &self,
        process: &dyn ProcessLauncher,
        request: &ProvisionCard,
    ) -> Result<ProvisionedCard, AppError> {
        #[cfg(feature = "mod-gates")]
        if matches!(self, Self::UnconfirmedProvision)
            && request
                .checkout
                .path
                .iter()
                .any(|p| p == "verifier-worktrees")
        {
            let stage = request.checkout.path.parent().ok_or_else(|| {
                AppError::new(
                    ErrorCode::InvalidArgument,
                    "Missing fixture checkout parent",
                )
            })?;
            assert!(
                stage.join("cleanup-pending.json").is_file(),
                "Git started before ownership was recorded"
            );
            IsolationModule
                .provision_card_worktree(process, request)
                .await?;
            return Err(arr_kernel_api::exec::unconfirmed_tree(AppError::new(
                ErrorCode::ProcessSpawnFailed,
                "Injected provision cleanup failure",
            )));
        }
        IsolationModule
            .provision_card_worktree(process, request)
            .await
    }

    async fn harvest_card_worktree(
        &self,
        process: &dyn ProcessLauncher,
        checkout: &CardCheckout,
    ) -> Result<CardHarvest, AppError> {
        IsolationModule
            .harvest_card_worktree(&SetModes(process, *self), checkout)
            .await
    }

    async fn merge_to_run(
        &self,
        process: &dyn ProcessLauncher,
        request: &RunMerge,
    ) -> Result<(), AppError> {
        IsolationModule.merge_to_run(process, request).await
    }

    async fn discard_or_retain(
        &self,
        process: &dyn ProcessLauncher,
        checkout: &CardCheckout,
        retain: bool,
    ) -> Result<(), AppError> {
        IsolationModule
            .discard_or_retain(process, checkout, retain)
            .await
    }

    async fn reconcile_orphans(
        &self,
        process: &dyn ProcessLauncher,
        request: &OrphanScan,
    ) -> Result<Vec<PathBuf>, AppError> {
        IsolationModule.reconcile_orphans(process, request).await
    }
}

struct SetModes<'a>(&'a dyn ProcessLauncher, HarvestModes);

impl SetModes<'_> {
    async fn git(&self, base: &SpawnSpec, args: &[&str]) -> Result<Vec<u8>, AppError> {
        let mut spec = SpawnSpec::new(base.program.clone(), base.cwd.clone(), base.env.clone());
        spec.args
            .extend_from_slice(&base.args[..base.args.len() - 1]);
        spec.args.extend(args.iter().copied().map(Into::into));
        let mut child = self.0.spawn(spec).await?;
        let mut stdout = Vec::new();
        if let Some(mut lines) = child.lines() {
            while let Some(line) = lines.recv().await {
                let line = line?;
                if line.stream == arr_kernel::ipc::dto::TranscriptStream::Stdout {
                    stdout.extend(line.bytes);
                }
            }
        }
        if child.wait().await?.code != Some(0) {
            return Err(AppError::new(
                ErrorCode::SandboxViolation,
                "Could not set fixture Git modes",
            ));
        }
        Ok(stdout)
    }
}

#[async_trait]
impl ProcessLauncher for SetModes<'_> {
    fn resolve_program(&self, program: &Path) -> Result<(PathBuf, ProgramKind), AppError> {
        self.0.resolve_program(program)
    }

    async fn spawn(&self, spec: SpawnSpec) -> Result<Box<dyn ProcessHandle>, AppError> {
        if spec.args.last().is_some_and(|arg| arg == "write-tree") {
            // Inject Git mode bits into the trusted scratch index, including on
            // Windows where checkout permissions cannot express executable bits.
            if !spec.env.set.contains_key("GIT_INDEX_FILE") {
                return Err(AppError::new(
                    ErrorCode::SandboxViolation,
                    "Mode fixture requires a scratch index",
                ));
            }
            match self.1 {
                #[cfg(feature = "mod-gates")]
                HarvestModes::UnconfirmedProvision => (),
                HarvestModes::Executable => {
                    self.git(
                        &spec,
                        &["update-index", "--chmod=+x", "--", "new.sh", "source.txt"],
                    )
                    .await?;
                }
                #[cfg(feature = "mod-gates")]
                HarvestModes::Symlink => {
                    let oid = self
                        .git(&spec, &["rev-parse", "--verify", ":local-link"])
                        .await?;
                    let oid = String::from_utf8_lossy(&oid);
                    self.git(
                        &spec,
                        &[
                            "update-index",
                            "--cacheinfo",
                            &format!("120000,{},local-link", oid.trim_end()),
                        ],
                    )
                    .await?;
                }
            }
        }
        self.0.spawn(spec).await
    }

    fn open_pipes(&self, spec: PipeSpec) -> Result<ProcessPipes, AppError> {
        self.0.open_pipes(spec)
    }
}
