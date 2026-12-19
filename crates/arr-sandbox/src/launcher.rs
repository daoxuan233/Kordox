use crate::{
    denied, effective_caps, provider::validate_binding, FsStrength, PreparedSandbox,
    SandboxProvider, SandboxTicket,
};
use arr_kernel_api::{
    exec::{
        program_kind, validate_launch_path, validate_verifier_argv, validate_verifier_program,
        PipeSpec, ProcessControl, ProcessHandle, ProcessLauncher, ProcessPipes, SpawnSpec,
    },
    AppError, ErrorCode,
};
use arr_types::execution::{ExitInfo, ProgramKind, RawLine};
use async_trait::async_trait;
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

struct Admission {
    provider: Arc<dyn SandboxProvider>,
    prepared: PreparedSandbox,
    ticket: SandboxTicket,
    _home: Option<tempfile::TempDir>,
}

type PrepareHome = dyn Fn(&Path, &str) -> Result<(crate::SandboxPolicy, tempfile::TempDir), AppError>
    + Send
    + Sync;

/// One verifier attempt. No ambient or global "current ticket" across tasks.
pub struct SandboxedLauncher {
    inner: Arc<dyn ProcessLauncher>,
    admission: Option<Arc<Admission>>,
    host: Option<(Arc<dyn SandboxProvider>, Box<PrepareHome>)>,
}

impl SandboxedLauncher {
    pub fn new(inner: Arc<dyn ProcessLauncher>) -> Self {
        Self {
            inner,
            admission: None,
            host: None,
        }
    }

    /// A long-lived host launcher must never reuse another check's HOME or grant.
    pub fn with_host(
        mut self,
        provider: Arc<dyn SandboxProvider>,
        policy: impl Fn(&Path, &str) -> Result<(crate::SandboxPolicy, tempfile::TempDir), AppError>
            + Send
            + Sync
            + 'static,
    ) -> Self {
        self.host = Some((provider, Box::new(policy)));
        self
    }

    pub fn with_admission(
        mut self,
        provider: Arc<dyn SandboxProvider>,
        prepared: PreparedSandbox,
        ticket: SandboxTicket,
    ) -> Self {
        self.admission = Some(Arc::new(Admission {
            _home: None,
            provider,
            prepared,
            ticket,
        }));
        self
    }
}

pub(crate) fn invocation_name(spec: &SpawnSpec) -> Result<(), AppError> {
    if let Some(name) = &spec.verifier_argv0 {
        if !spec.verify_direct
            || Path::new(name).file_name() != Some(name.as_os_str())
            || name.as_encoded_bytes().contains(&b'\\')
            || name
                .to_str()
                .is_none_or(|arg| validate_verifier_argv(&[arg.to_owned()]).is_err())
        {
            return Err(AppError::new(
                ErrorCode::UnsafeArgument,
                "Invalid verifier invocation name",
            ));
        }
    }
    Ok(())
}

