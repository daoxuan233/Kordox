use std::{
    collections::BTreeSet,
    fs, io,
    path::{Path, PathBuf},
};

use crate::{
    approval::guard::{desktop_owner, Action, Guard},
    error::{AppError, ErrorCode},
    ipc::dto::{OrchestrationState, ProjectWorktreeDiscardReq, ProjectWorktreeView},
    sandbox::git::{git_sha_ok, WorktreeGit as IsolationGit},
    storage::{
        repo::m4_worktrees::{DiscardProof, WorktreeRecord},
        Storage,
    },
};

use super::{file_error, path, shadow, violation};

#[derive(Clone)]
pub struct WorktreeManager {
    pub(super) exec: arr_kernel_api::exec::ExecServices,
    data_dir: PathBuf,
    shared_baselines: Option<super::harvest_gate::SharedBaselines>,
}

impl WorktreeManager {
    pub fn with_exec(mut self, exec: arr_kernel_api::exec::ExecServices) -> Self {
        self.exec = exec;
        self
    }

    pub fn with_baselines(mut self, baselines: super::harvest_gate::SharedBaselines) -> Self {
        self.shared_baselines = Some(baselines);
        self
    }

    pub fn new(data_dir: &Path) -> Self {
        Self {
            exec: Default::default(),
            data_dir: data_dir.to_owned(),
            shared_baselines: None,
        }
    }

    // The checkout is a seed source only. The worker still writes to its span sandbox.
    pub(crate) async fn seed_root(
        &self,
        storage: &Storage,
        project_id: &str,
        root: &Path,
        run: &str,
    ) -> Result<PathBuf, AppError> {
        let _guard = storage.lock_project(project_id).await?;
        Ok(self.run_checkout(storage, root, run, true).await?.0)
    }

    /// Caller holds the project lock for checkout creation and branch access.
    pub(super) async fn run_checkout(
        &self,
        storage: &Storage,
        root: &Path,
        run: &str,
        legacy: bool,
    ) -> Result<(PathBuf, String), AppError> {
        let root = path::root(root)?;
        let git = project_git(&self.exec, &root).await?;
        if let Some(row) = storage.worktree(run).await? {
            let _common_lock = match &self.shared_baselines {
                Some(baselines) => Some(super::harvest_gate::lock_common(baselines, &git).await?),
                None => None,
            };
            let (checkout, git) = self.open_checkout(&row, &root, &git).await?;
            let current = head(&git).await?;
            if (legacy && current != row.base_sha)
                || !git
                    .command(&["status", "--porcelain", "-z"])
                    .await?
                    .is_empty()
            {
                return Err(conflict("隔离工作树已有外部修改，无法作为干净的种子。"));
            }
            return Ok((checkout, current));
        }
        let branch = owned_branch(run)?;
        let checkout = self.checkout_path(&root, run, true)?;
        if path::existing(checkout.parent().ok_or_else(invalid_checkout)?, run)?.is_some() {
            return Err(invalid_checkout());
        }
        // Hold CommonLock only across Git/snapshot mutations—never across SQLite writes—so
        // SQLite -> CommonLock callers (e.g. sandbox_merge_outputs) remain strictly acyclic.
        let (base, relock) = {
            let common_lock = match &self.shared_baselines {
                Some(baselines) => Some(super::harvest_gate::lock_common(baselines, &git).await?),
                None => None,
            };
            let base = head(&git).await?;
            git.command(&["worktree", "add", "-b", &branch, text(&checkout)?, &base])
                .await?;
            let relock = common_lock.as_ref().map(|lock| lock.reacquire_handle());
            if let Some(lock) = common_lock {
                if let Err(error) = lock.sync_created_branch(&branch, &base) {
                    let _ = remove(&git, &checkout, &branch, &base).await;
                    return Err(error);
                }
            }
            (base, relock)
        };
        let result = storage
            .record_worktree(run.to_owned(), branch.clone(), base.clone())
            .await;
        if result.is_err() {
            let _common_lock = match relock {
                Some(handle) => Some(handle.lock().await),
                None => None,
            };
            if let Err(error) = remove(&git, &checkout, &branch, &base).await {
                tracing::warn!(run, code = ?error.code, "Could not clean up an unregistered worktree");
            } else if let Some(lock) = &_common_lock {
                let _ = lock.sync_removed_branch(&branch);
            }
        }
        result?;
        Ok((checkout, base))
    }

