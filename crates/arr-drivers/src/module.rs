use std::{
    collections::BTreeMap,
    io,
    path::{Path, PathBuf},
    pin::Pin,
    process::Stdio,
    sync::Arc,
    task::{Context, Poll},
};

use arr_kernel_api::{exec::*, AppError, ErrorCode, KernelModule, ModuleManifest, Registrar};
use arr_types::runner::{
    contract::{ExitInfo, ParserId, ProgramKind, RawLine},
    probe::ErrorHint,
};
use async_trait::async_trait;
use tokio::{
    io::{AsyncRead, ReadBuf},
    process::{Child, ChildStdout, Command},
    sync::mpsc,
};

use crate::runner::{
    parsers::ParserFactory,
    probe,
    supervisor::{CancelHandle, ProcessSupervisor, SupervisedChild},
};

pub struct DriversModule;

impl KernelModule for DriversModule {
    fn manifest(&self) -> ModuleManifest {
        ModuleManifest {
            id: "drivers",
            version: env!("CARGO_PKG_VERSION"),
            api: arr_kernel_api::API_REQ,
            provides: &[CAP_PROCESS, CAP_DRIVERS],
            requires: &[],
        }
    }
    fn register(&self, r: &mut dyn Registrar) -> Result<(), AppError> {
        let launcher: Arc<dyn ProcessLauncher> = Arc::new(ProcessSupervisor::new()?);
        let registry: Arc<dyn DriverRegistry> = Arc::new(DriversModule);
        r.provide_typed(CAP_PROCESS, Arc::new(launcher))?;
        r.provide_typed(CAP_DRIVERS, Arc::new(registry))
    }
}

#[async_trait]
impl DriverRegistry for DriversModule {
    fn launch_plan(&self, path: &Path, kind: ProgramKind) -> arr_types::execution::LaunchPlan {
        crate::runner::supervisor::launch_plan(path, kind)
    }

    fn drivers(&self) -> Result<BTreeMap<String, serde_json::Value>, AppError> {
        arr_types::catalog::builtin_drivers()
            .map_err(|_| AppError::new(ErrorCode::ConfigInvalid, "Invalid built-in driver catalog"))
    }
    fn parser(&self, id: ParserId) -> Box<dyn StreamParser> {
        id.create()
    }
    fn successful_reply(&self, id: ParserId, lines: &[RawLine]) -> bool {
        probe::successful_reply(id, lines)
    }
    async fn probe(
        &self,
        launcher: &dyn ProcessLauncher,
        mut spec: SpawnSpec,
        hints: &[ErrorHint],
    ) -> Result<Vec<RawLine>, AppError> {
        probe::validate_delivery(&mut spec)?;
        probe::collect_probe_output(launcher, spec, hints).await
    }
    async fn probe_caps(
        &self,
        launcher: &dyn ProcessLauncher,
        spec: SpawnSpec,
    ) -> Result<arr_types::ExeCaps, AppError> {
        probe::headless_edit(launcher, spec).await
    }
}

impl ProcessControl for CancelHandle {
    fn cancel(&self) {
        CancelHandle::cancel(self);
    }
}

#[async_trait]
impl ProcessHandle for SupervisedChild {
    fn lines(&mut self) -> Option<mpsc::Receiver<Result<RawLine, AppError>>> {
        SupervisedChild::lines(self)
    }
    fn cancel_handle(&self) -> Arc<dyn ProcessControl> {
        Arc::new(SupervisedChild::cancel_handle(self))
    }
    async fn wait(&mut self) -> Result<ExitInfo, AppError> {
        SupervisedChild::wait(self).await
    }
    async fn kill_tree(&mut self) -> Result<(), AppError> {
        SupervisedChild::kill_tree(self).await
    }
}

struct PipeReader {
    stdout: ChildStdout,
    _owner: Child,
}
impl AsyncRead for PipeReader {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stdout).poll_read(cx, buf)
    }
}

#[async_trait]
impl ProcessLauncher for ProcessSupervisor {
    fn resolve_program(&self, program: &Path) -> Result<(PathBuf, ProgramKind), AppError> {
        let (path, kind) = which_program(program).ok_or_else(|| {
            AppError::new(
                ErrorCode::ExecutableNotFound,
                "Could not resolve configured executable",
            )
        })?;
        if !matches!(
            crate::runner::supervisor::launch_plan(&path, kind),
            arr_types::execution::LaunchPlan::NodeScript { .. }
        ) {
            validate_launch_path(&path, kind)?;
        }
        Ok((path, kind))
    }
    async fn spawn(&self, spec: SpawnSpec) -> Result<Box<dyn ProcessHandle>, AppError> {
        Ok(Box::new(ProcessSupervisor::spawn(self, spec).await?))
    }
    fn open_pipes(&self, spec: PipeSpec) -> Result<ProcessPipes, AppError> {
        let failed = || {
            AppError::new(
                ErrorCode::ProcessSpawnFailed,
                "Could not open process pipes",
            )
        };
        let mut cmd = Command::new(spec.program);
        cmd.args(spec.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        if let Some(cwd) = spec.cwd {
            cmd.current_dir(cwd);
        }
        for key in spec.remove_env {
            cmd.env_remove(key);
        }
        cmd.envs(spec.set_env);
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000);
        let mut child = cmd.spawn().map_err(|_| failed())?;
        let stdin = child.stdin.take().ok_or_else(failed)?;
        let stdout = child.stdout.take().ok_or_else(failed)?;
        Ok(ProcessPipes {
            stdin: Box::new(stdin),
            stdout: Box::new(PipeReader {
                stdout,
                _owner: child,
            }),
        })
    }
}
