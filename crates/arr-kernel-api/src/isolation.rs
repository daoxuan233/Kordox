//! Filesystem isolation contracts. The kernel owns policy, persistence and scheduling.
use std::path::PathBuf;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::{exec::ProcessLauncher, AppError, CapabilityId};

pub const CAP_ISOLATION: CapabilityId = "isolation.worktree";

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum IsolationMode {
    #[default]
    Worktree,
    Direct,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Hydrate {
    #[default]
    None,
    Reflink,
}

#[derive(Clone, Debug)]
pub struct CardCheckout {
    pub project: PathBuf,
    pub path: PathBuf,
    pub base_sha: String,
    pub harvest_ref: String,
    /// Present only in Direct mode. Never use the user's real Git index.
    pub shadow_index: Option<PathBuf>,
}

impl CardCheckout {
    pub fn shadow_ref(&self) -> Option<String> {
        self.shadow_index.as_ref()?;
        Some(format!(
            "refs/kordox/shadows/{}",
            self.harvest_ref.strip_prefix("refs/kordox/cards/")?
        ))
    }
}

pub struct ProvisionCard {
    pub checkout: CardCheckout,
    pub hydrate: Hydrate,
}

pub struct ProvisionedCard {
    pub base_sha: String,
    pub notice: Option<String>,
}

pub struct CardHarvest {
    pub sha: String,
    pub diff: Vec<u8>,
    pub name_status: Vec<u8>,
}

pub struct RunMerge {
    pub checkout: PathBuf,
    pub harvest_sha: String,
}

pub struct OrphanScan {
    pub project: PathBuf,
    pub managed_root: PathBuf,
    /// Paths in use or deliberately retained, including interrupted merges.
    pub keep: Vec<PathBuf>,
}

#[async_trait]
pub trait IsolationProvider: Send + Sync {
    async fn provision_card_worktree(
        &self,
        process: &dyn ProcessLauncher,
        request: &ProvisionCard,
    ) -> Result<ProvisionedCard, AppError>;
    async fn harvest_card_worktree(
        &self,
        process: &dyn ProcessLauncher,
        checkout: &CardCheckout,
    ) -> Result<CardHarvest, AppError>;
    async fn merge_to_run(
        &self,
        process: &dyn ProcessLauncher,
        request: &RunMerge,
    ) -> Result<(), AppError>;
    async fn discard_or_retain(
        &self,
        process: &dyn ProcessLauncher,
        checkout: &CardCheckout,
        retain: bool,
    ) -> Result<(), AppError>;
    async fn reconcile_orphans(
        &self,
        process: &dyn ProcessLauncher,
        request: &OrphanScan,
    ) -> Result<Vec<PathBuf>, AppError>;
}
