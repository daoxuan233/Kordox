use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
};

use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;

use crate::{
    error::{AppError, ErrorCode},
    ipc::dto::{ExecutionMode, SandboxChangeKind, SandboxMergeReq, SandboxMergeRes},
    projects::write_lock::ProjectWriteLock,
    storage::{repo::m4_worktrees::MergeAttempt, Storage},
};

use super::{
    file_error, path, violation,
    worktree::{conflict, project_git, require_terminal, WorktreeManager},
    Attempt, FilesystemSandboxStore, SeedEntry,
};

impl FilesystemSandboxStore {
    pub async fn merge_outputs(
        self,
        storage: &Storage,
        locks: &ProjectWriteLock,
        req: SandboxMergeReq,
    ) -> Result<SandboxMergeRes, AppError> {
        if !req.confirmed {
            return Err(AppError::new(
                ErrorCode::BridgeConfirmRequired,
                "请先审阅沙箱差异，再明确确认合入。",
            ));
        }
        path::run_id(&req.run_id)?;
        if req.attempt == Some(0) {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "Attempt must be positive",
            ));
        }
        let storage = storage.clone();
        let locks = locks.clone();
        tokio::spawn(async move { self.merge_confirmed(&storage, &locks, req).await })
            .await
            .map_err(|_| violation("Sandbox merge task failed"))?
    }

    async fn merge_confirmed(
        self,
        storage: &Storage,
        locks: &ProjectWriteLock,
        req: SandboxMergeReq,
    ) -> Result<SandboxMergeRes, AppError> {
        let run = storage.get_run_view(&req.run_id).await?;
        require_terminal(run.state)?;
        if run.execution != ExecutionMode::Sandbox {
            return Err(violation("Merge source is not a sandbox run"));
        }
        let _lease = locks.acquire(&run.project_id, &run.id)?;
        let _guard = storage.lock_project(&run.project_id).await?;
        let project = storage
            .get_project(&run.project_id)
            .await?
            .filter(|record| record.archived_at.is_none())
            .ok_or_else(|| AppError::new(ErrorCode::NotFound, "Active project was not found"))?;
        let root = path::root(Path::new(&project.project.root_path))?;
        let data = path::root(&self.data_dir)?;
        let (target, git) = if let Some(id) = &req.target_worktree_id {
            let (target, git) = WorktreeManager::new(&data)
                .merge_target(storage, &run.project_id, &root, id)
                .await?;
            (target, Some(git))
        } else {
            if path::within(&data, &root) || path::within(&root, &data) {
                return Err(violation(
                    "Merge target overlaps the application data directory",
                ));
            }
            let git = if path::existing(&root, ".git")?.is_some() {
                Some(project_git(&root).await?)
            } else {
                None
            };
            (root, git)
        };
        let staged = match git {
            Some(git) => {
                git.command(&[
                    "diff",
                    "--cached",
                    "--name-only",
                    "--no-renames",
                    "--no-ext-diff",
                    "--no-textconv",
                    "-z",
                    "--",
                ])
                .await?
            }
            None => Vec::new(),
        };
        let archive = self.archives(false)?.ok_or_else(|| {
            AppError::new(
                ErrorCode::NotFound,
                "Sandbox archive has expired or is missing",
            )
        })?;
        let attempt = storage.merge_attempt(&req).await?;
        let number = attempt.number;
        let (res, applied) = tokio::task::spawn_blocking(move || {
            let changes = preflight(&archive, &target, &run.id, attempt, &staged)?;
            let res = SandboxMergeRes {
                merged_files: changes.iter().map(|change| change.rel.clone()).collect(),
                target_path: target
                    .to_str()
                    .ok_or_else(|| violation("Target path is not Unicode"))?
                    .into(),
                // Explicitly leave HEAD and the index untouched.
                commit_sha: None,
            };
            let applied = apply(&archive, target, changes)?;
            Ok::<_, AppError>((res, applied))
        })
        .await
        .map_err(|_| violation("Sandbox merge worker failed"))??;
        if let Err(error) = storage
            .record_sandbox_merge(run.project_id, req, number, res.clone())
            .await
        {
            tokio::task::spawn_blocking(move || applied.rollback())
                .await
                .map_err(|_| violation("Sandbox merge rollback worker failed"))??;
            return Err(error);
        }
        Ok(res)
    }
}

struct Change {
    rel: String,
    before: Option<String>,
    after: Option<(String, String, u64)>, // archive relative path, SHA-256, size
}

