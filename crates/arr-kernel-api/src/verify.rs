//! Verification contracts. The kernel owns snapshot trust and card state.

use std::{collections::HashSet, path::PathBuf, time::Duration};

use arr_types::runner::contract::EnvPlan;
use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::{
    exec::{validate_verifier_argv, ProcessLauncher},
    isolation::Hydrate,
    AppError, CapabilityId, ErrorCode,
};

pub const CAP_VERIFIER: CapabilityId = "gates.verifier";
pub const VERIFY_CONFIG_PATH: &str = ".kordox/verify.toml";
pub const MAX_VERIFY_CONFIG_BYTES: usize = 65_536;
pub const MAX_VERIFY_EXCERPT_BYTES: usize = 16_384;

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum VerifyMode {
    #[default]
    Required,
    Advisory,
    Skip,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum VerifyLevel {
    Fmt,
    Lint,
    Unit,
    Integration,
    Custom,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct VerifyProfileSpec {
    pub version: u32,
    #[serde(default)]
    pub defaults: VerifyDefaultsSpec,
    #[serde(default, rename = "check")]
    pub checks: Vec<VerifyCheckSpec>,
    #[serde(default)]
    pub worktree: WorktreeVerifyPolicy,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default, deny_unknown_fields)]
pub struct VerifyDefaultsSpec {
    pub mode: VerifyMode,
    /// Zero means unlimited, subject to the run budget.
    pub self_heal_max: u32,
    pub timeout_secs: u32,
    pub env_passthrough: Vec<String>,
}

impl Default for VerifyDefaultsSpec {
    fn default() -> Self {
        Self {
            mode: VerifyMode::Required,
            self_heal_max: 3,
            timeout_secs: 900,
            env_passthrough: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct VerifyCheckSpec {
    pub id: String,
    pub level: VerifyLevel,
    /// Executable followed by its literal arguments, never a shell command string.
    pub run: Vec<String>,
    pub timeout_secs: Option<u32>,
    #[serde(default)]
    pub when_changed: Vec<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default, deny_unknown_fields)]
pub struct WorktreeVerifyPolicy {
    pub hydrate: Hydrate,
    pub allow_repo_hooks: bool,
}

impl VerifyProfileSpec {
    pub fn validate_fields(&self) -> Result<(), AppError> {
        let invalid = |message| AppError::new(ErrorCode::ConfigInvalid, message);
        if self.version != 1 {
            return Err(invalid("Unsupported verify.toml version"));
        }
        if self.checks.is_empty() && self.defaults.mode != VerifyMode::Skip {
            return Err(invalid(
                "Verification requires at least one check unless mode is skip",
            ));
        }
        if self.defaults.timeout_secs == 0 {
            return Err(invalid("Verification timeout_secs must be positive"));
        }
        let mut env = HashSet::new();
        for name in &self.defaults.env_passthrough {
            if !name.starts_with(|ch: char| ch.is_ascii_alphabetic() || ch == '_')
                || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                || !env.insert(name.to_ascii_uppercase())
            {
                return Err(invalid("Invalid or duplicate env_passthrough name"));
            }
        }
        let mut ids = HashSet::new();
        for check in &self.checks {
            if !valid_check_id(&check.id) || !ids.insert(&check.id) {
                return Err(invalid("Invalid or duplicate verification check ID"));
            }
            validate_verifier_argv(&check.run)?;
            if check.timeout_secs == Some(0) {
                return Err(invalid("Verification timeout_secs must be positive"));
            }
            if check.when_changed.iter().any(|glob| {
                !valid_changed_path(glob) || glob.starts_with(['!', '#']) || glob.trim() != glob
            }) {
                return Err(invalid("Invalid when_changed path or glob"));
            }
        }
        Ok(())
    }
}

pub fn valid_check_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

pub fn valid_changed_path(path: &str) -> bool {
    !path.contains(['\\', ':'])
        && !path.chars().any(char::is_control)
        && path.split('/').all(|part| !matches!(part, "" | "." | ".."))
}

#[derive(Clone, Debug)]
pub struct VerifyRunRequest {
    pub task_card_id: String,
    pub attempt: u32,
    pub round: u32,
    pub worktree: PathBuf,
    pub profile_id: String,
    /// Parsed from the trusted run snapshot, never from the card worktree.
    pub profile: VerifyProfileSpec,
    pub mode: VerifyMode,
    /// Repository-relative paths with `/` separators.
    pub changed_files: Vec<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum VerifyCheckStatus {
    Running,
    Passed,
    Failed,
    TimedOut,
    Skipped,
    Errored,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifyCheckOutcome {
    pub status: VerifyCheckStatus,
    pub exit_code: Option<i32>,
}

#[derive(Debug)]
pub enum VerifyError {
    /// No process was started, or its process tree was successfully stopped.
    Cancelled,
    /// The check failed, but there is no outstanding process tree.
    Check(AppError),
    /// Cleanup is unconfirmed, regardless of the underlying error code.
    Cleanup(AppError),
}

impl From<AppError> for VerifyError {
    fn from(error: AppError) -> Self {
        if crate::exec::tree_unconfirmed(&error) {
            Self::Cleanup(error)
        } else {
            Self::Check(error)
        }
    }
}

impl VerifyError {
    pub fn cleanup_receipt(&self) -> Result<(), AppError> {
        match self {
            Self::Check(_) | Self::Cancelled => Ok(()),
            Self::Cleanup(error) => Err(crate::exec::unconfirmed_tree(error.clone())),
        }
    }
}

impl From<VerifyError> for AppError {
    fn from(error: VerifyError) -> Self {
        match error {
            VerifyError::Cancelled => {
                AppError::new(ErrorCode::CancelledByUser, "Verification was cancelled")
            }
            VerifyError::Check(error) => error,
            VerifyError::Cleanup(error) => crate::exec::unconfirmed_tree(error),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UntrustedVerifyLog {
    /// Bounded, redacted and wrapped for prompt use, including affected files.
    pub excerpt: String,
    pub truncated: bool,
}

#[async_trait]
pub trait VerifierProvider: Send + Sync {
    fn parse_profile(&self, config_toml: &str) -> Result<VerifyProfileSpec, AppError>;

    /// Use only the supplied trusted snapshot and launch checks without a shell.
    async fn run_check(
        &self,
        process: &dyn ProcessLauncher,
        request: VerifyInvocation<'_>,
        log: &mut VerifyLogSink<'_>,
    ) -> Result<VerifyCheckOutcome, AppError>;

    /// A legacy provider cannot distinguish a failed tree wait from cancellation.
    /// Do not let an undifferentiated error authorize a replacement attempt.
    async fn run_check_with_cleanup(
        &self,
        process: &dyn ProcessLauncher,
        request: VerifyInvocation<'_>,
        log: &mut VerifyLogSink<'_>,
    ) -> Result<VerifyCheckOutcome, VerifyError> {
        self.run_check(process, request, log)
            .await
            .map_err(VerifyError::Cleanup)
    }
}

pub type VerifyLogSink<'a> =
    dyn FnMut(arr_types::runner::contract::RawLine) -> Result<(), AppError> + Send + 'a;

pub struct VerifyInvocation<'a> {
    pub check: &'a VerifyCheckSpec,
    pub worktree: &'a std::path::Path,
    pub env: EnvPlan,
    pub timeout: Duration,
    /// Cancel the check and wait for its process tree to exit before returning.
    pub cancel: &'a mut tokio::sync::watch::Receiver<bool>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleanup_acknowledges_preflight_failure_but_not_unconfirmed_cancellation() {
        let preflight =
            VerifyError::Check(AppError::new(ErrorCode::ExecutableNotFound, "not launched"));
        assert!(preflight.cleanup_receipt().is_ok());
        let failure = VerifyError::Cleanup(AppError::new(
            ErrorCode::CancelledByUser,
            "legacy cancellation",
        ));
        let Err(ack) = failure.cleanup_receipt() else {
            panic!("unconfirmed cancellation produced a cleanup receipt");
        };
        let caller = AppError::from(failure);
        for error in [ack, caller] {
            assert!(matches!(error.code, ErrorCode::ProcessSpawnFailed));
            assert!(matches!(VerifyError::from(error), VerifyError::Cleanup(_)));
        }
    }
}
