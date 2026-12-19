use std::{
    collections::BTreeMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Arc,
};

use arr_kernel_api::{
    exec::{tree_unconfirmed, unconfirmed_tree, ExecServices},
    isolation::{CardCheckout, Hydrate, IsolationProvider, ProvisionCard},
};

use crate::{
    error::{AppError, ErrorCode},
    orchestrator::merge_queue::{
        checkout::Git,
        model::{Queue, Window},
    },
    runs::RunService,
    storage::Storage,
    verification::race::{HarvestRef, OverlaySource},
};

use super::{file_error, git::WorktreeGit, path, violation, worktree::project_git};

const ROOT: &str = "verifier-worktrees";
const IN_USE: &str = "cleanup-pending.json";

// Use B12's detached, private index and raw Git output. No linked .git file
// pointing back at the user's repository is visible to a contestant's tests.
pub(crate) struct RaceCheckout {
    git: Git,
    dir: tempfile::TempDir,
}

// With renames disabled, each raw record has one path and both object IDs.
// Validate the whole selection before reading any potentially large blobs.
fn changed_test_blobs<'a>(
    diff: &'a [u8],
    directory: &str,
) -> Result<Vec<(&'a str, &'a str)>, AppError> {
    let invalid = || violation("Invalid race test blob");
    let mut fields = std::str::from_utf8(diff)
        .map_err(|_| invalid())?
        .split_terminator('\0');
    let prefix = format!("{directory}/");
    let mut blobs = Vec::new();
    while let Some(header) = fields.next() {
        let name = fields.next().ok_or_else(invalid)?;
        let parts: Vec<_> = header.split(' ').collect();
        let [_, mode, before, oid, _] = parts[..] else {
            return Err(invalid());
        };
        if !matches!(mode, "100644" | "100755")
            || !super::git::git_sha_ok(oid)
            || !name.starts_with(&prefix)
        {
            return Err(invalid());
        }
        if before != oid {
            path::project_file(name)?;
            if blobs.len() >= 4096 {
                return Err(violation("Race test suite too large"));
            }
            blobs.push((name, oid));
        }
    }
    Ok(blobs)
}

fn clear_tests(tree: &Path, tests_dir: &str) -> Result<(), AppError> {
    let Some((root, metadata)) = path::existing(tree, path::project_file(tests_dir)?)? else {
        return Ok(());
    };
    if !metadata.is_dir() {
        return Err(violation("Race test root is not a directory"));
    }
    let mut pending = vec![root.clone()];
    while let Some(dir) = pending.pop() {
        for child in fs::read_dir(dir).map_err(file_error)? {
            let child = child.map_err(file_error)?.path();
            let metadata = fs::symlink_metadata(&child).map_err(file_error)?;
            path::plain(&metadata)?;
            if metadata.is_dir() {
                pending.push(child);
            }
        }
    }
    fs::remove_dir_all(root).map_err(file_error)
}

