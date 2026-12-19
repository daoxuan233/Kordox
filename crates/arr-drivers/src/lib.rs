#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]
pub use arr_types::{error, types};
pub mod clock;
pub mod module;
pub mod runner;
pub use module::DriversModule;
mod ipc {
    pub use arr_types::types as dto;
}
pub mod catalog;
pub mod drivers;
pub mod environment;
pub mod guard;
pub mod template;

#[cfg(test)]
#[path = "../../../tools/test_support/mod.rs"]
mod test_support;
