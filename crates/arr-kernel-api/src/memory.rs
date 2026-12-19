//! Pure repository memory rules and the separate, host-owned hard-check boundary.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::{ActorKind, CapabilityId};

pub const CAP_MEMORY_RULES: CapabilityId = "memory.rules";
pub const CAP_MEMORY_HARD_CHECK: CapabilityId = "memory.hard_check";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DecisionFacts {
    pub project_id: String,
    pub run_id: String,
    pub decision_id: String,
    pub kind: String,
    pub choice: String,
    pub note: Option<String>,
    pub actor: ActorKind,
    pub task_card_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateDraft {
    pub title: String,
    pub rationale: String,
    pub path_prefix: String,
    #[serde(flatten)]
    pub payload: CandidatePayload,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    content = "payload",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum CandidatePayload {
    RegressionTest {
        path: String,
        language: String,
        content: String,
    },
    AstGrepRule {
        rule_yaml: String,
    },
    SoftRule {
        markdown: String,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InvalidReason {
    InvalidTitle,
    InvalidRationale,
    InvalidPathPrefix,
    PayloadTooLarge,
    InvalidTestPath,
    UnsupportedLanguage,
    InvalidSyntax,
    InvalidRuleYaml,
    InvalidRuleId,
    InvalidMarkdown,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SoftRule {
    pub rule_id: String,
    pub scope: String,
    pub markdown: String,
    pub hit_count: u64,
    pub last_hit_at: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CompiledBlock {
    /// Complete managed block including its begin and end markers.
    pub text: String,
    pub body_sha256: String,
    pub omitted_rule_ids: Vec<String>,
}

/// Pure operations only. File existence checks and dry runs belong to the host.
pub trait MemoryRules: Send + Sync {
    fn should_capture(&self, facts: &DecisionFacts) -> bool;
    fn validate_static(&self, draft: &CandidateDraft) -> Result<(), InvalidReason>;
    fn compile(&self, rules: &[SoftRule]) -> CompiledBlock;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BinaryIdentity {
    /// The host supplies the target-specific installation path and pinned hash.
    Bundled,
    External {
        path: PathBuf,
        sha256: String,
        version: String,
        confirmed_at: i64,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProbeRequest {
    Bundled,
    DiscoverExternal,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UnavailableReason {
    HardCheckUnavailable,
    SandboxUnsupported,
    IntegrityFailed,
    IncompatibleVersion,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ProbeReport {
    Available {
        path: PathBuf,
        sha256: String,
        version: String,
    },
    Unavailable(UnavailableReason),
}

/// One rule per invocation. The host fixes the executable arguments and sandbox policy.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HardCheckRequest {
    pub rule_bytes: Vec<u8>,
    pub checkout: PathBuf,
    /// Repository-relative paths within the managed checkout.
    pub changed_paths: Vec<String>,
    pub binary: BinaryIdentity,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HardCheckOutcome {
    Passed { matches: u32 },
    Failed { matches: u32, excerpt: String },
    Skipped(UnavailableReason),
    Errored { reason: String },
}

pub trait HardCheckRunner: Send + Sync {
    fn probe(&self, req: ProbeRequest) -> ProbeReport;
    fn run(&self, req: HardCheckRequest) -> HardCheckOutcome;
}