    /// Caller holds the project lock; only reset the registered run checkout.
    pub(super) async fn reset_run_checkout(
        &self,
        storage: &Storage,
        root: &Path,
        run: &str,
    ) -> Result<(), AppError> {
        let Some(row) = storage.worktree(run).await? else {
            return Ok(());
        };
        let root = path::root(root)?;
        let git = project_git(&self.exec, &root).await?;
        let (_, linked) = self.open_checkout(&row, &root, &git).await?;
        if !git_sha_ok(&row.base_sha) {
            return Err(invalid_checkout());
        }
        let common_lock = match &self.shared_baselines {
            Some(baselines) => Some(super::harvest_gate::lock_common(baselines, &git).await?),
            None => None,
        };
        linked.command(&["reset", "--hard", &row.base_sha]).await?;
        if head(&linked).await? != row.base_sha {
            return Err(invalid_checkout());
        }
        if let Some(lock) = common_lock {
            lock.sync_created_branch(&row.branch, &row.base_sha)?;
        }
        Ok(())
    }

    pub async fn list(
        &self,
        storage: &Storage,
        project_id: String,
    ) -> Result<Vec<ProjectWorktreeView>, AppError> {
        storage
            .worktrees(project_id)
            .await?
            .into_iter()
            .map(|row| {
                path::run_id(&row.run_id)?;
                Ok(ProjectWorktreeView {
                    id: row.run_id.clone(),
                    project_id: row.project_id,
                    path: text(&self.data_dir.join("worktrees").join(&row.run_id))?.into(),
                    run_id: row.run_id,
                    branch: row.branch,
                    base_sha: row.base_sha,
                    run_state: row.run_state,
                    created_at: row.created_at,
                    discarded_at: row.discarded_at,
                })
            })
            .collect()
    }

    pub async fn discard(
        &self,
        storage: &Storage,
        req: ProjectWorktreeDiscardReq,
    ) -> Result<(), AppError> {
        self.discard_with_snapshot_as(storage, desktop_owner(), req, false)
            .await
    }

    pub async fn discard_as(
        &self,
        storage: &Storage,
        actor: arr_kernel_api::ActorContext,
        req: ProjectWorktreeDiscardReq,
    ) -> Result<(), AppError> {
        self.discard_with_snapshot_as(storage, actor, req, false)
            .await
    }

