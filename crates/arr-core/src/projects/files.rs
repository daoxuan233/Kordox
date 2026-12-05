use std::{
    ffi::OsStr,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

use ignore::WalkBuilder;

use crate::{
    error::{AppError, ErrorCode},
    ipc::dto::{FileEntry, FileKind, Page, ProjectFilesReq, PROJECT_FILES_PAGE_MAX},
    storage::Storage,
};

use super::{
    filesystem,
    path_guard::{canonical_root, safe_component},
    registry::active_project,
    ProjectService,
};

const WALK_MAX: usize = 50_000;

impl ProjectService {
    pub async fn files(
        &self,
        storage: &Storage,
        req: ProjectFilesReq,
    ) -> Result<Page<FileEntry>, AppError> {
        if !(1..=PROJECT_FILES_PAGE_MAX).contains(&req.limit) {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "limit must be in 1..=200",
            ));
        }
        let project = active_project(storage, &req.project_id).await?;
        filesystem(move || list_files(Path::new(&project.root_path), req)).await
    }
}

fn list_files(root: &Path, req: ProjectFilesReq) -> Result<Page<FileEntry>, AppError> {
    let root = canonical_root(root)?;
    let query = req
        .query
        .as_deref()
        .map(|query| query.trim().to_lowercase())
        .unwrap_or_default();
    let walk = WalkBuilder::new(&root)
        .follow_links(false)
        .hidden(false)
        .parents(false)
        .ignore(false)
        .git_global(false)
        .git_exclude(false)
        .require_git(false)
        .sort_by_file_name(OsStr::cmp)
        .filter_entry(|entry| {
            let name_ok = entry
                .file_name()
                .to_str()
                .is_some_and(|name| !name.eq_ignore_ascii_case(".git") && safe_component(name));
            name_ok
                && entry
                    .file_type()
                    .is_some_and(|kind| kind.is_file() || kind.is_dir())
        })
        .build();
    let mut candidates = Vec::new();
    let mut truncated = false;
    for (index, entry) in walk.enumerate() {
        // Index zero is the root; inspect at most one more yielded entry to detect overflow.
        if index > WALK_MAX {
            truncated = true;
            break;
        }
        let entry = entry.map_err(walk_error)?;
        if let Some(error) = entry.error() {
            return Err(walk_error(error));
        }
        if entry.depth() == 0 {
            continue;
        }
        let relative = entry.path().strip_prefix(&root).map_err(walk_error)?;
        let rel_path = relative
            .iter()
            .filter_map(OsStr::to_str)
            .collect::<Vec<_>>()
            .join("/");
        if req.cursor.as_ref().is_none_or(|cursor| &rel_path > cursor)
            && (query.is_empty() || rel_path.to_lowercase().contains(&query))
        {
            candidates.push((rel_path, entry));
        }
    }

    candidates.sort_unstable_by(|left, right| left.0.cmp(&right.0));
    let limit = req.limit as usize;
    let next_cursor = (candidates.len() > limit).then(|| candidates[limit - 1].0.clone());
    let items = candidates
        .into_iter()
        .take(limit)
        .map(|(rel_path, entry)| {
            let metadata = entry.metadata().map_err(walk_error)?;
            let kind = if metadata.is_dir() {
                FileKind::Dir
            } else {
                FileKind::File
            };
            Ok(FileEntry {
                name: entry.file_name().to_string_lossy().into_owned(),
                rel_path,
                kind,
                bytes: (kind == FileKind::File).then_some(metadata.len()),
                modified_at: metadata.modified().ok().and_then(millis_since_epoch),
            })
        })
        .collect::<Result<_, AppError>>()?;
    Ok(Page {
        items,
        next_cursor,
        truncated,
    })
}

fn millis_since_epoch(time: SystemTime) -> Option<i64> {
    match time.duration_since(UNIX_EPOCH) {
        Ok(duration) => i64::try_from(duration.as_millis()).ok(),
        Err(error) => i64::try_from(error.duration().as_millis())
            .ok()
            .map(|ms| -ms),
    }
}

fn walk_error(error: impl std::fmt::Display) -> AppError {
    AppError::new(
        ErrorCode::InvalidArgument,
        format!("Could not list project files: {error}"),
    )
}