fn preflight(
    archive: &Path,
    target: &Path,
    run: &str,
    attempt: MergeAttempt,
    staged: &[u8],
) -> Result<Vec<Change>, AppError> {
    let id = Attempt::new(run, &attempt.card_key, attempt.number)?;
    let prefix = id.relative(id.number);
    let manifest = regular(archive, &format!("{prefix}/seed_manifest.json"))?
        .ok_or_else(|| violation("Sandbox seed manifest is missing"))?;
    let mut bytes = Vec::new();
    const MANIFEST_MAX: u64 = 1024 * 1024;
    File::open(manifest)
        .map_err(file_error)?
        .take(MANIFEST_MAX + 1)
        .read_to_end(&mut bytes)
        .map_err(file_error)?;
    if bytes.len() as u64 > MANIFEST_MAX {
        return Err(violation("Sandbox seed manifest is too large"));
    }
    let manifest_sha = hex::encode(Sha256::digest(&bytes));
    let entries: Vec<SeedEntry> = serde_json::from_slice(&bytes)
        .map_err(|_| violation("Sandbox seed manifest is invalid"))?;
    let mut baseline = BTreeMap::new();
    for entry in entries {
        path::relative(&entry.rel_path)?;
        if !sha_ok(&entry.sha256)
            || baseline
                .insert(path::scope_key(&entry.rel_path), entry.sha256)
                .is_some()
        {
            return Err(violation("Sandbox seed manifest is ambiguous or invalid"));
        }
    }
    let mut seen = BTreeSet::new();
    let mut changes = Vec::with_capacity(attempt.outputs.len());
    for output in attempt.outputs {
        let view = output.view;
        let rel = view.rel_path;
        path::project_file(&rel)?;
        let key = path::scope_key(&rel);
        if !seen.insert(key.clone()) {
            return Err(violation(
                "Sandbox output manifest contains duplicate paths",
            ));
        }
        let before = baseline.remove(&key);
        if output
            .seed_manifest_sha256
            .as_deref()
            .is_some_and(|s| s != manifest_sha)
            || (output.seed_manifest_sha256.is_none()
                && view.change_kind != SandboxChangeKind::Added)
        {
            return Err(violation(
                "Sandbox seed manifest is altered or predates verified merges",
            ));
        }
        let expected = format!("{prefix}/files/{rel}");
        let after = match (view.change_kind, view.sha256, view.bytes, output.stored_rel) {
            (SandboxChangeKind::Deleted, None, None, None) if before.is_some() => {
                if path::existing(archive, &expected)?.is_some() {
                    return Err(violation("Sandbox deletion has an unexpected archive file"));
                }
                None
            }
            (
                kind @ (SandboxChangeKind::Added | SandboxChangeKind::Modified),
                Some(sha),
                Some(size),
                Some(stored),
            ) if stored == expected
                && sha_ok(&sha)
                && (kind == SandboxChangeKind::Added) == before.is_none() =>
            {
                let disk = regular(archive, &stored)?
                    .ok_or_else(|| violation("Sandbox output archive is missing"))?;
                if digest(&disk, None)? != (sha.clone(), size) {
                    return Err(violation("Sandbox output SHA-256 or size does not match"));
                }
                Some((stored, sha, size))
            }
            _ => {
                return Err(violation(
                    "Sandbox output does not match its seed or archive manifest",
                ))
            }
        };
        if staged
            .split(|b| *b == 0)
            .filter_map(|name| std::str::from_utf8(name).ok())
            .map(path::scope_key)
            .any(|name| overlaps(&name, &key))
        {
            return Err(target_conflict(&rel));
        }
        check_target(target, &rel, before.as_deref())?;
        changes.push(Change { rel, before, after });
    }
    for key in &seen {
        if key
            .match_indices('/')
            .any(|(at, _)| seen.contains(&key[..at]))
        {
            return Err(violation("Sandbox output paths overlap"));
        }
    }
    // Copy from the verified archives only; never reopen the original workspace.
    Ok(changes)
}

struct Staged {
    change: Change,
    before: Option<NamedTempFile>,
    after: Option<NamedTempFile>,
}

struct Applied {
    target: PathBuf,
    files: Vec<Staged>,
}

impl Applied {
    fn rollback(self) -> Result<(), AppError> {
        let mut failed = Vec::new();
        for file in self.files.into_iter().rev() {
            let rel = &file.change.rel;
            let after = file.change.after.as_ref().map(|(_, sha, _)| sha.as_str());
            let result = check_target(&self.target, rel, after)
                .and_then(|disk| replace(file.before, &self.target.join(rel), disk.is_some()));
            if result.is_err() {
                failed.push(rel.clone());
            }
        }
        if !failed.is_empty() {
            return Err(conflict(format!(
                "未能完整撤销合入；请检查目标文件：{}",
                failed.join(", ")
            )));
        }
        Ok(())
    }
}

