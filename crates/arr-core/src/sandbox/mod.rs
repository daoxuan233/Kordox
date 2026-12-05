mod git;
mod harvest;
mod merge;
mod path;
mod read;
mod seed;
pub mod worktree;

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};

use crate::{
    error::{AppError, ErrorCode},
    ipc::dto::{ArtifactContent, SandboxArtifactReadReq, SandboxOutputView},
    paths::AppPaths,
};

#[derive(Clone)]
pub struct SandboxSeed {
    pub project_root: PathBuf,
    pub run_id: String,
    pub card_key: String,
    pub attempt: u32,
    pub write_scope: Vec<String>,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SeedEntry {
    pub rel_path: String,
    pub sha256: String,
    pub bytes: u64,
}

pub struct SeedReport {
    pub seed_manifest: Vec<SeedEntry>,
    // The bounded seed bytes make the diff independent of later project changes.
    baseline: BTreeMap<String, Vec<u8>>,
    overlay: Overlay,
    identity: Attempt,
    work: PathBuf,
    archives: PathBuf,
    scope: BTreeMap<String, String>,
}

pub struct HarvestCtx {
    pub task_card_id: String,
    pub step_id: String,
    pub seed: SeedReport,
}

pub struct HarvestReport {
    pub outputs: Vec<HarvestOutput>,
    pub diff: String,
    pub(crate) run_id: String,
    pub(crate) card_key: String,
    pub(crate) task_card_id: String,
    pub(crate) step_id: String,
    pub(crate) attempt: u32,
    pub(crate) seed_manifest_sha256: String,
}

pub struct HarvestOutput {
    pub view: SandboxOutputView,
    pub stored_rel: Option<String>,
}

#[derive(Debug)]
struct Attempt {
    run_id: String,
    card_key: String,
    number: u32,
}

impl Attempt {
    fn relative(&self, number: u32) -> String {
        format!("{}/{}/a{number}", self.run_id, self.card_key)
    }
}

// Relative path -> the most recent archive containing its edited bytes,
// or a tombstone. This carries unchanged edits forward without recopying them.
type Overlay = BTreeMap<String, Option<u32>>;

pub struct FilesystemSandboxStore {
    data_dir: PathBuf,
    db_path: PathBuf,
    temp_dir: PathBuf,
    sandbox_work_dir: PathBuf,
}

impl FilesystemSandboxStore {
    pub fn new(paths: &AppPaths) -> Self {
        Self {
            data_dir: paths.data_dir.clone(),
            db_path: paths.db_path.clone(),
            temp_dir: paths.temp_dir.clone(),
            sandbox_work_dir: paths.sandbox_work_dir.clone(),
        }
    }
}

impl SandboxStore for FilesystemSandboxStore {
    fn seed(&self, seed: &SandboxSeed, work_dir: &Path) -> Result<SeedReport, AppError> {
        self.stage_seed(seed, work_dir)
    }

    fn harvest(&self, ctx: &HarvestCtx, work_dir: &Path) -> Result<HarvestReport, AppError> {
        self.harvest_attempt(ctx, work_dir)
    }

    fn read(&self, req: &SandboxArtifactReadReq) -> Result<ArtifactContent, AppError> {
        self.read_sync(req)
    }
}

pub trait SandboxStore: Send + Sync {
    fn seed(&self, seed: &SandboxSeed, work_dir: &Path) -> Result<SeedReport, AppError>;
    fn harvest(&self, ctx: &HarvestCtx, work_dir: &Path) -> Result<HarvestReport, AppError>;
    fn read(&self, req: &SandboxArtifactReadReq) -> Result<ArtifactContent, AppError>;
}

pub(crate) fn violation(message: &'static str) -> AppError {
    AppError::new(ErrorCode::SandboxViolation, message)
}

fn file_error(error: std::io::Error) -> AppError {
    if error.kind() == std::io::ErrorKind::NotFound {
        AppError::new(ErrorCode::NotFound, "Sandbox file was not found")
    } else {
        AppError::new(ErrorCode::InvalidArgument, "Could not access sandbox files")
    }
}

pub(crate) fn restore_remote_outputs(
    work: &Path,
    changes: Vec<(String, Option<Vec<u8>>)>,
) -> Result<(), AppError> {
    let work = path::root(work)?;
    for (relative, contents) in changes {
        path::project_file(&relative)?;
        if let Some((existing, metadata)) = path::existing(&work, &relative)? {
            if !metadata.is_file() {
                return Err(violation("Remote output overlaps an existing directory"));
            }
            std::fs::remove_file(existing).map_err(file_error)?;
        }
        if let Some(bytes) = contents {
            path::write_new(&work, &relative, &bytes)?;
        }
    }
    Ok(())
}