impl VerificationSource {
    pub(crate) fn test_directory(root: &str, seat: &str) -> Result<String, AppError> {
        let dir = format!("{root}/{seat}");
        if seat.contains('/')
            || !(1..=64).contains(&seat.len())
            || path::project_file(&dir).is_err()
        {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "Invalid race test directory or seat ID",
            ));
        }
        Ok(dir)
    }

    pub(crate) async fn race_target(
        db: &Storage,
        runs: &RunService,
        project: &str,
        target: Option<&str>,
    ) -> Result<(String, String), AppError> {
        let record = db
            .get_project(project)
            .await?
            .ok_or_else(|| violation("Race project missing"))?;
        let root = path::root(Path::new(&record.project.root_path))?;
        let exec = &runs.sandbox.exec;
        let (dir, git, _lock) = match target.filter(|id| *id != "root") {
            None => (root.clone(), project_git(exec, &root).await?, None),
            Some(id) => {
                super::worktree::WorktreeManager::new(&runs.data_dir)
                    .with_exec(exec.clone())
                    .merge_target(db, project, &root, id)
                    .await?
            }
        };
        Ok((
            dir.to_str()
                .ok_or_else(|| violation("Invalid race target"))?
                .into(),
            super::worktree::head(&git).await?,
        ))
    }

    pub(crate) async fn race_checkout(
        runs: &RunService,
        target: &str,
    ) -> Result<RaceCheckout, AppError> {
        let root = path::ensure_dirs(&path::root(&runs.data_dir)?, ROOT)?;
        let dir = tempfile::Builder::new()
            .prefix("race-")
            .tempdir_in(root)
            .map_err(file_error)?;
        // Git::open uses only the target path, scratch ID and object format.
        // This descriptor is private to this job, never a persisted merge queue.
        let scratch = Queue {
            id: "race".into(),
            project: String::new(),
            path: target.into(),
            base: String::new(),
            head: None,
            verified: None,
            epoch: 0,
            entries: vec![],
            ready: None,
            window: Window {
                anchor_green: None,
                verified_prefix_len: 0,
                entries: vec![],
            },
        };
        let git = Git::open(&runs.sandbox.exec, dir.path(), &scratch).await?;
        git.fresh().await?;
        Ok(RaceCheckout { git, dir })
    }

    pub(crate) async fn discard_loser(
        self,
        db: &Storage,
        row: crate::storage::repo::card_worktrees::CardWorktree,
    ) -> Result<(), AppError> {
        if row.integrity["treeUnconfirmed"] == true || row.harvest_sha.as_ref() != Some(&self.sha) {
            return Err(violation("Unsafe race worktree cleanup"));
        }
        let checkout = CardCheckout {
            project: self.project,
            path: PathBuf::from(&row.path),
            base_sha: row.base_sha.clone(),
            harvest_ref: row.harvest_ref.clone().unwrap_or_default(),
            shadow_index: None,
        };
        self.provider
            .discard_or_retain(self.exec.process()?.as_ref(), &checkout, false)
            .await?;
        let row = db
            .transition_card_worktree(row, crate::storage::repo::card_worktrees::State::Discarded)
            .await?;
        db.mark_card_tree_removed(row.id).await
    }
}

impl RaceCheckout {
    pub(crate) async fn diff(
        &self,
        base: &str,
        commit: &str,
    ) -> Result<(i64, Vec<String>), AppError> {
        if !super::git::git_sha_ok(base) || !super::git::git_sha_ok(commit) {
            return Err(violation("Invalid race commit"));
        }
        let bytes = self
            .git
            .run(&[
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--numstat",
                "--no-renames",
                "-z",
                base,
                commit,
                "--",
            ])
            .await?;
        let invalid = || violation("Invalid race diff");
        let mut lines = 0_i64;
        let mut paths = Vec::new();
        // Numstat paths are advisory. Freeze validates the original path bytes
        // separately, so a non-UTF-8 test name cannot abort every seat here.
        for row in String::from_utf8_lossy(&bytes).split_terminator('\0') {
            let mut fields = row.splitn(3, '\t');
            for _ in 0..2 {
                let count = fields.next().ok_or_else(invalid)?;
                if count != "-" {
                    lines = lines
                        .checked_add(count.parse().map_err(|_| invalid())?)
                        .ok_or_else(invalid)?;
                }
            }
            paths.push(fields.next().ok_or_else(invalid)?.to_owned());
        }
        Ok((lines, paths))
    }

