use crate::{
    denied, satisfies, FsStrength, NetEnforce, PreparedSandbox, SandboxCaps, SandboxKind,
    SandboxPolicy, SandboxProvider, SandboxTicket,
};
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
use arr_kernel_api::exec::SpawnSpec;
use arr_kernel_api::AppError;
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
use async_trait::async_trait;
use sha2::{Digest, Sha256};

/// Increment when the probe or the enforcement proof changes.
pub const PROBE_VERSION: u32 = 3;

pub(crate) fn weak() -> SandboxCaps {
    SandboxCaps {
        kind: if cfg!(windows) {
            SandboxKind::Windows
        } else {
            SandboxKind::Unavailable
        },
        fs: FsStrength::Weak,
        net: NetEnforce::None,
        local_sockets: false,
        landlock_abi: None,
        userns: false,
        probe_version: PROBE_VERSION,
    }
}

fn current_backend(caps: &SandboxCaps) -> bool {
    caps.probe_version == PROBE_VERSION
        && caps.fs >= FsStrength::Standard
        && caps.net >= NetEnforce::DenyAll
        && matches!(caps.kind, SandboxKind::Seatbelt | SandboxKind::Landlock)
}

/// A missing provider, failed probe or obsolete result cannot confer isolation.
pub fn effective_caps(provider: Option<&dyn SandboxProvider>) -> SandboxCaps {
    provider
        .map(SandboxProvider::caps)
        .filter(current_backend)
        .unwrap_or_else(weak)
}

pub(crate) fn policy_hash(policy: &SandboxPolicy) -> Result<String, AppError> {
    let bytes = serde_json::to_vec(policy).map_err(|_| denied("Cannot encode sandbox policy"))?;
    Ok(hex::encode(Sha256::digest(bytes)))
}

/// Freeze the exact bytes to be enforced. The provider supplies a fresh nonce
/// per preparation, not a nonce taken from an incoming launch request.
pub fn bind_profile(
    caps: &SandboxCaps,
    policy: &SandboxPolicy,
    attempt: &str,
    nonce: &str,
    profile: Vec<u8>,
) -> Result<PreparedSandbox, AppError> {
    if !current_backend(caps) || !satisfies(caps, policy) {
        return Err(denied("Sandbox policy cannot be enforced"));
    }
    let ticket = SandboxTicket {
        attempt: attempt.to_owned(),
        nonce: nonce.to_owned(),
        fs: caps.fs,
        net: policy.net.required(),
        policy_sha256: policy_hash(policy)?,
        profile_sha256: hex::encode(Sha256::digest(&profile)),
    };
    PreparedSandbox::new(policy.clone(), profile, ticket)
}

pub(crate) fn validate_binding(
    caps: &SandboxCaps,
    prepared: &PreparedSandbox,
    ticket: &SandboxTicket,
) -> Result<(), AppError> {
    prepared.validate_ticket(ticket)?;
    if !current_backend(caps)
        || !satisfies(caps, prepared.policy())
        || caps.fs < ticket.fs
        || policy_hash(prepared.policy())? != ticket.policy_sha256
        || hex::encode(Sha256::digest(prepared.profile())) != ticket.profile_sha256
    {
        return Err(denied("Sandbox capability or profile changed"));
    }
    Ok(())
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
pub use crate::platform::HostSandbox;

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
#[derive(Default)]
pub struct HostSandbox;

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
impl HostSandbox {
    pub fn retire(&self, _ticket: &SandboxTicket) {
        // This backend cannot create active spans.
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
#[async_trait]
impl SandboxProvider for HostSandbox {
    fn caps(&self) -> SandboxCaps {
        weak()
    }

    async fn prepare(
        &self,
        policy: &SandboxPolicy,
        _attempt: &str,
    ) -> Result<PreparedSandbox, AppError> {
        if !satisfies(&self.caps(), policy) {
            return Err(denied("SANDBOX_UNAVAILABLE: insufficient host isolation"));
        }
        Err(denied("No sandbox backend installed"))
    }

    fn wrap(
        &self,
        _spec: SpawnSpec,
        prepared: &PreparedSandbox,
        ticket: &SandboxTicket,
    ) -> Result<SpawnSpec, AppError> {
        validate_binding(&self.caps(), prepared, ticket)?;
        Err(denied("No sandbox backend installed"))
    }
}
