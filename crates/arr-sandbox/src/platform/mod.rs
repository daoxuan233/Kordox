//! Only the short-lived carrier may change namespaces or restrict itself.
//! Admission has two boundaries: wrap checks the host registry, then the
//! carrier checks the bound marker at startup and again just before exec.
//! Revocation is not atomic with exec and does not stop a running process.
#[cfg(target_os = "linux")]
mod linux;
mod live;
#[cfg(target_os = "macos")]
mod macos;
mod paths;
mod wire;

#[cfg(target_os = "linux")]
use linux as backend;
#[cfg(target_os = "macos")]
use macos as backend;

use crate::{
    bind_profile, denied,
    environment::{env_plan, InheritedEnv},
    provider::{validate_binding, weak},
    satisfies, PreparedSandbox, SandboxCaps, SandboxPolicy, SandboxProvider, SandboxTicket,
};
use arr_kernel_api::{exec::SpawnSpec, AppError};
use async_trait::async_trait;
use live::ActiveSpans;
use std::{
    fs, io,
    net::SocketAddr,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::ExitCode,
    sync::Arc,
};
use tempfile::{Builder, TempDir};

pub struct HostSandbox {
    cached: std::sync::Mutex<Option<(SandboxCaps, Arc<paths::Identity>)>>,
    carrier: PathBuf,
    spans: Arc<ActiveSpans>,
    on_denied: Arc<dyn Fn(crate::proxy::Denial) + Send + Sync>,
}

impl Default for HostSandbox {
    fn default() -> Self {
        // Never search PATH, the workspace or the target's working directory.
        #[cfg(target_os = "macos")]
        let path = std::env::current_exe()
            .map(|exe| exe.with_file_name("kordox-seatbelt"))
            .unwrap_or_default();
        #[cfg(target_os = "linux")]
        let path = PathBuf::new();
        Self::new(path)
    }
}

impl HostSandbox {
    /// Inject the absolute, trusted installation path, not a project setting.
    pub fn new(carrier: impl Into<PathBuf>) -> Self {
        Self {
            cached: std::sync::Mutex::new(None),
            carrier: carrier.into(),
            spans: Arc::default(),
            on_denied: Arc::new(
                |event| tracing::warn!(reason = ?event.reason, "Sandbox CONNECT denied"),
            ),
        }
    }

    pub fn with_denial_handler(
        mut self,
        handler: impl Fn(crate::proxy::Denial) + Send + Sync + 'static,
    ) -> Self {
        self.on_denied = Arc::new(handler);
        self
    }

    /// Stop admitting new launches from this span, not a later replacement.
    pub fn retire(&self, ticket: &SandboxTicket) {
        self.spans.retire(ticket);
    }

    fn probe(
        &self,
        expected: Option<&paths::Identity>,
    ) -> Result<(SandboxCaps, Arc<paths::Identity>), AppError> {
        let (identity, _file) = paths::inspect_executable(&self.carrier)?;
        if expected.is_some_and(|saved| *saved != identity) {
            return Err(denied("Sandbox carrier changed"));
        }
        let mut cached = self
            .cached
            .lock()
            .map_err(|_| denied("Sandbox probe unavailable"))?;
        if let Some((caps, pinned)) = &*cached {
            if **pinned != identity {
                return Err(denied("Sandbox carrier changed after self-test"));
            }
            return Ok((*caps, pinned.clone()));
        }
        let caps = backend::probe(&self.carrier)?;
        let identity = Arc::new(identity);
        *cached = Some((caps, identity.clone()));
        Ok((caps, identity))
    }
}

fn private_dir() -> io::Result<TempDir> {
    Builder::new()
        .prefix("kdx-")
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir_in(Path::new("/tmp").canonicalize()?)
}

struct Span {
    spans: Arc<ActiveSpans>,
    ticket: SandboxTicket,
    carrier: Arc<paths::Identity>,
    resources: backend::Resources,
    endpoint: Option<SocketAddr>,
    _directory: TempDir,
}

impl Drop for Span {
    fn drop(&mut self) {
        self.spans.retire(&self.ticket);
    }
}