    pub async fn discard_with_snapshot_as(
        &self,
        storage: &Storage,
        actor: arr_kernel_api::ActorContext,
        req: ProjectWorktreeDiscardReq,
        snapshot: bool,
    ) -> Result<(), AppError> {
        let manager = self.clone();
        let storage = storage.clone();
        // A closed IPC caller must not interrupt Git cleanup before the receipt.
        tokio::spawn(async move {
            let guard = Guard::new(actor, Action::DiscardWorktree { snapshot }, req.worktree_id);
            let project = if guard.actor.channel().is_companion() {
                storage.precheck_discard(guard.clone()).await?
            } else {
                storage
                    .worktree(&guard.action.target_id)
                    .await?
                    .map(|row| row.project_id)
            };
            let lock = async {
                Ok(match project {
                    Some(project) => Some((project.clone(), storage.lock_project(&project).await?)),
                    None => None,
                })
            }
            .await;
            let lock = match lock {
                Ok(lock) => lock,
                Err(error) => return storage.guarded(guard, move |_, _| Err(error)).await,
            };
            let runtime = tokio::runtime::Handle::current();
            let capture =
                snapshot.then(|| -> crate::storage::repo::m4_worktrees::DiscardCapture {
                    let worker = manager.clone();
                    let rt = runtime.clone();
                    Box::new(move |row, root, head, prior| {
                        worker.capture_discard(&rt, row, Path::new(root), head, prior)
                    })
                });
            storage
                .discard_worktree(
                    guard,
                    req.confirm,
                    lock,
                    capture,
                    move |row, root, expected_head, proof| {
                        let (root, git, checkout, common_lock) = runtime.block_on(async {
                            let root = path::root(Path::new(root))?;
                            let git = project_git(&manager.exec, &root).await?;
                            if row.branch != owned_branch(&row.run_id)? {
                                return Err(invalid_checkout());
                            }
                            let common_lock = match &manager.shared_baselines {
                                Some(baselines) => {
                                    Some(super::harvest_gate::lock_common(baselines, &git).await?)
                                }
                                None => None,
                            };
                            let checkout = manager.checkout_path(&root, &row.run_id, false)?;
                            if path::existing(
                                checkout.parent().ok_or_else(invalid_checkout)?,
                                &row.run_id,
                            )?
                            .is_some()
                            {
                                manager.open_checkout(row, &root, &git).await?;
                            }
                            Ok::<_, AppError>((root, git, checkout, common_lock))
                        })?;
                        if let Some(proof) = proof {
                            manager.remove_protected(
                                &runtime,
                                &git,
                                &root,
                                row,
                                expected_head,
                                &proof,
                            )?;
                        } else {
                            runtime.block_on(remove(
                                &git,
                                &checkout,
                                &row.branch,
                                expected_head,
                            ))?;
                        }
                        if let Some(lock) = common_lock {
                            lock.sync_removed_branch(&row.branch)?;
                        }
                        Ok(())
                    },
                )
                .await
        })
        .await
        .map_err(|_| invalid_checkout())?
    }

    pub(super) async fn merge_target(
        &self,
        storage: &Storage,
        project_id: &str,
        root: &Path,
        id: &str,
    ) -> Result<
        (
            PathBuf,
            IsolationGit,
            Option<super::harvest_gate::CommonLock>,
        ),
        AppError,
    > {
        let row = storage
            .worktree(id)
            .await?
            .filter(|row| row.project_id == project_id && row.discarded_at.is_none())
            .ok_or_else(missing)?;
        require_terminal(row.run_state)?;
        let git = project_git(&self.exec, root).await?;
        let common_lock = match &self.shared_baselines {
            Some(baselines) => Some(super::harvest_gate::lock_common(baselines, &git).await?),
            None => None,
        };
        let (checkout, linked) = self.open_checkout(&row, root, &git).await?;
        Ok((checkout, linked, common_lock))
    }

    fn checkout_path(&self, project: &Path, run: &str, create: bool) -> Result<PathBuf, AppError> {
        path::run_id(run)?;
        let data = path::root(&self.data_dir)?;
        let base = data.join("worktrees");
        if path::within(&base, project) || path::within(project, &base) {
            return Err(violation(
                "Worktrees directory overlaps the registered project",
            ));
        }
        let base = if create {
            path::ensure_dirs(&data, "worktrees")?
        } else {
            path::root(&base)?
        };
        Ok(base.join(run))
    }