    pub(crate) async fn freeze(
        &self,
        head: &str,
        commit: &str,
        root: &str,
        seat: &str,
    ) -> Result<OverlaySource, AppError> {
        use sha2::{Digest, Sha256};
        let directory = VerificationSource::test_directory(root, seat)?;
        if !super::git::git_sha_ok(head) || !super::git::git_sha_ok(commit) {
            return Err(violation("Invalid race harvest"));
        }
        let diff = self
            .git
            .run(&[
                "diff-tree",
                "--no-commit-id",
                "--no-renames",
                "--no-abbrev",
                "--raw",
                "--diff-filter=AMT",
                "-r",
                "-z",
                &format!("{head}^{{commit}}"),
                &format!("{commit}^{{commit}}"),
                "--",
                &format!(":(literal){directory}"),
            ])
            .await?;
        let mut files = BTreeMap::new();
        let (blobs, mut rejection) = match changed_test_blobs(&diff, &directory) {
            Ok(blobs) => (blobs, None),
            Err(error) => (vec![], Some(error)),
        };
        let mut total = 0usize;
        for (name, oid) in blobs {
            // Check before cat-file can hit the Git launcher's output limit.
            let size = self.git.run(&["cat-file", "-s", oid]).await?;
            let size = std::str::from_utf8(&size)
                .ok()
                .and_then(|s| s.trim().parse::<usize>().ok())
                .ok_or_else(|| violation("Invalid race blob size"))?;
            total = total.saturating_add(size);
            if total > 64 * 1024 * 1024 {
                rejection = Some(violation("Race test suite too large"));
                files.clear();
                break;
            }
            let bytes = self.git.run(&["cat-file", "blob", oid]).await?;
            files.insert(name.to_owned(), bytes);
        }
        let manifest: Vec<_> = files
            .iter()
            .map(|(name, bytes)| {
                serde_json::json!({
                    "path":name, "sha256":hex::encode(Sha256::digest(bytes))
                })
            })
            .collect();
        let jcs = arr_types::jcs::canonical_json(&serde_json::Value::Array(manifest))
            .map_err(|_| violation("Invalid race test manifest"))?;
        Ok(OverlaySource {
            author: seat.into(),
            directory,
            files,
            rejection,
            digest: hex::encode(Sha256::digest(jcs)),
        })
    }

    pub(crate) async fn baseline(&self, head: &str) -> Result<PathBuf, AppError> {
        self.git.checkout(head).await?;
        path::root(self.git.path())
    }

    // A rejected suite can contain links or names the host cannot check out.
    // Restore only the implementation; verify HEAD and cleanliness as in Git::checkout.
    async fn checkout_without_suite(&self, sha: &str, directory: &str) -> Result<(), AppError> {
        if !super::git::git_sha_ok(sha) {
            return Err(violation("Invalid race harvest"));
        }
        self.git.fresh().await?;
        self.git
            .run(&["update-ref", "--no-deref", "HEAD", sha])
            .await?;
        let exclude = format!(":(exclude,literal){directory}");
        self.git
            .run(&[
                "restore",
                "--source=HEAD",
                "--staged",
                "--worktree",
                "--",
                ":/",
                &exclude,
            ])
            .await?;
        if self.git.object(&["rev-parse", "HEAD"]).await? != sha
            || !self
                .git
                .run(&["status", "--porcelain", "-z", "--", ":/", &exclude])
                .await?
                .is_empty()
        {
            return Err(violation("Invalid race checkout"));
        }
        Ok(())
    }

    pub(crate) async fn overlay_checkout(
        &mut self,
        base: HarvestRef<'_>,
        overlays: &[&OverlaySource],
    ) -> Result<&Path, AppError> {
        let own = VerificationSource::test_directory(base.tests_dir, base.author)?;
        if base.rejected {
            self.checkout_without_suite(base.sha, &own).await?;
        } else {
            self.git.checkout(base.sha).await?;
        }
        let tree = path::root(self.git.path())?;
        // Only this disposable checkout loses the shared, inherited suites.
        clear_tests(&tree, base.tests_dir)?;
        for suite in overlays {
            if suite.directory != VerificationSource::test_directory(base.tests_dir, &suite.author)?
                || path::existing(&tree, &suite.directory)?.is_some()
            {
                return Err(violation("Race overlay target already exists"));
            }
            for (name, bytes) in &suite.files {
                if !name.starts_with(&format!("{}/", suite.directory)) {
                    return Err(violation("Race overlay outside author directory"));
                }
                path::write_new(&tree, path::project_file(name)?, bytes)?;
            }
        }
        // If the future is abandoned or cleanup is unconfirmed, leave the
        // directory in place rather than deleting under an active process.
        self.dir.disable_cleanup(true);
        Ok(self.git.path())
    }

    pub(crate) fn check_finished(&mut self) {
        self.dir.disable_cleanup(false);
    }
}

