use std::{collections::BTreeMap, path::PathBuf, sync::Arc};

use serde::{Deserialize, Serialize};

use crate::{AppError, CapabilityId, CapabilityLookup, ErrorCode};

pub const CONTEXT: CapabilityId = "context.bundle";
pub const CONTEXT_SUPPORTED: &str = "bundle.context_supported";
pub const MIN_CHUNK_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_CHUNK_BYTES: usize = 8 * 1024 * 1024;
pub const RETENTION_MS: i64 = 14 * 24 * 60 * 60 * 1000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ContextAudience {
    Executor,
    Reviewer,
    ReviewerSanitized,
}

#[derive(Clone, Copy, Debug)]
pub struct ContextBudget {
    pub window_tokens: u32,
    pub delivery_max_bytes: usize,
    pub audience: ContextAudience,
}

impl ContextBudget {
    pub fn inline_bytes(self) -> usize {
        let percent = match self.audience {
            ContextAudience::Executor => 15,
            ContextAudience::Reviewer | ContextAudience::ReviewerSanitized => 25,
        };
        let bytes = u64::from(self.window_tokens) * percent * 35 / 1000;
        self.delivery_max_bytes.min(bytes as usize)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DegradationLevel {
    Full,
    HeadTail,
    Summarize,
    Materialize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EntryKind {
    Diff,
    Log,
    Doc,
    File,
    Prompt,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ContextEntry {
    pub path: String,
    pub kind: EntryKind,
    pub size: u64,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub binary: bool,
    pub blake3: String,
    pub chunks: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ContextManifest {
    pub schema: u32,
    pub bundle_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_sha: Option<String>,
    pub chunk_size: usize,
    pub entries: Vec<ContextEntry>,
}

impl ContextManifest {
    /// Unique chunks in lexicographic hash order: this defines the ack bitmap's indices.
    pub fn chunk_sizes(&self) -> Result<BTreeMap<&str, usize>, AppError> {
        if !(MIN_CHUNK_BYTES..=MAX_CHUNK_BYTES).contains(&self.chunk_size) {
            return Err(incomplete());
        }
        let mut sizes = BTreeMap::new();
        for entry in &self.entries {
            let chunk_size = self.chunk_size as u64;
            if entry.size.div_ceil(chunk_size) != entry.chunks.len() as u64 {
                return Err(incomplete());
            }
            let mut remaining = entry.size;
            for hash in &entry.chunks {
                let size = remaining.min(chunk_size) as usize;
                if sizes
                    .insert(hash.as_str(), size)
                    .is_some_and(|old| old != size)
                {
                    return Err(incomplete());
                }
                remaining -= size as u64;
            }
        }
        Ok(sizes)
    }
}

pub fn incomplete() -> AppError {
    AppError::new(
        ErrorCode::ContextBundleIncomplete,
        "Context bundle is incomplete or invalid",
    )
}

pub enum ContextSource {
    Bytes(Vec<u8>),
    File { path: PathBuf, binary: bool },
}

pub struct BundleInput {
    pub path: String,
    pub kind: EntryKind,
    pub source: ContextSource,
}

pub struct ContextMaterial {
    pub path: String,
    pub kind: EntryKind,
    pub bytes: Vec<u8>,
    /// Provenance is supplied separately so it need not be inferred from prose.
    pub author: Option<String>,
    pub conversation: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct ObjectId {
    pub volume: u64,
    pub file: [u8; 16],
    /// Birth time at filesystem precision. Unlike modification/change times
    /// this stays stable when a managed directory is populated or renamed.
    pub birth: (u64, u32),
    pub generation: u32,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct ManagedLeaf {
    pub id: ObjectId,
    pub directory: bool,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct ManagedBundle {
    pub bundle_id: String,
    pub id: ObjectId,
    pub leaves: BTreeMap<String, ManagedLeaf>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct MaterializeReceipt {
    pub attempt: String,
    pub dir_ids: [ObjectId; 3],
    pub created_kordox: bool,
    pub created_ctx: bool,
    pub bundle_dirs: Vec<ManagedBundle>,
}

pub struct AssembleRequest {
    pub budget: ContextBudget,
    pub task: String,
    pub materials: Vec<ContextMaterial>,
    pub base_sha: Option<String>,
    pub rules: Option<RuleScope>,
}

pub struct RuleScope {
    pub worktree: PathBuf,
    /// Root-relative directory containing the task.
    pub directory: PathBuf,
    pub reads_agents_md_verified: bool,
}

pub struct AssembledContext {
    pub inline: String,
    pub levels: Vec<(String, DegradationLevel)>,
    pub bundle: Option<ContextManifest>,
}

pub trait ContextAssembler: Send + Sync {
    fn assemble(&self, request: AssembleRequest) -> Result<AssembledContext, AppError>;
}

/// Synchronous filesystem work; async hosts call these methods on blocking workers.
pub trait ContextBundleProvider: Send + Sync {
    /// Open a local review input without following links in any component.
    /// Providers without a secure filesystem reader must refuse the input.
    fn open_review_input(&self, _path: &std::path::Path) -> Result<std::fs::File, AppError> {
        Err(incomplete())
    }
    fn build(
        &self,
        base_sha: Option<String>,
        entries: Vec<BundleInput>,
    ) -> Result<ContextManifest, AppError>;
    fn compressed_chunk(&self, hash: &str, size: usize) -> Result<Vec<u8>, AppError>;
    /// The caller owns a private state directory per attempt, outside the checkout.
    fn materialize(
        &self,
        manifest: &ContextManifest,
        worktree: &std::path::Path,
        attempt: &str,
        state: &std::path::Path,
    ) -> Result<MaterializeReceipt, AppError>;
    fn release(
        &self,
        worktree: &std::path::Path,
        receipt: &MaterializeReceipt,
    ) -> Result<(), AppError>;
}

pub struct ContextServices {
    pub assembler: Arc<dyn ContextAssembler>,
    pub bundles: Arc<dyn ContextBundleProvider>,
}

impl ContextServices {
    pub fn from_capabilities(lookup: &dyn CapabilityLookup) -> Option<Arc<Self>> {
        lookup.get(CONTEXT)?.downcast().ok()
    }
}

// Context bundle payloads share the cnp/0.2 bundle methods with the independent Git lane.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ContextTransferKey {
    pub span_id: String,
    pub bundle_id: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ContextOffer {
    pub key: ContextTransferKey,
    pub manifest: ContextManifest,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ContextPart {
    pub key: ContextTransferKey,
    pub hash: String,
    pub offset: usize,
    pub done: bool,
    pub data: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ContextAck {
    pub received: Vec<bool>,
}
