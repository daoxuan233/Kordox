use std::{fs, path::Path};

use arr_ccp::wire::{ProjectFilesSearchResult, ProjectListResult, ProjectSummary};
use ignore::WalkBuilder;
use serde_json::json;

use super::{invalid, router::error};
use crate::{
    error::{AppError, ErrorCode},
    paths::{is_link_or_reparse, within},
    storage::Storage,
};

const MAX_ENTRIES: usize = 50_000;

pub async fn list(db: &Storage, scopes: &[String]) -> Result<ProjectListResult, AppError> {
    let projects = db
        .list_projects(false)
        .await?
        .into_iter()
        .filter(|r| scopes.contains(&r.project.id))
        .map(|r| ProjectSummary {
            project_id: r.project.id,
        })
        .collect();
    Ok(ProjectListResult { projects })
}

pub(super) struct Bucket {
    last: i64,
    // One token costs 100 ms of credit. Retain fractional tokens across calls.
    credit: i64,
}

impl Bucket {
    pub(super) fn new(now: i64) -> Self {
        Self {
            last: now,
            credit: 1000,
        }
    }

    pub(super) fn take(&mut self, now: i64) -> Result<(), AppError> {
        let elapsed = now.saturating_sub(self.last).max(0);
        self.credit = self.credit.saturating_add(elapsed).min(1000);
        self.last = self.last.max(now);
        if self.credit < 100 {
            return Err(error::detail(
                ErrorCode::RateLimited,
                json!({"retryAfterMs":100 - self.credit}),
            ));
        }
        self.credit -= 100;
        Ok(())
    }
}

fn allowed(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    !name.is_empty()
        && !name.starts_with('.')
        && !name.ends_with(['.', ' '])
        && !name.contains([':', '\\', '\0'])
        && !matches!(name.as_str(), "node_modules" | "target")
        && !name.starts_with("id_")
        && !name.ends_with(".key")
        && !name.ends_with(".pem")
}

fn regular(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| !is_link_or_reparse(&m))
}

pub fn search_files(
    root: &Path,
    query: &str,
    limit: u32,
) -> Result<ProjectFilesSearchResult, AppError> {
    if query.chars().count() > 128 || limit > 50 || !regular(root) || !root.is_dir() {
        return Err(invalid());
    }
    let root = dunce::canonicalize(root).map_err(|_| invalid())?;
    let query = query.replace('\\', "/");
    let mut prefix = root.clone();
    if !query.is_empty() {
        for part in query.split('/') {
            if !allowed(part) {
                return Err(invalid());
            }
            prefix.push(part);
            match fs::symlink_metadata(&prefix) {
                Ok(m) if is_link_or_reparse(&m) => return Err(invalid()),
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(invalid()),
                _ => {}
            }
        }
    }
    let needle = query.to_lowercase();
    let mut walker = WalkBuilder::new(&root);
    walker
        .hidden(true)
        .ignore(true)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .require_git(false)
        .follow_links(false)
        .filter_entry(|entry| {
            entry.depth() == 0
                || (entry.file_name().to_str().is_some_and(allowed) && regular(entry.path()))
        });

    let mut matches = std::collections::BTreeSet::new();
    let mut truncated = false;
    for (i, entry) in walker.build().skip(1).enumerate() {
        if i == MAX_ENTRIES {
            truncated = true;
            break;
        }
        let Ok(entry) = entry else {
            truncated = true;
            continue;
        };
        if !entry.file_type().is_some_and(|t| t.is_file()) {
            continue;
        }
        let path = entry.path();
        let Some(relative) = path.strip_prefix(&root).ok().and_then(Path::to_str) else {
            continue;
        };
        let relative = relative.replace('\\', "/");
        if !relative.to_lowercase().contains(&needle) {
            continue;
        }
        if !dunce::canonicalize(path).is_ok_and(|actual| within(&actual, &root)) {
            continue;
        }
        let file_hit = entry
            .file_name()
            .to_string_lossy()
            .to_lowercase()
            .contains(&needle);
        matches.insert((!file_hit, relative));
        if matches.len() > limit as usize {
            matches.pop_last();
            truncated = true;
        }
    }
    let paths = matches.into_iter().map(|(_, path)| path).collect();
    Ok(ProjectFilesSearchResult { paths, truncated })
}