    async fn open_checkout(
        &self,
        row: &WorktreeRecord,
        root: &Path,
        git: &IsolationGit,
    ) -> Result<(PathBuf, IsolationGit), AppError> {
        if row.discarded_at.is_some() || row.branch != owned_branch(&row.run_id)? {
            return Err(invalid_checkout());
        }
        let checkout = path::root(&self.checkout_path(root, &row.run_id, false)?)?;
        // A linked checkout has a plain .git file, not an independent repository.
        if !path::existing(&checkout, ".git")?.is_some_and(|(_, meta)| meta.is_file()) {
            return Err(invalid_checkout());
        }
        let linked = project_git(&self.exec, &checkout).await?;
        let branch = format!("refs/heads/{}", row.branch);
        let list = git
            .command(&["worktree", "list", "--porcelain", "-z"])
            .await?;
        let owns = list.split(|b| *b == 0).collect::<Vec<_>>();
        if !owns.split(|field| field.is_empty()).any(|fields| {
            fields
                .first()
                .and_then(|field| field.strip_prefix(b"worktree "))
                .and_then(|name| std::str::from_utf8(name).ok())
                .and_then(|name| dunce::canonicalize(name).ok())
                .is_some_and(|name| path::same(&name, &checkout))
                && fields.contains(&format!("branch {branch}").as_bytes())
        }) || parse_git_text(&linked.command(&["symbolic-ref", "HEAD"]).await?)? != branch
        {
            return Err(invalid_checkout());
        }
        Ok((checkout, linked))
    }
}

pub(super) async fn project_git(
    exec: &arr_kernel_api::exec::ExecServices,
    root: &Path,
) -> Result<IsolationGit, AppError> {
    path::existing(root, ".git")?.ok_or_else(invalid_checkout)?;
    exec.process()?;
    IsolationGit::open(exec, root).await.map_err(|error| {
        if arr_kernel_api::exec::tree_unconfirmed(&error) {
            error
        } else {
            invalid_checkout()
        }
    })
}

pub(super) async fn head(git: &IsolationGit) -> Result<String, AppError> {
    let output = git
        .command(&["rev-parse", "--verify", "HEAD^{commit}"])
        .await?;
    let sha = parse_git_text(&output)?;
    if !git_sha_ok(sha) {
        return Err(invalid_checkout());
    }
    Ok(sha.into())
}

pub(super) async fn merge_head(git: &IsolationGit) -> Result<String, AppError> {
    match head(git).await {
        Ok(sha) => Ok(sha),
        Err(error) => {
            let reference = git.command(&["symbolic-ref", "HEAD"]).await?;
            let name = parse_git_text(&reference)?;
            if !name.starts_with("refs/heads/")
                || !git
                    .command(&["for-each-ref", "--format=%(refname)", name])
                    .await?
                    .is_empty()
            {
                return Err(error);
            }
            match parse_git_text(&git.command(&["rev-parse", "--show-object-format"]).await?)? {
                "sha1" => Ok("0".repeat(40)),
                "sha256" => Ok("0".repeat(64)),
                _ => Err(error),
            }
        }
    }
}

