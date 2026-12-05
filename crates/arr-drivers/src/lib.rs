#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]
pub use arr_cnp::{error, types};
pub mod clock;
pub mod runner;
mod ipc {
    pub use arr_cnp::types as dto;
}
pub mod catalog;
pub mod drivers;
pub mod environment;
pub mod guard;
pub mod template;

#[cfg(test)]
#[path = "../../../tools/test_support/mod.rs"]
mod test_support;