pub(crate) struct VerificationSource {
    pub sha: String,
    dir: PathBuf,
    project: PathBuf,
    provider: Arc<dyn IsolationProvider>,
    exec: ExecServices,
    git: Arc<WorktreeGit>,
}

impl VerificationSource {
    pub(super) async fn new(
        data: &Path,
        project_id: &str,
        project: PathBuf,
        sha: String,
        provider: Arc<dyn IsolationProvider>,
        exec: ExecServices,
    ) -> Result<Self, AppError> {
        path::run_id(project_id)?;
        let dir = path::ensure_dirs(data, &format!("{ROOT}/{project_id}"))?;
        let git = Arc::new(project_git(&exec, &project).await?);
        Ok(Self {
            sha,
            dir,
            project,
            provider,
            exec,
            git,
        })
    }

    pub(crate) async fn checkout(
        &self,
        hydrate: Hydrate,
        owner: serde_json::Value,
    ) -> Result<VerificationCheckout, AppError> {
        let dir = path::ensure_dirs(&self.dir, &crate::ids::new_id())?;
        let checkout = CardCheckout {
            project: self.project.clone(),
            path: dir.join("tree"),
            base_sha: self.sha.clone(),
            harvest_ref: String::new(),
            shadow_index: None,
        };
        let stage = Arc::new(Staging {
            dir,
            checkout: checkout.clone(),
            provider: self.provider.clone(),
            exec: self.exec.clone(),
            git: self.git.clone(),
        });
        publish_owner(&stage.dir, |marker| {
            marker.write_all(owner.to_string().as_bytes())?;
            marker.sync_all()
        })?;
        let mut guard = VerificationCheckout {
            stage: stage.clone(),
            clean_on_drop: false,
        };
        // Own the guard in the provisioning task until Git and any blocking
        // hydration have finished, even if the caller stops awaiting it.
        tokio::spawn(async move {
            let stage = &guard.stage;
            let provision = async {
                let provisioned = stage
                    .provider
                    .provision_card_worktree(
                        stage.exec.process()?.as_ref(),
                        &ProvisionCard { checkout, hydrate },
                    )
                    .await?;
                if provisioned.base_sha != stage.checkout.base_sha {
                    return Err(violation(
                        "Verifier checkout does not match the harvested commit",
                    ));
                }
                Ok(())
            }
            .await;
            if let Err(error) = provision {
                if tree_unconfirmed(&error) {
                    return Err(guard.retained(error));
                }
                guard.close().await?;
                return Err(error);
            }
            // If the caller abandoned this successfully provisioned checkout,
            // no check has seen it and it can now be disposed of.
            guard.clean_on_drop = true;
            Ok(guard)
        })
        .await
        .map_err(|_| stage.retained(violation("Could not provision verifier checkout")))?
    }
}

struct Staging {
    dir: PathBuf,
    checkout: CardCheckout,
    provider: Arc<dyn IsolationProvider>,
    exec: ExecServices,
    git: Arc<WorktreeGit>,
}

fn publish_owner(
    dir: &Path,
    initialize: impl FnOnce(&mut fs::File) -> std::io::Result<()>,
) -> Result<(), AppError> {
    // Recovery treats the final name as a live owner. Never expose a partial
    // marker, even if a write or sync fails before we can construct the guard.
    let mut pending = tempfile::NamedTempFile::new_in(dir).map_err(file_error)?;
    initialize(pending.as_file_mut()).map_err(file_error)?;
    pending
        .persist_noclobber(dir.join(IN_USE))
        .map_err(|e| file_error(e.error))?;
    Ok(())
}

impl Staging {
    fn retained(&self, cause: AppError) -> AppError {
        let mut error = unconfirmed_tree(cause);
        if let Some(detail) = error.detail.as_mut() {
            detail["retainedCheckout"] = serde_json::json!(self.checkout.path);
        }
        error
    }