impl WorktreeManager {
    fn capture_discard(
        &self,
        rt: &tokio::runtime::Handle,
        row: &WorktreeRecord,
        root: &Path,
        head: &str,
        prior: Option<&[serde_json::Value]>,
    ) -> Result<DiscardProof, AppError> {
        let id = &row.run_id;
        let reference = shadow::reference(shadow::DISCARD, id, true)?;
        let missing = || shadow::missing(&reference);
        if let Some(audits) = prior {
            let Some(first) = audits.first().filter(|d| !d["shadowRef"].is_null()) else {
                let mut err = AppError::new(
                    ErrorCode::InvalidArgument,
                    "Worktree was discarded without a snapshot",
                );
                err.detail = Some(
                    serde_json::json!({"field":"snapshot","reason":"discarded_without_snapshot"}),
                );
                return Err(err);
            };
            let sha = first["shadowSha"]
                .as_str()
                .filter(|s| git_sha_ok(s))
                .ok_or_else(missing)?
                .to_owned();
            if audits
                .iter()
                .any(|a| a["shadowRef"] != reference || a["shadowSha"] != sha)
            {
                return Err(missing());
            }
            let root = path::root(root).map_err(|_| missing())?;
            rt.block_on(project_git(&self.exec, &root))
                .map_err(|_| missing())?;
            shadow::Git::new(&self.exec, rt, &root)
                .verify(&shadow::Snapshot {
                    reference: reference.clone(),
                    sha: sha.clone(),
                })
                .map_err(|_| missing())?;
            return Ok(DiscardProof {
                reference,
                sha,
                replaced: None,
                on_abort: None,
            });
        }
        let root = path::root(root)?;
        let git = rt.block_on(project_git(&self.exec, &root))?;
        let _lock = self
            .shared_baselines
            .as_ref()
            .map(|s| rt.block_on(super::harvest_gate::lock_common(s, &git)))
            .transpose()?;
        let (checkout, linked) = rt.block_on(self.open_checkout(row, &root, &git))?;
        if rt.block_on(self::head(&linked))? != head {
            return Err(conflict("Worktree head changed"));
        }
        let files = inventory(&checkout)?;
        let snapshot = shadow::Git::new(&self.exec, rt, &checkout).discard_candidate(
            &self.data_dir,
            id,
            head,
            &files,
        )?;
        let replaced = shadow::Git::new(&self.exec, rt, &root).publish_discard(&snapshot)?;
        let exec = self.exec.clone();
        let runtime = rt.clone();
        Ok(DiscardProof {
            reference,
            sha: snapshot.sha.clone(),
            replaced,
            on_abort: Some(Box::new(move || {
                if shadow::Git::new(&exec, &runtime, &root)
                    .delete(&snapshot)
                    .is_err()
                {
                    tracing::warn!("Pending discard snapshot needs reconciliation");
                }
            })),
        })
    }

