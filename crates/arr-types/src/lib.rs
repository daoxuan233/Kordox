#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

pub mod catalog;
pub mod clock;
pub mod drivers;
pub mod environment;
pub mod error;
pub mod evidence;
pub mod execution;
pub mod guard;
pub mod harvest;
pub mod ids;
pub mod jcs;
pub mod redact;
pub mod runner;
pub mod seat;
pub use seat::*;
pub mod template;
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

    /// The retired ID still deserializes in saved runs, but cannot be registered.
    pub fn is_retired_id(id: &str) -> bool {
        id == "mac-bridge"
    }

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

pub fn valid_oid(value: &str) -> bool {
    matches!(value.len(), 40 | 64)
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