    async fn clean(&self) -> Result<(), AppError> {
        let checkout = self
            .checkout
            .path
            .to_str()
            .ok_or_else(|| violation("Verifier checkout path is not Unicode"))?;
        if let Err(error) = self
            .git
            .command(&["worktree", "remove", "--force", "--force", checkout])
            .await
        {
            if tree_unconfirmed(&error) {
                return Err(error);
            }
            // Retry a busy checkout, and tolerate provisioning that failed
            // before Git registered this path.
            self.provider
                .discard_or_retain(self.exec.process()?.as_ref(), &self.checkout, false)
                .await?;
        }
        // The registered checkout was removed explicitly above. Use Git's
        // normal grace period for other missing registrations in the repo.
        self.git.command(&["worktree", "prune"]).await?;
        match fs::remove_dir_all(&self.dir) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(file_error(error)),
        }
    }
}

pub(crate) struct VerificationCheckout {
    stage: Arc<Staging>,
    clean_on_drop: bool,
}

impl VerificationCheckout {
    pub(crate) fn path(&self) -> &Path {
        &self.stage.checkout.path
    }

    /// Keep the original provisioning marker armed while the verifier owns the path.
    pub(crate) fn begin_check(&mut self) {
        self.clean_on_drop = false;
    }

    pub(crate) fn retained(&self, cause: AppError) -> AppError {
        self.stage.retained(cause)
    }

    pub(crate) async fn close(mut self) -> Result<(), AppError> {
        // Keep the marker until the registered tree is removed. Cleanup Git
        // commands also use the path and can themselves lose their receipt.
        self.clean_on_drop = false;
        let stage = self.stage.clone();
        tokio::spawn(async move { stage.clean().await })
            .await
            .map_err(|_| violation("Could not clean verifier checkout"))
            .and_then(|result| result)
            .map_err(|error| self.retained(error))
    }
}

impl Drop for VerificationCheckout {
    fn drop(&mut self) {
        if self.clean_on_drop {
            let Ok(runtime) = tokio::runtime::Handle::try_current() else {
                return;
            };
            let stage = self.stage.clone();
            runtime.spawn(async move {
                if let Err(error) = stage.clean().await {
                    tracing::warn!(code = ?error.code, "Could not clean retained verifier checkout");
                }
            });
        }
    }
}

pub(super) async fn reconcile(
    data: &Path,
    project_id: &str,
    project: &Path,
    provider: &Arc<dyn IsolationProvider>,
    exec: &ExecServices,
) -> Result<(), AppError> {
    path::run_id(project_id)?;
    let Some((dir, _)) = path::existing(data, &format!("{ROOT}/{project_id}"))? else {
        return Ok(());
    };
    let git = Arc::new(project_git(exec, project).await?);
    for entry in fs::read_dir(dir).map_err(file_error)? {
        let entry = entry.map_err(file_error)?;
        if entry
            .file_name()
            .to_str()
            .is_some_and(|name| path::run_id(name).is_ok())
        {
            let dir = path::root(&entry.path())?;
            match fs::symlink_metadata(dir.join(IN_USE)) {
                Ok(_) => continue,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
                Err(error) => return Err(file_error(error)),
            }
            Staging {
                checkout: CardCheckout {
                    project: project.to_owned(),
                    path: dir.join("tree"),
                    base_sha: String::new(),
                    harvest_ref: String::new(),
                    shadow_index: None,
                },
                dir,
                provider: provider.clone(),
                exec: exec.clone(),
                git: git.clone(),
            }
            .clean()
            .await?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_marker_initialization_leaves_no_owner_for_recovery() -> std::io::Result<()> {
        let dir = tempfile::tempdir()?;
        for partial in [b"{".as_slice(), br#"{"runId":"fixture"}"#] {
            let result = publish_owner(dir.path(), |f| {
                f.write_all(partial)?;
                Err(std::io::Error::other("injected write or sync failure"))
            });
            assert!(result.is_err());
            assert!(fs::read_dir(dir.path())?.next().is_none());
        }
        fs::write(dir.path().join(IN_USE), b"original owner")?;
        assert!(publish_owner(dir.path(), |f| f.write_all(b"other owner")).is_err());
        assert_eq!(fs::read(dir.path().join(IN_USE))?, b"original owner");
        Ok(())
    }
}