    fn remove_protected(
        &self,
        rt: &tokio::runtime::Handle,
        git: &IsolationGit,
        root: &Path,
        row: &WorktreeRecord,
        base: &str,
        proof: &DiscardProof,
    ) -> Result<(), AppError> {
        let run = &row.run_id;
        let checkout = self.checkout_path(root, run, false)?;
        let parent = checkout.parent().ok_or_else(invalid_checkout)?;
        let common =
            rt.block_on(git.command(&["rev-parse", "--path-format=absolute", "--git-common-dir"]))?;
        let common = path::root(Path::new(parse_git_text(&common)?))?;
        let reference = format!("refs/heads/{}", row.branch);
        let branch = rt.block_on(git.command(&[
            "for-each-ref",
            "--format=%(refname)%00%(objectname)%00%(symref)",
            &reference,
        ]))?;
        let list = rt.block_on(git.command(&["worktree", "list", "--porcelain", "-z"]))?;
        let fields = list.split(|b| *b == 0).collect::<Vec<_>>();
        let mut registered = false;
        for group in fields.split(|s| s.is_empty()) {
            let Some(name) = group.first().and_then(|s| s.strip_prefix(b"worktree ")) else {
                continue;
            };
            let same = path::same(Path::new(parse_git_text(name)?), &checkout);
            let ours = group.contains(&format!("branch {reference}").as_bytes());
            if same != ours || (same && registered) {
                return Err(invalid_checkout());
            }
            registered |= same;
        }
        let prefix = format!(".discard-stage-{run}-");
        let stage = isolated(parent, &prefix)?;
        let admin_prefix = format!(".discard-admin-{run}-");
        let pending_admin = isolated(&common, &admin_prefix)?;
        let active = !absent(&checkout)?;
        if !registered && !active && stage.is_none() && pending_admin.is_none() && branch.is_empty()
        {
            return Ok(());
        }
        if !git_sha_ok(base) || parse_git_text(&branch)? != format!("{reference}\0{base}\0") {
            return Err(conflict("Worktree branch has changed"));
        }
        if (active && stage.is_some())
            || (pending_admin.is_some() && registered)
            || (!registered && (active || stage.is_some()))
        {
            return Err(conflict("Worktree isolation state is ambiguous"));
        }
        let admin = registration(&common, &checkout, pending_admin.as_deref())?;
        if registered != admin.is_some() && pending_admin.is_none() {
            return Err(invalid_checkout());
        }
        let snapshot = shadow::Snapshot {
            reference: proof.reference.clone(),
            sha: proof.sha.clone(),
        };
        shadow::Git::new(&self.exec, rt, root)
            .verify(&snapshot)
            .map_err(|_| shadow::missing(&proof.reference))?;
        if active || stage.is_some() {
            let original = admin.as_ref().ok_or_else(invalid_checkout)?;
            let staged =
                stage.unwrap_or_else(|| parent.join(format!("{prefix}{}", crate::ids::new_id())));
            let source = if active { &checkout } else { &staged };
            check_pointer(source, &checkout, original)?;
            if active {
                if !absent(&staged)? {
                    return Err(invalid_checkout());
                }
                fs::rename(&checkout, &staged).map_err(file_error)?;
            }
            let verified = (|| {
                let files = inventory(&staged)?;
                let handles = protect(&staged, &files)?;
                check_pointer(&staged, &checkout, original)?;
                let candidate = shadow::Git::new(&self.exec, rt, &staged).discard_candidate(
                    &self.data_dir,
                    run,
                    base,
                    &files,
                )?;
                if candidate.sha != proof.sha
                    || inventory(&staged)? != files
                    || !absent(&checkout)?
                    || !points_back(original, original, &checkout)?
                {
                    return Err(invalid_checkout());
                }
                Ok((files, handles))
            })();
            let (files, handles) = match verified {
                Ok(result) => result,
                Err(_) => {
                    if absent(&checkout)? {
                        fs::rename(&staged, &checkout)
                            .map_err(|_| conflict("Could not restore isolated worktree"))?;
                    }
                    return Err(conflict("Worktree changed after the discard snapshot"));
                }
            };
            // Never recursively delete unknown content. A late addition prevents rmdir.
            for name in files.iter().map(String::as_str).chain([".git"]) {
                fs::remove_file(staged.join(name)).map_err(file_error)?;
            }
            drop(handles);
            remove_empty_dirs(&staged)?;
        }
        let gone = || Ok::<_, AppError>(absent(&checkout)? && isolated(parent, &prefix)?.is_none());
        if !gone()? {
            return Err(invalid_checkout());
        }
        if let Some(original) = admin {
            let slot = match pending_admin {
                Some(slot) => slot,
                None => {
                    let slot = common.join(format!("{admin_prefix}{}", crate::ids::new_id()));
                    fs::create_dir(&slot).map_err(file_error)?;
                    let dest = slot.join(original.file_name().ok_or_else(invalid_checkout)?);
                    fs::rename(&original, &dest).map_err(file_error)?;
                    slot
                }
            };
            let staged = slot.join(original.file_name().ok_or_else(invalid_checkout)?);
            if !absent(&original)? || !gone()? || !points_back(&staged, &original, &checkout)? {
                if absent(&original)? && fs::rename(&staged, &original).is_ok() {
                    let _ = fs::remove_dir(&slot);
                }
                return Err(invalid_checkout());
            }
            fs::remove_dir_all(&staged).map_err(file_error)?;
            fs::remove_dir(slot).map_err(file_error)?;
        }
        if !gone()?
            || isolated(&common, &admin_prefix)?.is_some()
            || rt.block_on(git.checked_out(&reference))?
        {
            return Err(invalid_checkout());
        }
        rt.block_on(git.command(&["update-ref", "--no-deref", "-d", &reference, base]))?;
        Ok(())
    }
}

fn absent(p: &Path) -> Result<bool, AppError> {
    match fs::symlink_metadata(p) {
        Ok(_) => Ok(false),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(true),
        Err(e) => Err(file_error(e)),
    }
}

