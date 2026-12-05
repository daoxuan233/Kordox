pub mod contract;
pub mod local_cli;
pub mod probe;

pub use arr_drivers::runner::{parsers, supervisor};

use self::contract::{AgentEventStream, AgentInvokeRequest, RunnerKind, RunnerSet};
use crate::{
    error::{AppError, ErrorCode},
    policy::{local_anthropic_forbidden, PolicyEngine},
    storage::Storage,
};
use std::sync::Arc;

pub fn local_only() -> RunnerSet {
    RunnerSet::with_local(Arc::new(local_cli::LocalTransport::headless()))
}

// The frozen AgentInvokeRequest has no policy field. Scope the L6 policy to
// this particular invoke future (not a global revision or a registry re-read).
tokio::task_local! {
    static DENY_PROGRAMS: Vec<std::path::PathBuf>;
    pub(crate) static REMOTE_SEED: Option<crate::sandbox::SandboxSeed>;
}

pub(crate) async fn invoke(
    runners: &RunnerSet,
    storage: &Storage,
    config: &crate::aliases::model::AliasConfig,
    mut req: AgentInvokeRequest,
) -> Result<AgentEventStream, AppError> {
    let policy = PolicyEngine::load(storage).await?;
    if req.resolved.runner == RunnerKind::Local {
        let resolved = &mut req.resolved;
        if !policy.allows_local_provider(&resolved.provider) {
            return Err(local_anthropic_forbidden());
        }
        if let Some(spec) = config.custom_driver_specs.get(&resolved.executable) {
            let current = storage.get_custom_driver(&spec.id).await?;
            if current.is_none_or(|driver| !driver.enabled || driver.spec != *spec) {
                return Err(AppError::new(
                    ErrorCode::ExecutableDisabled,
                    "Custom driver changed before dispatch",
                ));
            }
            policy.check_program(
                config,
                std::path::Path::new(&spec.command),
                &resolved.program,
            )?;
        }
        let allowlist = policy
            .profile()
            .passthrough_allowlist
            .get(&resolved.executable)
            .map_or(&[][..], Vec::as_slice);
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
    DENY_PROGRAMS
        .scope(
            policy.denied_programs(config),
            runners.get(&req.resolved.runner)?.invoke(req),
        )
        .await
}
