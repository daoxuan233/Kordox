#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]
pub mod crypto;
pub mod error;
pub mod execution;
pub mod ids;
pub mod node;
pub mod redact;
pub mod rpc;
pub use rpc::{CnpError, CnpNotification, CnpRequest, CnpResponse, PluginManifest};
pub mod types;

use serde::{Deserialize, Serialize};
use std::{borrow::Cow, fmt};
use ts_rs::TS;

/// Stable transport ID shared by persisted runs and transport plugins.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, TS)]
#[ts(type = "string")]
pub struct RunnerKind(Cow<'static, str>);

impl<'de> Deserialize<'de> for RunnerKind {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        String::deserialize(deserializer).map(Self::from)
    }
}

pub type TransportKind = RunnerKind;

#[allow(non_upper_case_globals)]
impl RunnerKind {
    pub const Local: Self = Self(Cow::Borrowed("local"));
    pub const MacBridge: Self = Self(Cow::Borrowed("mac-bridge"));

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl From<&str> for RunnerKind {
    fn from(id: &str) -> Self {
        Self(Cow::Owned(id.to_owned()))
    }
}
impl From<String> for RunnerKind {
    fn from(id: String) -> Self {
        Self(Cow::Owned(id))
    }
}
impl AsRef<str> for RunnerKind {
    fn as_ref(&self) -> &str {
        self.as_str()
    }
}
impl fmt::Display for RunnerKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}