fn isolated(parent: &Path, prefix: &str) -> Result<Option<PathBuf>, AppError> {
    let mut found = None;
    for entry in fs::read_dir(parent).map_err(file_error)? {
        let entry = entry.map_err(file_error)?;
        let name = entry.file_name();
        if let Some(id) = name.to_string_lossy().strip_prefix(prefix) {
            path::run_id(id)?;
            if found.replace(path::root(&entry.path())?).is_some() {
                return Err(invalid_checkout());
            }
        }
    }
    Ok(found)
}

fn inventory(root: &Path) -> Result<BTreeSet<String>, AppError> {
    let root = path::root(root)?;
    let mut files = BTreeSet::new();
    let mut dirs = vec![root.clone()];
    while let Some(dir) = dirs.pop() {
        for entry in fs::read_dir(dir).map_err(file_error)? {
            let p = entry.map_err(file_error)?.path();
            let info = fs::symlink_metadata(&p).map_err(file_error)?;
            path::plain(&info)?;
            if p == root.join(".git") && info.is_file() {
                continue;
            }
            let rel = text(p.strip_prefix(&root).map_err(|_| invalid_checkout())?)?
                .replace(std::path::MAIN_SEPARATOR, "/");
            path::project_file(&rel)?;
            if info.is_dir() {
                dirs.push(p);
            } else {
                files.insert(rel);
            }
        }
    }
    Ok(files)
}

fn protect(stage: &Path, files: &BTreeSet<String>) -> Result<Vec<fs::File>, AppError> {
    files
        .iter()
        .map(String::as_str)
        .chain([".git"])
        .map(|name| {
            let mut open = fs::File::options();
            open.read(true);
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                // FILE_SHARE_READ | FILE_SHARE_DELETE: reject existing and new writers.
                open.share_mode(1 | 4);
            }
            let handle = open.open(stage.join(name)).map_err(file_error)?;
            #[cfg(not(windows))]
            {
                // An advisory lock alone cannot exclude uncooperative open writers.
                if name != ".git" {
                    return Err(invalid_checkout());
                }
            }
            Ok(handle)
        })
        .collect()
}

fn remove_empty_dirs(dir: &Path) -> Result<(), AppError> {
    for entry in fs::read_dir(dir).map_err(file_error)? {
        let child = path::root(&entry.map_err(file_error)?.path())?;
        remove_empty_dirs(&child)?;
    }
    fs::remove_dir(dir).map_err(file_error)
}

fn pointer(file: &Path, base: &Path, prefix: &str) -> Result<PathBuf, AppError> {
    let meta = fs::symlink_metadata(file).map_err(file_error)?;
    path::plain(&meta)?;
    if !meta.is_file() || meta.len() > 32768 {
        return Err(invalid_checkout());
    }
    let raw = fs::read_to_string(file).map_err(file_error)?;
    let line = raw
        .strip_prefix(prefix)
        .and_then(|s| s.strip_suffix('\n'))
        .ok_or_else(invalid_checkout)?
        .trim_end_matches('\r');
    if line.contains(['\r', '\n', '\0']) {
        return Err(invalid_checkout());
    }
    let p = Path::new(line);
    let mut result = if p.is_absolute() {
        PathBuf::new()
    } else {
        base.to_owned()
    };
    let mut normal = false;
    for c in p.components() {
        use std::path::Component::*;
        match c {
            Normal(_) => {
                normal = true;
                result.push(c);
            }
            ParentDir if !p.is_absolute() && !normal && result.pop() => (),
            Prefix(_) | RootDir if p.is_absolute() => result.push(c),
            CurDir => (),
            _ => return Err(invalid_checkout()),
        }
    }
    Ok(result)
}

fn check_pointer(source: &Path, checkout: &Path, admin: &Path) -> Result<(), AppError> {
    path::root(source)?;
    if !path::same(&pointer(&source.join(".git"), checkout, "gitdir: ")?, admin) {
        return Err(invalid_checkout());
    }
    Ok(())
}

fn points_back(dir: &Path, original: &Path, checkout: &Path) -> Result<bool, AppError> {
    path::root(dir)?;
    Ok(path::same(
        &pointer(&dir.join("gitdir"), original, "")?,
        &checkout.join(".git"),
    ))
}

