#![forbid(unsafe_code)]
#![deny(deprecated_safe_2024)]
#![deny(clippy::unwrap_used, clippy::expect_used)]

//! Host sandbox policy, process admission and CONNECT transport.
//! Environment redirection alone is never evidence of OS isolation.

pub mod contract;
pub mod environment;
#[cfg(any(test, target_os = "linux", target_os = "macos"))]
mod executable;
mod launcher;
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod platform;
mod provider;
pub mod proxy;

pub use contract::*;
pub use launcher::SandboxedLauncher;
pub use provider::{bind_profile, effective_caps, HostSandbox, PROBE_VERSION};

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[doc(hidden)]
pub use platform::carrier_main;

fn denied(reason: &'static str) -> arr_kernel_api::AppError {
    arr_kernel_api::AppError::new(arr_kernel_api::ErrorCode::SandboxViolation, reason)
}
