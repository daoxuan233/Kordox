pub mod contract;
pub mod local_cli;
pub mod probe;

pub use arr_kernel_api::exec::ExecServices;
pub use local_cli::OutputSchemaRef;
pub(crate) use local_cli::OUTPUT_SCHEMA;

use arr_kernel_api::sandbox::{
    FsStrength, NetEnforce, PreparedSandbox, SandboxCaps, SandboxKind, SandboxProvider,
    SandboxTicket,
};

pub(crate) fn denied() -> AppError {
    AppError::new(
        ErrorCode::SandboxViolation,
        "SandboxDenied: required isolation is unavailable",
    )
}

pub(crate) enum SandboxGrant {
    Native,
    Wrapped {
        host: Arc<dyn SandboxProvider>,
        prepared: Arc<PreparedSandbox>,
        ticket: SandboxTicket,
        prompt_index: Option<std::path::PathBuf>,
    },
    Weak {
        attempt: String,
        home: std::path::PathBuf,
    },
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Carrier {
    Native,
    Wrap,
    Denied,
}

fn builtin_wrap(id: &str) -> bool {
    arr_types::catalog::pinned_template(id, "sandbox-write")
        .is_some_and(|pin| pin.profile.carrier == Some(arr_types::catalog::Carrier::Wrap))
}

/// None means no write carrier is needed, not a verified Native sandbox.
/// Never bypass the host sandbox for custom or wrappable drivers.
pub(crate) fn readonly_carrier(
    config: &crate::aliases::model::AliasConfig,
    id: &str,
    device: &str,
) -> Option<Carrier> {
    if config.custom_driver_specs.contains_key(id)
        || matches!(
            config
                .caps(id, device)
                .and_then(|c| c.sandbox.declared.as_ref()),
            Some(arr_types::SandboxCap::Wrappable)
        )
    {
        Some(Carrier::Wrap)
    } else {
        None
    }
}

/// Classify a write carrier. Neither a declaration nor an edit proof verifies isolation.
pub(crate) fn carrier(
    config: &crate::aliases::model::AliasConfig,
    id: &str,
    device: &str,
) -> Carrier {
    if config.custom_driver_specs.contains_key(id) {
        return Carrier::Wrap;
    }
    let Some(caps) = config.caps(id, device) else {
        return Carrier::Denied;
    };
    if caps.sandboxed(device) {
        return Carrier::Native;
    }
    if !matches!(
        caps.sandbox.declared,
        Some(arr_types::SandboxCap::Wrappable)
    ) {
        return Carrier::Denied;
    }
    // The ledger only retains native isolation proofs. A pinned wrapper needs
    // a measured edit here and a separate OS sandbox ticket at dispatch.
    let builtin = builtin_wrap(id);
    if builtin && (!caps.can_edit(device) || caps.headless_edit.declared != Some(true)) {
        return Carrier::Denied;
    }
    if caps.sandbox.verified.as_ref().map_or(builtin, |p| {
        p.probe_version == arr_types::ExeCaps::PROBE_VERSION
            && if device == "local" {
                p.via == "probe:local"
            } else {
                p.via.strip_prefix("probe:remote:") == Some(device)
            }
    }) {
        Carrier::Wrap
    } else {
        Carrier::Denied
    }
}

pub(crate) fn cli_capable(caps: Option<SandboxCaps>) -> bool {
    caps.is_some_and(|c| {
        c.fs >= FsStrength::Standard
            && c.net == NetEnforce::ProxyOnly
            && match c.kind {
                SandboxKind::Seatbelt => true,
                SandboxKind::Landlock => {
                    c.landlock_abi >= Some(3) && c.userns && c.fs == FsStrength::Strong
                }
                _ => false,
            }
    })
}

use self::contract::{AgentEventStream, AgentInvokeRequest, RunnerKind, RunnerSet};
use crate::{
    error::{AppError, ErrorCode},
    policy::{PlacementContext, PlacementTarget, PolicyEngine},
    storage::Storage,
};
use std::sync::Arc;

pub fn local_only() -> RunnerSet {
    local_with_exec(ExecServices::default())
}

pub fn local_with_exec(exec: ExecServices) -> RunnerSet {
    RunnerSet::with_local(Arc::new(local_cli::LocalTransport::new(exec.clone()))).with_exec(exec)
}

tokio::task_local! {
    pub(crate) static SANDBOX_GRANT: std::cell::RefCell<Option<SandboxGrant>>;
    pub(crate) static REMOTE_SEED: Option<crate::sandbox::SeedGate>;
    // Only the kernel's provisioned card attempt can select an alternate local cwd.
    pub(crate) static CARD_CWD: Option<std::path::PathBuf>;
    pub(crate) static REMOTE_CONTEXT: Option<ContextDispatch>;
    pub(crate) static CLI_RESUME: Option<Vec<std::ffi::OsString>>;
}

#[doc(hidden)]
pub async fn invoke_readonly_for_test(
    token: arr_kernel_api::TestOnly,
    runner: &local_cli::LocalTransport,
    req: AgentInvokeRequest,
) -> Result<AgentEventStream, AppError> {
    use contract::{AgentRunner, RunProfile};
    if req.profile != RunProfile::ReadOnlyChat {
        return Err(denied());
    }
    // Only identical read/write argv need redirection in the capture-only fixture.
    if crate::aliases::args::pinned_write(&req.resolved) != Some(arr_types::catalog::Carrier::Wrap)
    {
        return runner.invoke_native_for_test(token, req).await;
    }
    let grant = SandboxGrant::Weak {
        attempt: req.span_id.clone(),
        home: req.cwd.clone(),
    };
    SANDBOX_GRANT
        .scope(std::cell::RefCell::new(Some(grant)), runner.invoke(req))
        .await
}

#[derive(Clone)]
pub(crate) struct ContextDispatch {
    pub run_id: String,
    pub manifest: arr_kernel_api::context::ContextManifest,
    pub provider: Arc<dyn arr_kernel_api::context::ContextBundleProvider>,
}

pub(crate) async fn invoke(
    runners: &RunnerSet,
    storage: &Storage,
    config: &crate::aliases::model::AliasConfig,
    mut req: AgentInvokeRequest,
    placement: &PlacementContext,
) -> Result<AgentEventStream, AppError> {
    let policy = PolicyEngine::load(storage).await?;
    let resolved = &mut req.resolved;
    let local = resolved.runner == RunnerKind::Local;
    // A queued invocation may have been resolved under a previous policy.
    placement
        .dispatch(
            storage,
            &policy,
            PlacementTarget::invocation(resolved),
            &req.span_id,
        )
        .await?;
    let runner = runners.get(&resolved.runner)?;
    if req.profile == contract::RunProfile::SandboxWrite && builtin_wrap(&resolved.executable) {
        // Neither a weak HOME redirect nor a missing host probe enforces a write profile.
        let host = if local {
            SANDBOX_GRANT
                .try_with(|g| match &*g.borrow() {
                    Some(SandboxGrant::Wrapped { host, .. }) => Some(host.caps()),
                    _ => None,
                })
                .ok()
                .flatten()
        } else {
            runner.cached_sandbox_caps(&resolved.node)
        };
        if !cli_capable(host) {
            return Err(denied());
        }
    }
    if local {
        if let Some(spec) = config.custom_driver_specs.get(&resolved.executable) {
            let current = storage.get_custom_driver(&spec.id).await?;
            if current.is_none_or(|driver| !driver.enabled || driver.spec != *spec) {
                return Err(AppError::new(
                    ErrorCode::ExecutableDisabled,
                    "Custom driver changed before dispatch",
                ));
            }
        }
        let allowlist = policy.passthrough_for(&resolved.executable);
        let strip = config.policies.env_strip.effective();
        // A queued span may have been resolved before a credential grant was revoked.
        let revoked = std::env::vars_os()
            .filter_map(|(name, _)| name.into_string().ok())
            .filter(|name| {
                strip.matches(name)
                    && !allowlist
                        .iter()
                        .any(|allowed| allowed.eq_ignore_ascii_case(name))
            });
        resolved.env.remove.extend(revoked);
    }
    runner.invoke(req).await
}
