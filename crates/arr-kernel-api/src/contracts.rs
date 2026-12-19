//! Public API differences between two sets of harvested blobs.

use serde::{Deserialize, Serialize};

use crate::CapabilityId;

pub const CAP_CONTRACTS_INDEX: CapabilityId = "contracts.index";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ContractLanguage {
    Rust,
    TypeScript,
    JavaScript,
    Python,
}

/// The four Git name-status codes accepted by the harvest gate (A, D, M, T).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileStatus {
    Added,
    Deleted,
    Modified,
    TypeChanged,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ContractInput {
    pub lang: ContractLanguage,
    pub path: String,
    pub status: FileStatus,
    pub before: Option<Vec<u8>>,
    pub after: Option<Vec<u8>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Coverage {
    Full,
    Partial,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SymbolKind {
    Fn,
    Method,
    Struct,
    Enum,
    Trait,
    Type,
    Const,
    Class,
    Interface,
    Variable,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "change", rename_all = "snake_case")]
pub enum SymbolChange {
    Added {
        after_sha256: String,
    },
    Removed {
        before_sha256: String,
    },
    Changed {
        before_sha256: String,
        after_sha256: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContractDelta {
    pub lang: ContractLanguage,
    pub path: String,
    /// Stable key: `<lang>:<path>#<qualified name>`.
    pub symbol: String,
    pub kind: SymbolKind,
    #[serde(flatten)]
    pub change: SymbolChange,
    pub signature_after: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ContractIndex {
    pub coverage: Coverage,
    /// Reasons for incomplete coverage, including skipped inputs and size limits.
    pub partial_reasons: Vec<String>,
    pub deltas: Vec<ContractDelta>,
}

/// The kernel, not the indexer, selects pending notices for a consumer card.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContractNoticeSummary {
    pub notice_ids: Vec<String>,
    pub text: String,
}

pub trait ContractIndexer: Send + Sync {
    /// Deterministic and I/O-free. Paths identify blobs, never files to open.
    fn index(&self, inputs: &[ContractInput]) -> ContractIndex;
}
