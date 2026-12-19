#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

//! Shared contracts for the kernel and its modules. No runtime or storage implementation.

/// Kernel contract version, independent of the Cargo package version.
pub const API_VERSION: &str = "0.3.0";
pub const API_REQ: &str = "^0.3";

pub mod bus;
pub mod companion;
pub mod context;
pub mod contracts;
pub mod exec;
pub mod guard;
pub mod hook;
pub mod isolation;
pub mod memory;
pub mod module;
pub mod sandbox;
pub mod verify;

pub use arr_types::error::{AppError, ErrorCode};
pub use bus::{
    CommandBus, CommandHandler, Envelope, EventBus, EventStream, EventSubscriber, KernelEvent,
    TopicPattern, TxScope,
};
pub use context::{ContextAssembler, ContextBundleProvider, ContextServices};
pub use guard::{
    ActorContext, ActorKind, ApprovalGuard, AuditOutcome, Authorization, Channel, CompanionFactors,
    ConfirmCodePair, ConfirmGate, ConfirmReason, DispatchClaim, GrantSet, GuardedAction,
    SessionEvidence, TestOnly, Tier, VerifiedCompanion, WebAuthnEvidence, COMPANION_ADMIN,
    SELF_SCOPED,
};
pub use hook::{DecisionSpec, Hook, HookCtx, HookOutcome, HookPoint};
pub use module::{
    CapabilityId, CapabilityLookup, KernelModule, ModuleContext, ModuleManifest, Registrar, Service,
};
pub use verify::VerifierProvider;

#[cfg(test)]
mod tests {
    use std::{error::Error, process::Command};

    use serde::Deserialize;

    #[test]
    fn kernel_api_dep_whitelist() -> Result<(), Box<dyn Error>> {
        #[derive(Deserialize)]
        struct Metadata {
            packages: Vec<Package>,
        }

        #[derive(Deserialize)]
        struct Package {
            name: String,
            dependencies: Vec<Dependency>,
        }

        #[derive(Deserialize)]
        struct Dependency {
            name: String,
            uses_default_features: bool,
            features: Vec<String>,
        }

        let output = Command::new(env!("CARGO"))
            .args(["metadata", "--no-deps", "--format-version", "1", "--locked"])
            .current_dir(env!("CARGO_MANIFEST_DIR"))
            .output()?;
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let metadata: Metadata = serde_json::from_slice(&output.stdout)?;
        let api = metadata
            .packages
            .into_iter()
            .find(|p| p.name == "arr-kernel-api")
            .ok_or("arr-kernel-api is not a workspace member")?;
        for dep in api.dependencies {
            assert!(
                matches!(
                    dep.name.as_str(),
                    "arr-types"
                        | "async-trait"
                        | "dunce"
                        | "serde"
                        | "serde_json"
                        | "tokio"
                        | "tracing"
                        | "which"
                ),
                "unexpected L1 dependency: {}",
                dep.name
            );
            if dep.name == "tokio" {
                assert!(!dep.uses_default_features);
                assert!(dep.features.iter().all(|feature| feature == "sync"));
            }
        }
        Ok(())
    }
}
