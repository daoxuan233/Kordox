#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]
pub use arr_types::clock;
pub use arr_types::{error, ids};
pub mod aliases;
pub mod approval;
pub mod companion;
pub mod config_v3;
pub mod devices;
pub mod drivers;
pub mod export;
pub use arr_types::guard;
pub mod ipc;
pub mod kernel;
pub mod orchestrator;
pub mod paths;
pub mod policy;
pub mod preflight;
pub mod pricing;
pub mod projects;
pub mod runner;
pub mod runs;
pub mod sandbox;
pub mod storage;
pub mod telemetry;
pub mod transport;
pub mod verification;

#[cfg(test)]
#[path = "../../../tools/test_support/mod.rs"]
mod test_support;
