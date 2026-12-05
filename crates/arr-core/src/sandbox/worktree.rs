use std::path::{Path, PathBuf};

use crate::{
    error::{AppError, ErrorCode},
    ipc::dto::{OrchestrationState, ProjectWorktreeDiscardReq, ProjectWorktreeView},
    sandbox::git::{git_sha_ok, WorktreeGit as IsolationGit},
    storage::{repo::m4_worktrees::WorktreeRecord, Storage},
};

use super::{path, violation};

#[derive(Clone)]
pub struct WorktreeManager {
    data_dir: PathBuf,
}

impl WorktreeManager {
    pub fn new(data_dir: &Path) -> Self {
        Self {
            data_dir: data_dir.to_owned(),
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
        let root = path::root(root)?;
        let git = project_git(&root).await?;
        if let Some(row) = storage.worktree(run).await? {
            let (checkout, git) = self.open_checkout(&row, &root, &git).await?;
            if head(&git).await? != row.base_sha
                || !git
                    .command(&["status", "--porcelain", "-z"])
                    .await?
                    .is_empty()
            {
                return Err(conflict("隔离工作树已有外部修改，无法作为干净的种子。"));
            }
            return Ok(checkout);
        }
        let branch = owned_branch(run)?;
        let checkout = self.checkout_path(&root, run, true)?;
        if path::existing(checkout.parent().ok_or_else(invalid_checkout)?, run)?.is_some() {
            return Err(invalid_checkout());
        }
        let base = head(&git).await?;
        git.command(&["worktree", "add", "-b", &branch, text(&checkout)?, &base])
            .await?;
        let result = storage
            .record_worktree(run.to_owned(), branch.clone(), base.clone())
            .await;
        if result.is_err() {
            if let Err(error) = remove(&git, &checkout, &branch, &base).await {
                tracing::warn!(run, code = ?error.code, "Could not clean up an unregistered worktree");
            }
        }
        result?;
        Ok(checkout)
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
        if !req.confirmed {
            return Err(AppError::new(
                ErrorCode::BridgeConfirmRequired,
                "请明确确认丢弃隔离工作树及其中未提交的文件。",
            ));
        }
        let manager = self.clone();
        let storage = storage.clone();
        // A closed IPC caller must not interrupt Git cleanup before the receipt.
        tokio::spawn(async move {
            let id = req.worktree_id;
            let row = storage.worktree(&id).await?.ok_or_else(missing)?;
            let _guard = storage.lock_project(&row.project_id).await?;
            let row = storage.worktree(&id).await?.ok_or_else(missing)?;
            if row.discarded_at.is_some() {
                return Ok(());
            }
            require_terminal(row.run_state)?;
            let project = storage
                .get_project(&row.project_id)
                .await?
                .ok_or_else(missing)?;
            let root = path::root(Path::new(&project.project.root_path))?;
            let git = project_git(&root).await?;
            let (checkout, _) = manager.open_checkout(&row, &root, &git).await?;
            remove(&git, &checkout, &row.branch, &row.base_sha).await?;
            storage.discard_worktree(id).await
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
    ) -> Result<(PathBuf, IsolationGit), AppError> {
        let row = storage
            .worktree(id)
            .await?
            .filter(|row| row.project_id == project_id && row.discarded_at.is_none())
            .ok_or_else(missing)?;
        require_terminal(row.run_state)?;
        let git = project_git(root).await?;
        self.open_checkout(&row, root, &git).await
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
        let linked = project_git(&checkout).await?;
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

pub(super) async fn project_git(root: &Path) -> Result<IsolationGit, AppError> {
    path::existing(root, ".git")?.ok_or_else(invalid_checkout)?;
    IsolationGit::open(root)
        .await
        .map_err(|_| invalid_checkout())
}

async fn head(git: &IsolationGit) -> Result<String, AppError> {
    let output = git
        .command(&["rev-parse", "--verify", "HEAD^{commit}"])
        .await?;
    let sha = parse_git_text(&output)?;
    if !git_sha_ok(sha) {
        return Err(invalid_checkout());
    }
    Ok(sha.into())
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
    if !git_sha_ok(base) || parse_git_text(&output)? != format!("{reference}\0{base}\0") {
        return Err(conflict("隔离分支已移动；为保护提交，未丢弃工作树。"));
    }
    git.command(&["worktree", "remove", "--force", text(checkout)?])
        .await?;
    if git.checked_out(&reference).await? {
        return Err(invalid_checkout());
    }
    git.command(&["update-ref", "--no-deref", "-d", &reference, base])
        .await?;
    Ok(())
}

fn owned_branch(run: &str) -> Result<String, AppError> {
    path::run_id(run)?;
    // Use the random UUID suffix rather than the shared time prefix of UUIDv7.
    let short = run[19..].replace('-', "");
    Ok(format!("arrangement/wt-{short}"))
}

pub(super) fn require_terminal(state: OrchestrationState) -> Result<(), AppError> {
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