#[async_trait]
impl SandboxProvider for HostSandbox {
    fn caps(&self) -> SandboxCaps {
        if let Ok(cache) = self.cached.lock() {
            if let Some((caps, _)) = &*cache {
                return *caps;
            }
        }
        self.probe(None)
            .map(|(caps, _)| caps)
            .unwrap_or_else(|err| {
                tracing::warn!(reason = %err.message, "Host sandbox unavailable");
                weak()
            })
    }

    async fn prepare(
        &self,
        policy: &SandboxPolicy,
        attempt: &str,
    ) -> Result<PreparedSandbox, AppError> {
        let policy = &paths::normalize_policy(policy)?;
        let (mut caps, mut carrier) = self.probe(None)?;
        if !satisfies(&caps, policy) {
            *self
                .cached
                .lock()
                .map_err(|_| denied("Sandbox probe unavailable"))? = None;
            (caps, carrier) = self.probe(Some(&carrier))?;
        }
        if !satisfies(&caps, policy) {
            return Err(denied("SANDBOX_UNAVAILABLE: insufficient host isolation"));
        }
        paths::validate(policy, &self.carrier)?;
        paths::protect_host(policy)?;
        let directory = private_dir().map_err(|_| denied("Cannot create sandbox resources"))?;
        if policy
            .write_roots
            .iter()
            .any(|p| paths::overlaps(directory.path(), p))
        {
            return Err(denied("Sandbox resources must be outside writable roots"));
        }
        use ring::rand::{SecureRandom, SystemRandom};
        let mut nonce = [0u8; 32];
        SystemRandom::new()
            .fill(&mut nonce)
            .map_err(|_| denied("Cannot generate sandbox nonce"))?;
        let nonce = hex::encode(nonce);
        let setup = backend::prepare(self, policy, &caps, directory.path(), &nonce);
        #[cfg(target_os = "macos")]
        let setup = setup.await;
        let (profile, resources, endpoint) = setup?;
        let prepared = bind_profile(&caps, policy, attempt, &nonce, profile)?;
        let ticket = prepared.ticket().clone();
        self.spans.register(&ticket, directory.path())?;
        Ok(prepared.with_resource(Span {
            spans: self.spans.clone(),
            ticket,
            carrier,
            resources,
            endpoint,
            _directory: directory,
        }))
    }

    fn wrap(
        &self,
        mut spec: SpawnSpec,
        prepared: &PreparedSandbox,
        ticket: &SandboxTicket,
    ) -> Result<SpawnSpec, AppError> {
        prepared.validate_ticket(ticket)?;
        let span = prepared
            .resource::<Span>()
            .filter(|span| Arc::ptr_eq(&span.spans, &self.spans) && &span.ticket == ticket)
            .ok_or_else(|| denied("Unregistered sandbox preparation"))?;
        let live = self.spans.check(ticket)?;
        let (caps, _) = self.probe(Some(&span.carrier))?;
        validate_binding(&caps, prepared, ticket)?;
        let policy = prepared.policy();
        if paths::normalize_policy(policy)? != *policy {
            return Err(denied("Sandbox paths changed"));
        }
        paths::validate(policy, &self.carrier)?;
        paths::protect_host(policy)?;
        let (identity, _target) = paths::target(&spec)?;
        // Only the explicit, already-granted overlay crosses the boundary.
        // In particular the carrier itself never inherits loader settings.
        let mut env_policy = policy.clone();
        if spec
            .env
            .set
            .get("HOME")
            .is_some_and(|p| Path::new(p) == policy.home)
        {
            env_policy.state_dir = None;
        }
        spec.env = env_plan(
            &env_policy,
            &spec.env,
            &Default::default(),
            &InheritedEnv::default(),
            None,
            span.endpoint,
        )?;
        let (wrapped, launch_sha256) = wire::encode(spec, identity, prepared, live)?;
        let mut wrapped = backend::wrap(wrapped, &self.carrier, &span.resources, prepared)?;
        wire::append_binding(&mut wrapped, ticket, &launch_sha256);
        // The attempt may have been retired during probing or file inspection.
        self.spans.check(ticket)?;
        Ok(wrapped)
    }
}

pub fn carrier_main() -> ExitCode {
    match backend::run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => {
            eprintln!("SANDBOX_UNAVAILABLE: enforcement or launch failed");
            ExitCode::from(125)
        }
    }
}