fn apply(archive: &Path, target: PathBuf, changes: Vec<Change>) -> Result<Applied, AppError> {
    let mut files = Vec::with_capacity(changes.len());
    for change in changes {
        let (parent, _) = change.rel.rsplit_once('/').unwrap_or(("", &change.rel));
        let original = check_target(&target, &change.rel, change.before.as_deref())?;
        let parent = path::ensure_dirs(&target, parent)?;
        let mut before = None;
        let mut permissions = None;
        if let Some(original) = &original {
            let mut backup = NamedTempFile::new_in(&parent).map_err(file_error)?;
            let (sha, _) = digest(original, Some(backup.as_file_mut()))?;
            if Some(sha) != change.before {
                return Err(target_conflict(&change.rel));
            }
            let perms = fs::metadata(original).map_err(file_error)?.permissions();
            if perms.readonly() {
                return Err(target_conflict(&change.rel));
            }
            backup
                .as_file()
                .set_permissions(perms.clone())
                .map_err(file_error)?;
            permissions = Some(perms);
            before = Some(backup);
        }
        let after = if let Some((stored, sha, size)) = &change.after {
            path::root(archive)?;
            let disk = regular(archive, stored)?
                .ok_or_else(|| violation("Sandbox output archive is missing"))?;
            let mut stage = NamedTempFile::new_in(parent).map_err(file_error)?;
            if digest(&disk, Some(stage.as_file_mut()))? != (sha.clone(), *size) {
                return Err(violation("Sandbox archive changed during merge"));
            }
            let perms =
                permissions.unwrap_or(fs::metadata(disk).map_err(file_error)?.permissions());
            stage.as_file().set_permissions(perms).map_err(file_error)?;
            Some(stage)
        } else {
            None
        };
        files.push(Staged {
            change,
            before,
            after,
        });
    }

    let mut applied = Applied {
        target,
        files: Vec::new(),
    };
    for mut file in files {
        let rel = &file.change.rel;
        let result = check_target(&applied.target, rel, file.change.before.as_deref())
            .and_then(|disk| replace(file.after.take(), &applied.target.join(rel), disk.is_some()));
        if let Err(error) = result {
            applied.rollback()?;
            return Err(error);
        }
        applied.files.push(file);
    }
    Ok(applied)
}

fn replace(file: Option<NamedTempFile>, target: &Path, exists: bool) -> Result<(), AppError> {
    match file {
        Some(file) => {
            if exists {
                file.persist(target)
            } else {
                file.persist_noclobber(target)
            }
            .map_err(|error| file_error(error.error))?;
        }
        None => fs::remove_file(target).map_err(file_error)?,
    }
    Ok(())
}

fn check_target(
    base: &Path,
    rel: &str,
    expected: Option<&str>,
) -> Result<Option<PathBuf>, AppError> {
    path::root(base)?;
    let mut disk = base.to_owned();
    let mut parts = rel.split('/').peekable();
    while let Some(part) = parts.next() {
        disk.push(part);
        let meta = match fs::symlink_metadata(&disk) {
            Ok(meta) => meta,
            Err(error) if error.kind() == io::ErrorKind::NotFound && expected.is_none() => {
                return Ok(None);
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return Err(target_conflict(rel))
            }
            Err(error) => return Err(file_error(error)),
        };
        path::plain(&meta)?;
        if !path::same(&dunce::canonicalize(&disk).map_err(file_error)?, &disk) {
            return Err(violation("Merge target path is not canonical"));
        }
        if parts.peek().is_none() {
            if let Some(sha) = expected {
                if meta.is_file() && digest(&disk, None)?.0 == sha {
                    return Ok(Some(disk));
                }
            }
            return Err(target_conflict(rel));
        }
        if !meta.is_dir() {
            return Err(target_conflict(rel));
        }
    }
    Err(violation("Merge target path is empty"))
}

fn target_conflict(rel: &str) -> AppError {
    conflict(format!("目标文件已更改或存在暂存修改，未合入：{rel}"))
}

fn regular(root: &Path, rel: &str) -> Result<Option<PathBuf>, AppError> {
    let Some((disk, metadata)) = path::existing(root, rel)? else {
        return Ok(None);
    };
    if !metadata.is_file() || !path::same(&dunce::canonicalize(&disk).map_err(file_error)?, &disk) {
        return Err(violation("Merge path is not a canonical regular file"));
    }
    Ok(Some(disk))
}

fn overlaps(a: &str, b: &str) -> bool {
    a == b
        || a.strip_prefix(b).is_some_and(|s| s.starts_with('/'))
        || b.strip_prefix(a).is_some_and(|s| s.starts_with('/'))
}

fn sha_ok(sha: &str) -> bool {
    sha.len() == 64 && sha.bytes().all(|b| b.is_ascii_hexdigit())
}

fn digest(file: &Path, mut copy: Option<&mut File>) -> Result<(String, u64), AppError> {
    let mut source = File::open(file).map_err(file_error)?;
    let mut hash = Sha256::new();
    let mut bytes = 0;
    let mut buffer = [0; 64 * 1024];
    loop {
        let n = source.read(&mut buffer).map_err(file_error)?;
        if n == 0 {
            break;
        }
        let chunk = &buffer[..n];
        if let Some(writer) = copy.as_deref_mut() {
            io::Write::write_all(writer, chunk).map_err(file_error)?;
        }
        hash.update(chunk);
        bytes += n as u64;
    }
    Ok((hex::encode(hash.finalize()), bytes))
}
