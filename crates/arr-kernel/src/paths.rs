use crate::error::{AppError, ErrorCode};
use std::{
    fs::{self, Metadata},
    io,
    path::{Path, PathBuf},
};
use uuid::Uuid;

pub struct AppPaths {
    pub data_dir: PathBuf,
    pub db_path: PathBuf,
    pub log_dir: PathBuf,
    pub config_dir: PathBuf,
    pub aliases_path: PathBuf,
    pub temp_dir: PathBuf,
    pub sandbox_work_dir: PathBuf,
}

impl AppPaths {
    pub fn span_temp_dir(&self, span_id: &str) -> Result<PathBuf, AppError> {
        Self::span_dir(&self.temp_dir, span_id)
    }

    pub fn span_sandbox_dir(&self, span_id: &str) -> Result<PathBuf, AppError> {
        Self::span_dir(&self.sandbox_work_dir, span_id)
    }

    fn span_dir(base: &Path, span_id: &str) -> Result<PathBuf, AppError> {
        let id = Uuid::parse_str(span_id)
            .map_err(|_| AppError::new(ErrorCode::InvalidArgument, "Invalid span ID"))?;
        Ok(base.join(id.to_string()))
    }
}

pub fn within(path: &Path, root: &Path) -> bool {
    path.ancestors().any(|p| {
        p == root || (cfg!(windows) && p.as_os_str().eq_ignore_ascii_case(root.as_os_str()))
    })
}

pub fn is_link_or_reparse(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    metadata.file_type().is_symlink()
}

pub fn plain_path(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|metadata| !is_link_or_reparse(&metadata))
}

// Workspace bases may not exist until the first run.
pub fn canonical_or_missing(path: &Path) -> io::Result<PathBuf> {
    match dunce::canonicalize(path) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            let invalid = || io::Error::new(io::ErrorKind::InvalidInput, "Invalid workspace base");
            Ok(dunce::canonicalize(path.parent().ok_or_else(invalid)?)?
                .join(path.file_name().ok_or_else(invalid)?))
        }
        result => result,
    }
}