fn registration(
    common: &Path,
    checkout: &Path,
    staged: Option<&Path>,
) -> Result<Option<PathBuf>, AppError> {
    let admins = common.join("worktrees");
    if absent(&admins)? && staged.is_none() {
        return Ok(None);
    }
    path::root(&admins)?;
    let mut result = None;
    for entry in fs::read_dir(staged.unwrap_or(&admins)).map_err(file_error)? {
        let entry = entry.map_err(file_error)?;
        let original = admins.join(entry.file_name());
        if points_back(&entry.path(), &original, checkout)? {
            if result.replace(original).is_some() {
                return Err(invalid_checkout());
            }
        } else if staged.is_some() {
            return Err(invalid_checkout());
        }
    }
    if staged.is_some() && result.is_none() {
        return Err(invalid_checkout());
    }
    Ok(result)
}

async fn remove(
    git: &IsolationGit,
    checkout: &Path,
    branch: &str,
    base: &str,
) -> Result<(), AppError> {
    let reference = format!("refs/heads/{branch}");
    let output = git
        .command(&[
            "for-each-ref",
            "--format=%(refname)%00%(objectname)%00%(symref)",
            &reference,
        ])
        .await?;
    let registrations = git
        .command(&["worktree", "list", "--porcelain", "-z"])
        .await?;
    let registered = registrations.split(|b| *b == 0).any(|field| {
        field
            .strip_prefix(b"worktree ")
            .and_then(|p| std::str::from_utf8(p).ok())
            .is_some_and(|p| path::same(Path::new(p), checkout))
    });
    if !registered && !checkout.try_exists().map_err(super::file_error)? && output.is_empty() {
        return Ok(());
    }
    if !git_sha_ok(base) || parse_git_text(&output)? != format!("{reference}\0{base}\0") {
        return Err(conflict("隔离分支已移动；为保护提交，未丢弃工作树。"));
    }
    if registered {
        git.command(&["worktree", "remove", "--force", text(checkout)?])
            .await?;
    } else if checkout.try_exists().map_err(super::file_error)? {
        return Err(invalid_checkout());
    }
    if git.checked_out(&reference).await? {
        return Err(invalid_checkout());
    }
    git.command(&["update-ref", "--no-deref", "-d", &reference, base])
        .await?;
    Ok(())
}

pub(super) fn owned_branch(run: &str) -> Result<String, AppError> {
    path::run_id(run)?;
    // Use the random UUID suffix rather than the shared time prefix of UUIDv7.
    let short = run[19..].replace('-', "");
    Ok(format!("arrangement/wt-{short}"))
}

pub(crate) fn require_terminal(state: OrchestrationState) -> Result<(), AppError> {
    use OrchestrationState::{Cancelled, Completed, Failed};
    if matches!(state, Completed | Failed | Cancelled) {
        Ok(())
    } else {
        Err(AppError::new(
            ErrorCode::OrchInvalidTransition,
            "请等待会话结束后再合入或丢弃工作树。",
        ))
    }
}

pub(super) fn conflict(message: impl Into<String>) -> AppError {
    AppError::new(ErrorCode::MergeConflict, message)
}

fn missing() -> AppError {
    AppError::new(ErrorCode::NotFound, "Project worktree was not found")
}

fn invalid_checkout() -> AppError {
    AppError::new(
        ErrorCode::ProjectPathInvalid,
        "Git 工作树不存在或不属于该项目。",
    )
}

fn parse_git_text(bytes: &[u8]) -> Result<&str, AppError> {
    std::str::from_utf8(bytes)
        .map(|s| s.trim_end_matches(['\r', '\n']))
        .map_err(|_| invalid_checkout())
}

fn text(path: &Path) -> Result<&str, AppError> {
    path.to_str().ok_or_else(invalid_checkout)
}