fn program_text(path: &Path) -> Result<&str, AppError> {
    let text = path
        .to_str()
        .ok_or_else(|| denied("Invalid executable path encoding"))?;
    if cfg!(windows) {
        Ok(text.strip_prefix(r"\\?\").unwrap_or(text))
    } else {
        Ok(text)
    }
}

pub(crate) fn validate_direct(spec: &SpawnSpec) -> Result<(), AppError> {
    let kind = program_kind(&spec.program);
    validate_launch_path(&spec.program, kind)?;
    validate_verifier_program(&spec.program, kind)?;
    let program = program_text(&spec.program)?;
    let mut argv = vec![program.to_owned()];
    for arg in &spec.args {
        let arg = arg.to_str().ok_or_else(|| {
            AppError::new(
                ErrorCode::ConfigInvalid,
                "Invalid verification argv encoding",
            )
        })?;
        argv.push(arg.to_owned());
    }
    validate_verifier_argv(&argv)?;

    // The inner launcher will see the carrier, not this program. Check the
    // original resolution and deny list before either can be obscured.
    let canonical = spec
        .program
        .canonicalize()
        .map_err(|_| denied("Verification executable is unavailable"))?;
    if Path::new(program_text(&canonical)?) != Path::new(program) {
        return Err(denied("Verification executable changed before launch"));
    }
    check_forbidden(spec, &canonical)
}

pub(crate) fn check_forbidden(spec: &SpawnSpec, canonical: &Path) -> Result<(), AppError> {
    for path in &spec.deny_programs {
        let other = path
            .canonicalize()
            .map_err(|_| denied("Cannot verify forbidden executable"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let identity = |path: &Path| {
                path.metadata()
                    .map(|meta| (meta.dev(), meta.ino()))
                    .map_err(|_| denied("Cannot identify executable"))
            };
            if identity(&other)? == identity(canonical)? {
                return Err(denied("Local execution of this program is forbidden"));
            }
        }
        if other == canonical
            || (cfg!(windows)
                && other
                    .to_string_lossy()
                    .eq_ignore_ascii_case(&canonical.to_string_lossy()))
        {
            return Err(denied("Local execution of this program is forbidden"));
        }
    }
    Ok(())
}

#[async_trait]
impl ProcessLauncher for SandboxedLauncher {
    fn resolve_program(&self, program: &Path) -> Result<(PathBuf, ProgramKind), AppError> {
        self.inner.resolve_program(program)
    }

    async fn spawn(&self, mut spec: SpawnSpec) -> Result<Box<dyn ProcessHandle>, AppError> {
        invocation_name(&spec)?;
        if spec.verify_direct {
            validate_direct(&spec)?;
        } else if self.host.is_some() {
            return Err(denied("Verifier requires a direct launch"));
        } else if self.admission.is_none() {
            return self.inner.spawn(spec).await;
        }
        let admission = if let Some((provider, policy)) = &self.host {
            // Both normal checks and reproductions use this boundary. A project
            // passthrough declaration cannot give either one host credentials.
            spec.env.inherit = false;
            spec.env.set.retain(|name, _| {
                !arr_types::redact::sensitive_env_name(name)
                    && !name.eq_ignore_ascii_case("SSH_AUTH_SOCK")
                    && !name.eq_ignore_ascii_case("SSH_AGENT_PID")
                    && !name.eq_ignore_ascii_case("GIT_ASKPASS")
            });
            let attempt = tempfile::Builder::new()
                .prefix("verify-")
                .tempdir()
                .map_err(|_| denied("Cannot allocate verifier attempt"))?;
            let name = attempt
                .path()
                .file_name()
                .and_then(|s| s.to_str())
                .ok_or_else(|| denied("Invalid verifier attempt"))?;
            let (policy, home) = policy(&spec.cwd, name)?;
            if policy.home != home.path()
                || policy.state_dir.is_some()
                || policy.min_fs < FsStrength::Standard
                || !crate::satisfies(&provider.caps(), &policy)
            {
                return Err(denied("Verifier isolation unavailable"));
            }
            let prepared = provider.prepare(&policy, name).await?;
            if prepared.ticket().attempt != name {
                return Err(denied("Wrong verifier attempt"));
            }
            Arc::new(Admission {
                provider: provider.clone(),
                ticket: prepared.ticket().clone(),
                prepared,
                _home: Some(home),
            })
        } else {
            self.admission
                .clone()
                .ok_or_else(|| denied("Missing verifier sandbox admission"))?
        };
        let caps = effective_caps(Some(admission.provider.as_ref()));
        if admission.ticket.fs < FsStrength::Standard {
            return Err(denied("Verification requires OS isolation"));
        }
        validate_binding(&caps, &admission.prepared, &admission.ticket)?;
        let wrapped = admission
            .provider
            .wrap(spec, &admission.prepared, &admission.ticket)?;
        let inner = self.inner.spawn(wrapped).await?;
        Ok(Box::new(AdmittedProcess {
            inner,
            _admission: admission,
        }))
    }

    fn open_pipes(&self, spec: PipeSpec) -> Result<ProcessPipes, AppError> {
        self.inner.open_pipes(spec)
    }
}

// Keep the profile and proxy alive even when a per-attempt launcher is dropped.
struct AdmittedProcess {
    inner: Box<dyn ProcessHandle>,
    _admission: Arc<Admission>,
}

#[async_trait]
impl ProcessHandle for AdmittedProcess {
    fn lines(&mut self) -> Option<tokio::sync::mpsc::Receiver<Result<RawLine, AppError>>> {
        self.inner.lines()
    }

    fn cancel_handle(&self) -> Arc<dyn ProcessControl> {
        self.inner.cancel_handle()
    }

    async fn wait(&mut self) -> Result<ExitInfo, AppError> {
        self.inner.wait().await
    }

    async fn kill_tree(&mut self) -> Result<(), AppError> {
        self.inner.kill_tree().await
    }
}
