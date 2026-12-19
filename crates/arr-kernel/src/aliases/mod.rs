pub mod args;
pub mod model;
mod neutral;
pub mod resolve;
pub mod validate;
mod watch;

pub(crate) use watch::embedded_config;
pub use watch::ModelAliasRegistry;
