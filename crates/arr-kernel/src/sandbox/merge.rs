use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
};

use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;

use super::{
    file_error, path, shadow, violation,
    worktree::{conflict, project_git, require_terminal, WorktreeManager},
    Attempt, FilesystemSandboxStore, SeedEntry,
};
use crate::{
    approval::{
        confirm,
        guard::{Action, Guard},
    },
    error::{AppError, ErrorCode},
    ids::new_id,
    ipc::dto::{
        ExecutionMode, MergeRollbackReq, SandboxChangeKind, SandboxMergePreviewReq,
        SandboxMergePreviewRes, SandboxMergeRecoverReq, SandboxMergeReq, SandboxMergeRes,
    },
    projects::write_lock::ProjectWriteLock,
    storage::{
        repo::{
            m4_worktrees::{merge_attempt, MergeAttempt},
            sandbox_merges as records,
        },
        Storage,
    },
};
use arr_kernel_api::{ActorContext, Authorization, ConfirmReason};
use arr_types::redact::Redactor;
use rusqlite::OptionalExtension;
use serde_json::{json, Value};

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
pub(super) enum GitFileMode {
    #[serde(rename = "100644")]
    Regular,
    #[serde(rename = "100755")]
    Executable,
    #[serde(rename = "120000")]
    Symlink,
}

impl GitFileMode {
    pub(super) fn from_tree(raw: &[u8]) -> Result<Self, AppError> {
        match raw.split(|b| *b == b' ').next() {
            Some(b"100644") => Ok(Self::Regular),
            Some(b"100755") => Ok(Self::Executable),
            Some(b"120000") => Ok(Self::Symlink),
            _ => Err(violation("Git harvest contains a non-regular file mode")),
        }
    }

    fn matches_disk(self, disk: &Path) -> Result<bool, AppError> {
        if self == Self::Symlink {
            return Ok(fs::symlink_metadata(disk)
                .map_err(file_error)?
                .file_type()
                .is_symlink());
        }
        Ok(disk_mode(disk)?.is_none_or(|mode| mode == self))
    }

    pub(super) fn permissions(self, perms: fs::Permissions) -> fs::Permissions {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = perms.mode();
            fs::Permissions::from_mode(match self {
                Self::Regular | Self::Symlink => mode & !0o111,
                Self::Executable if mode & 0o100 != 0 => mode,
                Self::Executable => mode | ((mode & 0o444) >> 2) | 0o100,
            })
        }
        #[cfg(not(unix))]
        {
            perms
        }
    }
}

pub(super) fn disk_mode(_path: &Path) -> Result<Option<GitFileMode>, AppError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        Ok(Some(
            if fs::metadata(_path)
                .map_err(file_error)?
                .permissions()
                .mode()
                & 0o100
                != 0
            {
                GitFileMode::Executable
            } else {
                GitFileMode::Regular
            },
        ))
    }
    #[cfg(not(unix))]
    Ok(None)
}

#[derive(Clone, Copy, Default, serde::Deserialize, serde::Serialize)]
pub(super) struct GitModes {
    pub before: Option<GitFileMode>,
    pub after: Option<GitFileMode>,
}

#[derive(serde::Deserialize, serde::Serialize)]
pub(super) struct GitManifest {
    pub seed: Vec<SeedEntry>,
    pub git_modes: BTreeMap<String, GitModes>,
}

#[derive(serde::Deserialize)]
#[serde(untagged)]
enum Manifest {
    Git(GitManifest),
    Legacy(Vec<SeedEntry>),
}

impl SandboxMergeReq {
    pub fn from_wire(value: Value) -> Result<Self, AppError> {
        let invalid = || AppError::new(ErrorCode::InvalidArgument, "Invalid sandbox merge request");
        for field in [
            "runId",
            "taskCardId",
            "expectedOutputsDigest",
            "expectedTargetHead",
            "expectedTargetState",
            "idempotencyKey",
        ] {
            if value.get(field).and_then(Value::as_str).is_none() {
                return Err(invalid());
            }
        }
        if value.get("confirm").is_none_or(Value::is_null) {
            return Err(AppError::new(
                ErrorCode::ConfirmationRequired,
                "Confirm the reviewed sandbox merge",
            ));
        }
        let req: Self = serde_json::from_value(value).map_err(|_| invalid())?;
        req.validate()?;
        Ok(req)
    }

    fn selection(&self) -> SandboxMergePreviewReq {
        SandboxMergePreviewReq {
            run_id: self.run_id.clone(),
            task_card_id: self.task_card_id.clone(),
            attempt: self.attempt,
            target_worktree_id: self.target_worktree_id.clone(),
        }
    }

    fn validate(&self) -> Result<(), AppError> {
        validate_selection(&self.selection())?;
        if !(16..=128).contains(&self.idempotency_key.chars().count())
            || self
                .idempotency_key
                .chars()
                .any(|c| c.is_whitespace() || c.is_control())
            || !sha_ok(&self.expected_outputs_digest)
            || !sha_ok(&self.expected_target_state)
            || !(self.expected_target_head == "NON_GIT"
                || super::git::git_sha_ok(&self.expected_target_head))
        {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "Invalid sandbox merge key or expected digest",
            ));
        }
        if !sha_ok(&self.confirm.digest)
            || !matches!(
                self.confirm.reason,
                ConfirmReason::SandboxMerge | ConfirmReason::OutOfScopeMerge
            )
        {
            return Err(AppError::new(
                ErrorCode::ConfirmDigestMismatch,
                "Invalid sandbox confirmation",
            ));
        }
        Ok(())
    }
}

fn validate_selection(req: &SandboxMergePreviewReq) -> Result<(), AppError> {
    if req.task_card_id.trim().is_empty()
        || path::run_id(&req.run_id).is_err()
        || req.attempt == Some(0)
        || req
            .target_worktree_id
            .as_deref()
            .is_some_and(|id| path::run_id(id).is_err())
    {
        return Err(AppError::new(
            ErrorCode::InvalidArgument,
            "Invalid sandbox merge selection",
        ));
    }
    Ok(())
}

pub(super) fn hash(domain: &[u8], value: &Value) -> Result<String, AppError> {
    Ok(hex::encode(
        Sha256::new()
            .chain_update(domain)
            .chain_update(confirm::canonical_json(value).map_err(|error| {
                AppError::new(error.code, "Could not serialize sandbox merge digest input")
            })?)
            .finalize(),
    ))
}

fn reviewed(
    req: &SandboxMergePreviewReq,
    attempt: u32,
    outputs: &str,
    head: &str,
    state: &str,
    paths: &[String],
    allow_remerge: bool,
) -> Value {
    let approved: BTreeSet<_> = paths.iter().collect();
    json!({"runId":req.run_id,"taskCardId":req.task_card_id,"resolvedAttempt":attempt,"targetWorktreeId":req.target_worktree_id,
         "expectedOutputsDigest":outputs,"expectedTargetHead":head,"expectedTargetState":state,
         "approvedOutOfScopePaths":approved,"allowRemerge":allow_remerge})
}

struct Destination {
    project: String,
    root: PathBuf,
    target: PathBuf,
}
impl Destination {
    fn registered_text(&self) -> Result<&str, AppError> {
        dunce::simplified(&self.target)
            .to_str()
            .ok_or_else(|| violation("Target path is not Unicode"))
    }

    fn text(&self) -> Result<String, AppError> {
        path::root(&self.target)?
            .to_str()
            .map(str::to_owned)
            .ok_or_else(|| violation("Target path is not Unicode"))
    }
}

enum Reservation {
    Replay(SandboxMergeRes),
    Failed(AppError),
    Apply(
        Authorization,
        SandboxMergeRes,
        PathBuf,
        Vec<Change>,
        bool,
        String,
    ),
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PostManifest {
    entries: Vec<shadow::Entry>,
    written: Vec<String>,
    target_modes: bool,
}

impl Applied {
    fn post_manifest(&self, target_modes: bool) -> Result<(String, Value), AppError> {
        let written: Vec<_> = self.files.iter().map(|f| f.change.rel.clone()).collect();
        let image = shadow::Image::capture(&self.target, written.iter().map(String::as_str))?;
        for (file, entry) in self.files.iter().zip(&image.entries) {
            if entry.sha256.as_ref() != file.change.after.as_ref().map(|a| &a.1)
                || (cfg!(unix)
                    && file.change.modes.after.is_some()
                    && entry.git_mode != file.change.modes.after)
            {
                return Err(target_conflict(&entry.rel_path));
            }
        }
        Ok((
            image.state(true)?,
            json!(PostManifest {
                entries: image.entries,
                written,
                target_modes
            }),
        ))
    }
}

impl FilesystemSandboxStore {
    pub(crate) fn with_worktrees(self, manager: &WorktreeManager) -> Self {
        self.with_exec(manager.exec.clone())
    }

    async fn destination(
        &self,
        storage: &Storage,
        req: &SandboxMergePreviewReq,
    ) -> Result<Destination, AppError> {
        let run = storage.get_run_view(&req.run_id).await?;
        require_terminal(run.state)?;
        if run.execution != ExecutionMode::Sandbox {
            return Err(violation("Merge source is not a sandbox run"));
        }
        let record = storage
            .get_project(&run.project_id)
            .await?
            .filter(|p| p.archived_at.is_none())
            .ok_or_else(|| AppError::new(ErrorCode::NotFound, "Active project was not found"))?;
        let root = PathBuf::from(record.project.root_path);
        let target = req.target_worktree_id.as_ref().map_or_else(
            || root.clone(),
            |id| self.data_dir.join("worktrees").join(id),
        );
        Ok(Destination {
            project: run.project_id,
            root,
            target,
        })
    }

    async fn git_state(
        &self,
        storage: &Storage,
        req: &SandboxMergePreviewReq,
        dest: &Destination,
    ) -> Result<(String, Vec<u8>), AppError> {
        let root = path::root(&dest.root)?;
        let data = path::root(&self.data_dir)?;
        let (git, _common_lock) = if let Some(id) = &req.target_worktree_id {
            let (_, git, lock) = WorktreeManager::new(&data)
                .with_exec(self.exec.clone())
                .with_baselines(self.shared_baselines.clone())
                .merge_target(storage, &dest.project, &root, id)
                .await?;
            (git, lock)
        } else {
            if path::within(&data, &root) || path::within(&root, &data) {
                return Err(violation(
                    "Merge target overlaps the application data directory",
                ));
            }
            if path::existing(&root, ".git")?.is_none() {
                return Ok(("NON_GIT".into(), vec![]));
            }
            let git = project_git(&self.exec, &root).await?;
            let lock = super::harvest_gate::lock_common(&self.shared_baselines, &git).await?;
            (git, Some(lock))
        };
        let head = super::worktree::merge_head(&git).await?;
        let staged = git
            .command(&[
                "diff",
                "--cached",
                "--name-only",
                "--no-renames",
                "--no-ext-diff",
                "--no-textconv",
                "-z",
                "--",
            ])
            .await?;
        Ok((head, staged))
    }

    pub async fn merge_preview(
        self,
        storage: &Storage,
        req: SandboxMergePreviewReq,
    ) -> Result<SandboxMergePreviewRes, AppError> {
        validate_selection(&req)?;
        let selection = req.clone();
        storage
            .read(move |conn| {
                queue::require_unqueued(conn, &selection.run_id, &selection.task_card_id)
            })
            .await?;
        let dest = self.destination(storage, &req).await?;
        let interrupted = storage
            .interrupted_merge(
                req.target_worktree_id.clone(),
                dest.registered_text()?.to_owned(),
            )
            .await?;
        let attempt = storage.merge_attempt(req.clone()).await?;
        let number = attempt.number;
        let card = req.task_card_id.clone();
        let target = async {
            let (head, _) = self.git_state(storage, &req, &dest).await?;
            Ok((head, dest.text()?))
        }
        .await;
        let (mut preview, receipt_path) = tokio::task::spawn_blocking(move || {
            let manifest_res = self.manifest(&req.run_id, &attempt);
            let target_missing = fs::symlink_metadata(&dest.target)
                .is_err_and(|e| e.kind() == io::ErrorKind::NotFound);
            let target_err = target.is_err();
            let inspected = match (target, &manifest_res) {
                (Ok((head, path)), Ok(manifest)) => {
                    snapshot(&req, Some(&dest.target), &attempt, head, manifest)
                        .map(|preview| (preview, Some(path)))
                }
                (Err(err), _) => Err(err),
                (Ok(_), Err(err)) => Err(err.clone()),
            };
            let (mut preview, receipt_path) = match inspected {
                Err(_) if interrupted.is_some() => {
                    // A recovery-only preview needs neither a readable target checkout nor archive manifest.
                    let head = if target_missing {
                        "TARGET_MISSING"
                    } else if target_err || manifest_res.is_ok() {
                        "TARGET_UNAVAILABLE"
                    } else {
                        "ARCHIVE_UNAVAILABLE"
                    };
                    let empty_manifest = Manifest::Legacy(Vec::new());
                    let fallback = manifest_res.as_ref().unwrap_or(&empty_manifest);
                    (snapshot(&req, None, &attempt, head.into(), fallback)?, None)
                }
                result => result?,
            };
            preview.interrupted_merge_id = interrupted;
            Ok::<_, AppError>((preview, receipt_path))
        })
        .await
        .map_err(|_| violation("Sandbox preview worker failed"))??;
        if let Some(path) = receipt_path {
            preview.already_applied = storage.latest_merge(card, number, path).await?;
        }
        Ok(preview)
    }

    pub async fn merge_recover(
        self,
        storage: &Storage,
        locks: &ProjectWriteLock,
        req: SandboxMergeRecoverReq,
    ) -> Result<(), AppError> {
        self.merge_recover_as(storage, locks, ActorContext::desktop(), req)
            .await
    }

    pub async fn merge_recover_as(
        self,
        storage: &Storage,
        locks: &ProjectWriteLock,
        actor: ActorContext,
        req: SandboxMergeRecoverReq,
    ) -> Result<(), AppError> {
        if actor.channel() != arr_kernel_api::Channel::Desktop {
            let guard = Guard::new(actor, Action::SandboxMergeRecover, req.merge_id);
            return storage
                .guarded(guard, |guard, tx| {
                    guard.authorize(tx, None)?;
                    Err(AppError::new(
                        ErrorCode::GuardForbidden,
                        "Only a desktop user can recover sandbox merges",
                    ))
                })
                .await;
        }
        path::run_id(&req.merge_id)?;
        let storage = storage.clone();
        let locks = locks.clone();
        tokio::spawn(async move {
            let row = storage.sandbox_merge(&req.merge_id).await?
                .ok_or_else(|| AppError::new(ErrorCode::NotFound, "Sandbox merge was not found"))?;
            let project = storage.get_run_view(&row.run_id).await?.project_id;
            let _lock = storage.lock_project(&project).await?;
            let _lease = locks.acquire(&project, &row.run_id)?;
            let guard = Guard::new(actor, Action::SandboxMergeRecover, row.id.clone());
            let id = row.id.clone();
            if let Some(batch) = storage.read(move |conn| queue::merge_batch(conn, &id)).await? {
                return self.recover_batch(&storage, guard, req, row, project, batch).await;
            }
            let inspected: Result<_, AppError> = async {
                let row = storage.sandbox_merge(&row.id).await?
                    .filter(|row| row.state == "applying")
                    .ok_or_else(|| records::stale("not_applying"))?;
                let selection = SandboxMergePreviewReq {
                    run_id: row.run_id,
                    task_card_id: row.task_card_id,
                    attempt: Some(row.attempt),
                    target_worktree_id: row.target_worktree_id,
                };
                let observed = async {
                    let dest = self.destination(&storage, &selection).await?;
                    if !path::same(Path::new(&dest.text()?), Path::new(&row.target_path)) {
                        return Err(records::stale("target_changed"));
                    }
                    let (head, _) = self.git_state(&storage, &selection, &dest).await?;
                    let attempt = storage.merge_attempt(selection.clone()).await?;
                    tokio::task::spawn_blocking(move || {
                        let manifest = self.manifest(&selection.run_id, &attempt)?;
                        snapshot(&selection, Some(&dest.target), &attempt, head, &manifest)
                    })
                        .await.map_err(|_| violation("Sandbox recovery inspection failed"))?
                }.await;
                let (observed_head, observed_state, inspection_error) = match observed {
                    Ok(preview) => (Some(preview.target_head), Some(preview.target_state), None),
                    Err(error) => (None, None, Some(error.code)),
                };
                Ok(json!({
                    "operation": "mark_interrupted_merge_failed",
                    "mergeId": row.id, "targetPath": row.target_path, "targetHead": observed_head,
                    "targetState": observed_state, "inspectionError": inspection_error, "updatedAt": row.updated_at,
                    "filesystemModified": false,
                }))
            }.await;
            storage.guarded(guard, move |guard, tx| {
                let detail = inspected?;
                let permit = guard.check(tx, Some(&project), confirm::MERGE_RECOVERY_SUMMARY, &detail, req.confirm.as_ref())?;
                records::recover(tx, guard, permit, detail)
            }).await
        }).await.map_err(|_| violation("Sandbox recovery worker failed"))?
    }

    pub async fn merge_outputs(
        self,
        storage: &Storage,
        locks: &ProjectWriteLock,
        req: SandboxMergeReq,
    ) -> Result<SandboxMergeRes, AppError> {
        let actor = ActorContext::desktop_with_request(req.idempotency_key.clone());
        self.merge_outputs_as(storage, locks, actor, req).await
    }

    pub async fn merge_outputs_as(
        self,
        storage: &Storage,
        locks: &ProjectWriteLock,
        actor: ActorContext,
        mut req: SandboxMergeReq,
    ) -> Result<SandboxMergeRes, AppError> {
        req.validate()?;
        req.approved_out_of_scope_paths.sort();
        let storage = storage.clone();
        let locks = locks.clone();
        // Keep the filesystem/DB operation alive if the caller drops its request.
        let operation = tokio::spawn(async move {
            let sel = req.selection();
            let actor = actor.fill_request_id(req.idempotency_key.clone());
            let claims_out_of_scope = req.confirm.reason == ConfirmReason::OutOfScopeMerge
                || !req.approved_out_of_scope_paths.is_empty();
            let guard = Guard::new(
                actor,
                Action::SandboxMerge {
                    out_of_scope: claims_out_of_scope,
                },
                req.task_card_id.clone(),
            );
            if guard.actor.channel().is_companion() {
                let run = req.run_id.clone();
                storage
                    .guarded(guard.clone(), move |guard, tx| {
                        let project: Option<String> = tx
                            .query_row(
                                "SELECT project_id FROM orchestration_runs WHERE id=?1",
                                [&run],
                                |r| r.get(0),
                            )
                            .optional()
                            .map_err(crate::storage::repo::approval_audit::db_error)?;
                        guard.precheck_scope(tx, project.as_deref())
                    })
                    .await?;
            }
            let check = sel.clone();
            storage
                .read(move |conn| queue::require_unqueued(conn, &check.run_id, &check.task_card_id))
                .await?;
            let project = storage.get_run_view(&req.run_id).await?.project_id;
            let _guard = storage.lock_project(&project).await?;
            let _lease = locks.acquire(&project, &req.run_id)?;
            let dest = self.destination(&storage, &sel).await?;
            if dest.project != project {
                return Err(violation("Sandbox project changed"));
            }
            let target = dest.target.clone();
            let runtime = tokio::runtime::Handle::current();
            let reader = storage.clone();
            let reserved = storage
                .guarded(guard.clone(), move |guard, tx| {
                    queue::require_unqueued(tx,&sel.run_id,&sel.task_card_id)?;
                    let attempt = merge_attempt(tx, &sel)?;
                    if !claims_out_of_scope && attempt.outputs.iter().any(|o| !o.view.in_scope) {
                        guard.action = Action::SandboxMerge { out_of_scope: true }
                            .descriptor(req.task_card_id.clone());
                    }
                    let bound = reviewed(
                        &sel,
                        attempt.number,
                        &req.expected_outputs_digest,
                        &req.expected_target_head,
                        &req.expected_target_state,
                        &req.approved_out_of_scope_paths,
                        req.allow_remerge,
                    );
                    let check = || {
                        let result = guard.check(
                            tx,
                            Some(&dest.project),
                            "Confirm sandbox merge",
                            &bound,
                            Some(&req.confirm),
                        );
                        if guard.actor.channel() == arr_kernel_api::Channel::Desktop
                            && result.as_ref().is_err_and(|e| e.code == ErrorCode::ConfirmDigestMismatch)
                            && (!req.approved_out_of_scope_paths.is_empty() || req.allow_remerge)
                        {
                            // An initial preview has no explicit approvals. Recognize only
                            // that exact gate, never a tampered digest or a reused key.
                            let mut preview = bound.clone();
                            preview["approvedOutOfScopePaths"] = json!([]);
                            preview["allowRemerge"] = json!(false);
                            let issued = confirm::issue(req.confirm.reason, guard.action.tier, &preview)?;
                            if issued == req.confirm && !tx.query_row(
                                "SELECT EXISTS(SELECT 1 FROM sandbox_merges WHERE idempotency_key=?1)",
                                [&req.idempotency_key], |r| r.get::<_, bool>(0),
                            ).map_err(crate::storage::repo::approval_audit::db_error)? {
                                return guard.check(tx, Some(&dest.project), "Confirm sandbox merge", &bound, None);
                            }
                        }
                        result
                    };
                    // Desktop confirmation errors precede idempotency conflicts. Only
                    // Companion needs to distinguish replay before checking signCount.
                    let companion = guard.actor.channel().is_companion();
                    let checked = if companion { None } else { Some(check()?) };
                    let mut payload = bound.clone();
                    payload["sortedApprovedOutOfScopePaths"] = json!(req.approved_out_of_scope_paths);
                    let payload = hash(b"", &payload)?;
                    if let Some(res) = records::replay(tx, &req.idempotency_key, &payload, &guard.actor)? {
                        let permit = match checked {
                            Some(permit) => permit,
                            None => guard.authorize_replay(
                                tx,
                                Some(&dest.project),
                                "Confirm sandbox merge",
                                &bound,
                                Some(&req.confirm),
                            )?,
                        };
                        guard.replayed(tx, permit)?;
                        return Ok(Reservation::Replay(res));
                    }
                    let permit = match checked {
                        Some(permit) => permit,
                        None => check()?,
                    };
                    if let Some(id) = records::applying_to(
                        tx,
                        sel.target_worktree_id.as_deref(),
                        dest.registered_text()?,
                    )? {
                        return Err(records::interrupted(id));
                    }
                    let target = dest.text()?;
                    records::check_target(tx, &req, attempt.number, &target)?;
                    let (head, staged) = runtime.block_on(self.git_state(&reader, &sel, &dest))?;
                    let archive = self.archives(false)?.ok_or_else(|| {
                        AppError::new(ErrorCode::NotFound, "Sandbox archive missing")
                    })?;
                    let manifest = read_manifest(&archive, &sel.run_id, &attempt)?;
                    let current = snapshot(&sel, Some(&dest.target), &attempt, head, &manifest)?;
                    if current.outputs_digest != req.expected_outputs_digest {
                        return Err(records::stale("outputs_digest"));
                    }
                    if current.target_head != req.expected_target_head {
                        return Err(records::stale("target_head"));
                    }
                    if current.target_state != req.expected_target_state {
                        return Err(records::stale("target_state"));
                    }
                    if !current.non_overridable_paths.is_empty()
                        || current.out_of_scope_paths != req.approved_out_of_scope_paths
                    {
                        return Err(violation(
                            "Merge requires exact approval of all overridable out-of-scope paths",
                        ));
                    }
                    // The preview has no explicit approvals. Its state was compared
                    // above; the supplied gate already binds the actual approved set.
                    if current.confirm.reason != req.confirm.reason {
                        return Err(AppError::new(
                            ErrorCode::ConfirmDigestMismatch,
                            "Invalid sandbox confirmation tier",
                        ));
                    }
                    let number = attempt.number;
                    let target_modes = matches!(manifest, Manifest::Git(_));
                    let changes = preflight(
                        &archive,
                        &dest.target,
                        &sel.run_id,
                        attempt,
                        manifest,
                        &staged,
                        req.allow_remerge,
                    )?;
                    let res = SandboxMergeRes {
                        merge_id: new_id(),
                        merged_files: changes.iter().map(|c| c.rel.clone()).collect(),
                        target_path: target,
                        commit_sha: None,
                        replayed: false,
                        forced_out_of_scope: current.out_of_scope_paths,
                        post_merge_state: None,
                        shadow_ref: None,
                        rolled_back_at: None,
                    };
                    let reserved = self.pre_merge(&runtime, &dest.target, &req, &res, target_modes)
                        .and_then(|snapshot| {
                            records::reserve(
                                tx, &req, number, &payload, &res, &guard.actor,
                                Some((&snapshot.reference, &snapshot.sha)),
                            )?;
                            Ok(snapshot.reference)
                        });
                    let shadow_ref = match reserved {
                        Ok(reference) => reference,
                        Err(error) => {
                            records::reserve(tx, &req, number, &payload, &res, &guard.actor, None)?;
                            guard.append(tx, arr_kernel_api::AuditOutcome::Rejected,
                                json!({"mergeId":res.merge_id,"phase":"snapshot","code":error.code}))?;
                            return Ok(Reservation::Failed(error));
                        }
                    };
                    guard.committing();
                    Ok(Reservation::Apply(permit, res, archive, changes, target_modes, shadow_ref))
                })
                .await?;
            let (permit, mut res, archive, changes, target_modes, shadow_ref) = match reserved {
                Reservation::Replay(res) => return Ok(res),
                Reservation::Failed(error) => return Err(error),
                Reservation::Apply(p, r, a, c, m, s) => (p, r, a, c, m, s),
            };
            let merge_id = res.merge_id.clone();
            let applied = tokio::task::spawn_blocking(move || {
                let files = apply(&archive, target, changes, &merge_id, replace)?;
                match files.post_manifest(target_modes) {
                    Ok(post) => Ok((files, post)),
                    Err(error) => {
                        files.rollback(&merge_id)?;
                        Err(error)
                    }
                }
            })
            .await
            .unwrap_or_else(|_| Err(violation("Sandbox merge worker failed")))
            .map_err(|error| merge_error_context(error, &res.merge_id, None));
            let error = applied.as_ref().err().cloned();
            let post = applied.as_ref().ok().map(|(_, post)| post.clone());
            // Store the same receipt the caller will see once finalization commits.
            let mut receipt = res.clone();
            if let Some((state, _)) = &post {
                receipt.post_merge_state = Some(state.clone());
                receipt.shadow_ref = Some(shadow_ref.clone());
            }
            if let Err(finalization) = storage
                .guarded(guard.clone(), move |guard, tx| {
                    records::finish(tx, guard, permit, &receipt, error.as_ref(), post.as_ref())
                })
                .await
            {
                let mut failure = match applied {
                    Ok((files, _)) => {
                        let merge_id = res.merge_id.clone();
                        let rollback =
                            tokio::task::spawn_blocking(move || files.rollback(&merge_id))
                                .await
                                .unwrap_or_else(|_| {
                                    Err(rollback_error(
                                        &res.merge_id,
                                        "Sandbox rollback worker failed".into(),
                                    ))
                                });
                        match rollback {
                            Ok(()) => merge_error_context(finalization, &res.merge_id, None),
                            Err(error) => merge_error_context(
                                error,
                                &res.merge_id,
                                Some(("finalizationError", finalization)),
                            ),
                        }
                    }
                    Err(error) => merge_error_context(
                        error,
                        &res.merge_id,
                        Some(("finalizationError", finalization)),
                    ),
                };
                // The original finalization transaction was rolled back. Persist the
                // rejection and its recovery details in a fresh transaction when possible.
                let receipt = res.clone();
                let detail = failure.clone();
                if let Err(audit) = storage
                    .guarded(guard, move |guard, tx| {
                        records::finish(tx, guard, permit, &receipt, Some(&detail), None)
                    })
                    .await
                {
                    tracing::error!(
                        merge_id = %res.merge_id, code = ?audit.code,
                        "Could not audit sandbox merge recovery"
                    );
                    failure =
                        merge_error_context(failure, &res.merge_id, Some(("auditError", audit)));
                    if let Err(recovery) = storage.fail_applying_merge(res.merge_id.clone()).await {
                        tracing::error!(
                            merge_id = %res.merge_id, code = ?recovery.code,
                            "Could not mark sandbox merge failed"
                        );
                        failure = merge_error_context(
                            failure,
                            &res.merge_id,
                            Some(("recoveryError", recovery)),
                        );
                    }
                }
                return Err(failure);
            }
            let (_, (state, _)) = applied?;
            res.post_merge_state = Some(state);
            res.shadow_ref = Some(shadow_ref);
            Ok(res)
        });
        operation
            .await
            .map_err(|_| violation("Sandbox merge task failed"))?
    }

    fn pre_merge(
        &self,
        runtime: &tokio::runtime::Handle,
        target: &Path,
        req: &SandboxMergeReq,
        res: &SandboxMergeRes,
        target_modes: bool,
    ) -> Result<shadow::Snapshot, AppError> {
        let git = (req.expected_target_head != "NON_GIT")
            .then(|| shadow::Git::new(&self.exec, runtime, target));
        if let Some(git) = &git {
            git.check_head(&req.expected_target_head)?;
        }
        // Preflight requires exact approval and includes all outputs, including deletions.
        let image = shadow::Image::capture(target, res.merged_files.iter().map(String::as_str))?;
        if image.state(target_modes)? != req.expected_target_state {
            return Err(records::stale("target_changed"));
        }
        shadow::save(
            &self.data_dir,
            git.as_ref(),
            shadow::MERGE,
            &res.merge_id,
            &req.expected_target_head,
            &image,
        )
    }

    fn manifest(&self, run: &str, attempt: &MergeAttempt) -> Result<Manifest, AppError> {
        let archive = self
            .archives(false)?
            .ok_or_else(|| AppError::new(ErrorCode::NotFound, "Sandbox archive missing"))?;
        read_manifest(&archive, run, attempt)
    }
}

fn forbidden(reason: &str) -> AppError {
    let mut error = AppError::new(ErrorCode::GuardForbidden, "Approval is not permitted");
    error.detail = Some(json!({"reason": reason}));
    error
}

fn drifted(paths: &[String]) -> AppError {
    let mut error = AppError::new(
        ErrorCode::RollbackTargetDrifted,
        "Rollback target has changed",
    );
    error.detail = Some(json!({"driftedPaths":paths}));
    error
}

fn differences(expected: &[shadow::Entry], actual: &[shadow::Entry]) -> Vec<String> {
    expected
        .iter()
        .zip(actual)
        .filter(|(a, b)| a != b)
        .map(|(e, _)| e.rel_path.clone())
        .collect()
}

fn current_image(root: &Path, paths: &[String]) -> Result<shadow::Image, AppError> {
    shadow::Image::capture(root, paths.iter().map(String::as_str)).map_err(|_| drifted(paths))
}

fn stage_blob(
    parent: &Path,
    image: &shadow::Image,
    entry: &shadow::Entry,
) -> Result<Option<NamedTempFile>, AppError> {
    use std::io::Write;
    if !entry.exists {
        return Ok(None);
    }
    let mut file = NamedTempFile::new_in(parent).map_err(file_error)?;
    file.write_all(
        image
            .files
            .get(&entry.rel_path)
            .ok_or_else(|| violation("Missing rollback data"))?,
    )
    .map_err(file_error)?;
    if let Some(mode) = entry.git_mode {
        let perms = file.as_file().metadata().map_err(file_error)?.permissions();
        file.as_file()
            .set_permissions(mode.permissions(perms))
            .map_err(file_error)?;
    }
    Ok(Some(file))
}

impl Applied {
    fn restore(
        &mut self,
        current: &shadow::Image,
        original: &shadow::Image,
    ) -> Result<(), AppError> {
        for (from, to) in current.entries.iter().zip(&original.entries) {
            let rel = &from.rel_path;
            let check = || {
                check_target(&self.target, rel, from.sha256.as_deref(), from.git_mode)
                    .map_err(|_| drifted(std::slice::from_ref(rel)))
            };
            check()?;
            if from == to {
                continue;
            }
            let parent = path::ensure_dirs(&self.target, rel.rsplit_once('/').map_or("", |p| p.0))?;
            let before = stage_blob(&parent, current, from)?;
            let after = stage_blob(&parent, original, to)?;
            let disk = check()?;
            replace(after, &self.target.join(rel), disk.is_some())?;
            self.files.push(Staged {
                change: Change {
                    rel: rel.clone(),
                    before: from.sha256.clone(),
                    after: to
                        .sha256
                        .as_ref()
                        .map(|sha| (String::new(), sha.clone(), 0)),
                    modes: GitModes {
                        before: from.git_mode,
                        after: to.git_mode,
                    },
                },
                before,
                after: None,
            });
        }
        Ok(())
    }
}

impl FilesystemSandboxStore {
    pub async fn merge_rollback(
        self,
        storage: &Storage,
        locks: &ProjectWriteLock,
        req: MergeRollbackReq,
    ) -> Result<(), AppError> {
        self.merge_rollback_as(storage, locks, ActorContext::desktop(), req)
            .await
    }

    pub async fn merge_rollback_as(
        self,
        storage: &Storage,
        locks: &ProjectWriteLock,
        actor: ActorContext,
        req: MergeRollbackReq,
    ) -> Result<(), AppError> {
        self.rollback_with_clock(storage, locks, actor, req, crate::companion::system_clock())
            .await
    }

    #[doc(hidden)]
    pub async fn rollback_for_test(
        self,
        _: arr_kernel_api::TestOnly,
        storage: &Storage,
        locks: &ProjectWriteLock,
        actor: ActorContext,
        req: MergeRollbackReq,
        now: i64,
    ) -> Result<(), AppError> {
        self.rollback_with_clock(storage, locks, actor, req, std::sync::Arc::new(move || now))
            .await
    }

    pub(crate) async fn rollback_with_clock(
        self,
        storage: &Storage,
        locks: &ProjectWriteLock,
        actor: ActorContext,
        req: MergeRollbackReq,
        clock: crate::companion::Clock,
    ) -> Result<(), AppError> {
        path::run_id(&req.merge_id)?;
        if !(16..=128).contains(&req.idempotency_key.len())
            || req
                .idempotency_key
                .chars()
                .any(|c| c.is_control() || c.is_whitespace())
            || !sha_ok(&req.expected_post_merge_state)
        {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "Invalid rollback key or digest",
            ));
        }
        let storage = storage.clone();
        let locks = locks.clone();
        tokio::spawn(async move {
            let actor = actor.fill_request_id(req.idempotency_key.clone());
            let mut guard = Guard::new(actor, Action::MergeRollback, req.merge_id.clone());
            let project = storage
                .guarded(guard.clone(), |g, tx| records::rollback_project(tx, g))
                .await?;
            let _lock = storage.lock_project(&project).await?;
            let reader = storage.clone();
            let runtime = tokio::runtime::Handle::current();
            storage
                .write(move |conn| {
                    let mut op = Rollback {
                        store: &self,
                        reader: &reader,
                        locks: &locks,
                        runtime: &runtime,
                        project: &project,
                        req: &req,
                        clock,
                        lease: None,
                        undo: None,
                    };
                    match guard.transaction(conn, |g, tx| op.execute(g, tx)) {
                        Ok(()) => Ok(()),
                        Err(error) => Err(op.compensate(conn, &guard, error)),
                    }
                })
                .await
        })
        .await
        .map_err(|_| violation("Rollback worker failed"))?
    }
}

// Retain the lease, undo list and snapshot across Guard::transaction: signCount and
// COMMIT can still fail after the last successful replacement.
struct Rollback<'a> {
    store: &'a FilesystemSandboxStore,
    reader: &'a Storage,
    locks: &'a ProjectWriteLock,
    runtime: &'a tokio::runtime::Handle,
    project: &'a str,
    req: &'a MergeRollbackReq,
    clock: crate::companion::Clock,
    lease: Option<crate::projects::write_lock::WriteLease>,
    undo: Option<(Applied, Option<shadow::Snapshot>)>,
}

impl Rollback<'_> {
    fn execute(
        &mut self,
        guard: &mut Guard,
        tx: &rusqlite::Transaction<'_>,
    ) -> Result<(), AppError> {
        let (req, project, runtime) = (self.req, self.project, self.runtime);
        if records::rollback_project(tx, guard)? != project {
            return Err(violation("Merge project changed"));
        }
        let key = &req.idempotency_key;
        let row = records::rollback_row(tx, guard, key)?;
        let batch = queue::merge_batch(tx, &req.merge_id)?;
        let scope = Some(project);
        if row.rolled_back {
            if row.post.as_ref() != Some(&req.expected_post_merge_state) {
                return Err(AppError::new(
                    ErrorCode::IdempotencyConflict,
                    "Rollback digest differs",
                ));
            }
            let permit = guard.authorize_replay_scope(tx, scope)?;
            if batch.is_some() {
                return Ok(());
            }
            return guard.replayed(tx, permit);
        }
        let git_target = row.head.as_deref() != Some("NON_GIT");
        let reference = shadow::reference(
            shadow::MERGE,
            batch.as_deref().unwrap_or(&req.merge_id),
            git_target,
        )?;
        let missing = || shadow::missing(&reference);
        if row.reference.as_ref() != Some(&reference) {
            return Err(missing());
        }
        let sha = row
            .sha
            .clone()
            .filter(|s| super::git::git_sha_ok(s))
            .ok_or_else(missing)?;
        let companion = guard.actor.channel().is_companion();
        let now = (self.clock)();
        if companion && now.saturating_sub(row.created) > 900_000 {
            return Err(forbidden("RollbackWindowClosed"));
        }
        guard.authorize(tx, scope)?;
        let post = row.post.as_deref().ok_or_else(missing)?;
        let manifest: PostManifest =
            serde_json::from_value(row.receipt["post_merge_manifest"].clone())
                .map_err(|_| missing())?;
        shadow::validate(&manifest.entries).map_err(|_| missing())?;
        let paths = if batch.is_some() {
            &manifest.written
        } else {
            &row.paths
        };
        if (batch.is_none() && row.paths.is_empty())
            || manifest.written != *paths
            || row.receipt["mergedFiles"] != json!(row.paths)
            || !manifest.entries.iter().map(|e| &e.rel_path).eq(paths)
            || shadow::compute_state_sha(&manifest.entries, true)? != post
        {
            return Err(missing());
        }
        if batch.is_none() {
            path::run_id(&row.run)?;
        }
        if let Some(id) = &row.worktree {
            path::run_id(id)?;
        }
        self.lease = Some(self.locks.acquire(project, &row.run)?);
        let selection = SandboxMergePreviewReq {
            run_id: row.run.clone(),
            task_card_id: row.card.clone(),
            attempt: None,
            target_worktree_id: row.worktree.clone(),
        };
        let dest = if batch.is_some() {
            runtime.block_on(self.store.queue_destination(
                self.reader,
                project,
                row.worktree.as_deref(),
            ))?
        } else {
            runtime.block_on(self.store.destination(self.reader, &selection))?
        };
        if dest.project != project || !path::same(Path::new(&dest.text()?), Path::new(&row.target))
        {
            return Err(drifted(paths));
        }
        if let Some(id) = records::applying_to(tx, row.worktree.as_deref(), &row.target)? {
            return Err(records::interrupted(id));
        }
        let (head, staged) = runtime
            .block_on(self.store.git_state(self.reader, &selection, &dest))
            .map_err(|_| missing())?;
        if batch.is_some() {
            if row.head.as_ref() != Some(&head) {
                return Err(records::stale("target_head"));
            }
            reject_staged(paths, &staged)?;
        }
        if git_target == (head == "NON_GIT") {
            return Err(missing());
        }
        let git = git_target.then(|| shadow::Git::new(&self.store.exec, runtime, &dest.target));
        let pre = shadow::Snapshot {
            reference: reference.clone(),
            sha,
        };
        let original =
            shadow::load(&self.store.data_dir, git.as_ref(), &pre, paths).map_err(|_| missing())?;
        if Some(original.state(manifest.target_modes)?) != row.before {
            return Err(missing());
        }
        let current = current_image(&dest.target, paths)?;
        let changed = differences(&manifest.entries, &current.entries);
        let mut payload = json!({"mergeId":req.merge_id,"expectedPostMergeState":req.expected_post_merge_state,
                        "shadowRef":reference,"idempotencyKey":key});
        if post != req.expected_post_merge_state {
            return Err(drifted(&changed));
        }
        if !changed.is_empty() {
            let mut err = drifted(&changed);
            if !companion && guard.actor.channel() == arr_kernel_api::Channel::Desktop {
                guard.action.tier = arr_kernel_api::Tier::T3;
                payload["current"] = json!(current.entries);
                payload["driftedPaths"] = json!(changed);
                let gate =
                    confirm::issue(ConfirmReason::MergeRollback, guard.action.tier, &payload)?;
                if req.confirm.as_ref() != Some(&gate) {
                    err.detail = Some(json!({"driftedPaths":changed,"tier":"t3","confirm":gate}));
                    return Err(err);
                }
            } else {
                return Err(err);
            }
        }
        guard.check(
            tx,
            scope,
            "Confirm merge rollback",
            &payload,
            req.confirm.as_ref(),
        )?;
        let verified = current_image(&dest.target, paths)?;
        if verified.entries != current.entries {
            return Err(drifted(&differences(&current.entries, &verified.entries)));
        }
        let (saved, replaced) = shadow::save_rollback(
            &self.store.data_dir,
            git.as_ref(),
            &req.merge_id,
            &head,
            &verified,
            paths,
        )?;
        let (applied, _) = self.undo.insert((
            Applied {
                target: dest.target.clone(),
                files: Vec::new(),
            },
            Some(saved.clone()),
        ));
        let backup = shadow::load(&self.store.data_dir, git.as_ref(), &saved, paths)
            .map_err(|_| shadow::missing(&saved.reference))?;
        if backup.entries != verified.entries {
            return Err(shadow::missing(&saved.reference));
        }
        if let Some(batch) = &batch {
            queue::rollback_batch(tx, guard, batch, key, &changed)?;
        }
        applied.restore(&backup, &original)?;
        let final_image = current_image(&dest.target, paths)?;
        if final_image.entries != original.entries
            || Some(final_image.state(manifest.target_modes)?) != row.before
        {
            return Err(drifted(&differences(
                &original.entries,
                &final_image.entries,
            )));
        }
        if batch.is_some() {
            return Ok(());
        }
        match replaced {
            Some(old) => self.finish_replacement(tx, guard, &row, &changed, &old),
            None => records::finish_rollback(tx, guard, project, &row, key, &changed),
        }
    }

    // finish_rollback has fixed detail. Include the old SHA in the single
    // success entry before hashing it, never by editing or duplicating the audit.
    fn finish_replacement(
        &self,
        tx: &rusqlite::Transaction<'_>,
        guard: &Guard,
        row: &records::RollbackRow,
        drift: &[String],
        old: &str,
    ) -> Result<(), AppError> {
        use crate::storage::repo::{approval_audit, audit_logs, companion_outbox};

        let id = &self.req.merge_id;
        let detail = json!({
            "mergeId":id, "shadowRef":row.reference, "channel":guard.actor.channel(),
            "driftedPaths":drift, "replacedOrphanSha":old,
        });
        let seq = guard.append(tx, arr_kernel_api::AuditOutcome::Succeeded, detail.clone())?;
        let now = crate::clock::now_utc_ms();
        let changed = tx.execute(
            "UPDATE sandbox_merges SET rolled_back_at=?2,rollback_request_id=?3,
             rollback_audit_seq=?4,updated_at=?2 WHERE id=?1 AND state='applied' AND rolled_back_at IS NULL",
            rusqlite::params![id, now, self.req.idempotency_key, seq],
        ).map_err(approval_audit::db_error)?;
        if changed != 1 {
            return Err(AppError::new(
                ErrorCode::NotFound,
                "Applied sandbox merge was not found",
            ));
        }
        approval_audit::append_log(
            tx,
            seq,
            audit_logs::AuditEntry {
                actor: approval_audit::encode_tag(guard.actor.kind())?,
                action: "merge.rollback".into(),
                subject_type: Some("sandbox_merge".into()),
                subject_id: Some(id.clone()),
                payload: Some(detail),
            },
        )?;
        companion_outbox::append(
            tx,
            self.project,
            Some(&row.run),
            "merge.rolled_back",
            &json!({"mergeId":id}).to_string(),
            now,
        )?;
        Ok(())
    }

    fn compensate(
        self,
        conn: &mut rusqlite::Connection,
        guard: &Guard,
        mut error: AppError,
    ) -> AppError {
        let Some((files, saved)) = self.undo else {
            return error;
        };
        let target = files.target.clone();
        if let Err(failure) = files.rollback(&self.req.merge_id) {
            let failed = failure
                .detail
                .as_ref()
                .map(|d| d["failedPaths"].clone())
                .unwrap_or_default();
            let mut detail = error
                .detail
                .take()
                .filter(Value::is_object)
                .unwrap_or_else(|| json!({}));
            detail["failedPaths"] = failed.clone();
            error.detail = Some(detail);
            let audit = (|| {
                let tx = conn
                    .transaction()
                    .map_err(crate::storage::repo::approval_audit::db_error)?;
                guard.append(
                    &tx,
                    arr_kernel_api::AuditOutcome::Rejected,
                    json!({"mergeId":self.req.merge_id,"driftedPaths":failed}),
                )?;
                tx.commit()
                    .map_err(crate::storage::repo::approval_audit::db_error)
            })();
            if let Err(e) = audit {
                tracing::error!(code=?e.code,"Could not audit incomplete rollback compensation");
            }
            return error;
        }
        let Some(saved) = saved else { return error };
        let cleanup = if saved.reference.starts_with("file:") {
            shadow::delete_files(&self.store.data_dir, &saved)
        } else {
            shadow::Git::new(&self.store.exec, self.runtime, &target).delete(&saved)
        };
        if let Err(e) = cleanup {
            tracing::warn!(code=?e.code,"Could not remove aborted pre-rollback snapshot");
        }
        error
    }
}

fn snapshot(
    req: &SandboxMergePreviewReq,
    target: Option<&Path>,
    attempt: &MergeAttempt,
    target_head: String,
    manifest: &Manifest,
) -> Result<SandboxMergePreviewRes, AppError> {
    let mut outputs = Vec::new();
    let mut states = Vec::new();
    let mut files = Vec::new();
    let mut out_of_scope_paths = Vec::new();
    let mut non_overridable_paths = Vec::new();
    for output in &attempt.outputs {
        let file = &output.view;
        let rel = &file.rel_path;
        let mut output = json!({"relPath":rel,"changeKind":file.change_kind,"inScope":file.in_scope,"sha256":file.sha256,"bytes":file.bytes});
        if let Manifest::Git(git) = manifest {
            output["gitModes"] = json!(git.git_modes.get(rel));
        }
        outputs.push(output);
        if !file.in_scope {
            out_of_scope_paths.push(rel.clone());
        }
        files.push(file.clone());
        let Some(target) = target else {
            non_overridable_paths.push(rel.clone());
            continue;
        };
        let state = path::project_file(rel).and_then(|_| regular(target, rel));
        let (exists, sha, mode) = match state {
            Ok(Some(file)) => (
                true,
                Some(digest(&file, None)?.0),
                if matches!(manifest, Manifest::Git(_)) {
                    disk_mode(&file)?
                } else {
                    None
                },
            ),
            Ok(None) => (false, None, None),
            Err(e) if e.code == ErrorCode::SandboxViolation => {
                non_overridable_paths.push(rel.clone());
                (false, None, None)
            }
            Err(e) => return Err(e),
        };
        let mut state = json!({"relPath":rel,"exists":exists,"sha256":sha});
        if matches!(manifest, Manifest::Git(_)) {
            state["gitMode"] = json!(mode);
        }
        states.push(state);
    }
    let outputs_digest = hash(b"kordox.merge.outputs.v1\x1f", &Value::Array(outputs))?;
    let target_state = if target.is_some() {
        hash(b"kordox.merge.target.v1\x1f", &Value::Array(states))?
    } else {
        String::new()
    };
    let action = Action::SandboxMerge {
        out_of_scope: !out_of_scope_paths.is_empty(),
    }
    .descriptor(req.task_card_id.clone());
    let confirm = confirm::issue(
        action
            .confirm
            .ok_or_else(|| violation("Merge confirmation not configured"))?,
        action.tier,
        &reviewed(
            req,
            attempt.number,
            &outputs_digest,
            &target_head,
            &target_state,
            &[],
            false,
        ),
    )?;
    Ok(SandboxMergePreviewRes {
        outputs_digest,
        target_head,
        target_state,
        files,
        out_of_scope_paths,
        non_overridable_paths,
        already_applied: None,
        interrupted_merge_id: None,
        confirm,
    })
}

struct Change {
    rel: String,
    before: Option<String>,
    after: Option<(String, String, u64)>, // archive relative path, SHA-256, size
    modes: GitModes,
}

fn read_manifest(archive: &Path, run: &str, attempt: &MergeAttempt) -> Result<Manifest, AppError> {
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
    let manifest = serde_json::from_slice(&bytes)
        .map_err(|_| violation("Sandbox seed manifest is invalid"))?;
    for output in &attempt.outputs {
        match output.seed_manifest_sha256.as_deref() {
            Some(sha) if sha == manifest_sha => (),
            None if matches!(manifest, Manifest::Legacy(_))
                && output.view.change_kind == SandboxChangeKind::Added => {}
            _ => {
                return Err(violation(
                    "Sandbox seed manifest is altered or predates verified merges",
                ))
            }
        }
    }
    Ok(manifest)
}

fn preflight(
    archive: &Path,
    target: &Path,
    run: &str,
    attempt: MergeAttempt,
    manifest: Manifest,
    staged: &[u8],
    allow_remerge: bool,
) -> Result<Vec<Change>, AppError> {
    let id = Attempt::new(run, &attempt.card_key, attempt.number)?;
    let prefix = id.relative(id.number);
    let (entries, mut modes) = match manifest {
        Manifest::Git(git) => (git.seed, Some(git.git_modes)),
        Manifest::Legacy(entries) => (entries, None),
    };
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
        let mut before = baseline.remove(&key);
        let mut file_modes = match &mut modes {
            Some(modes) => modes
                .remove(&rel)
                .filter(|m| {
                    m.before.is_some() == (view.change_kind != SandboxChangeKind::Added)
                        && m.after.is_some() == (view.change_kind != SandboxChangeKind::Deleted)
                })
                .ok_or_else(|| violation("Sandbox output does not match its Git file modes"))?,
            None => GitModes::default(),
        };
        let expected = format!("{prefix}/files/{rel}");
        // Card cherry-picks preserve links as Git objects. The legacy file-copy
        // merge must not materialize a link as a regular file or follow one.
        if [file_modes.before, file_modes.after].contains(&Some(GitFileMode::Symlink)) {
            return Err(violation(
                "Apply symbolic-link changes from the run integration branch",
            ));
        }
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
                    return Err(records::stale("archive_content"));
                }
                require_archive_mode(&disk, file_modes.after)?;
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
        if allow_remerge {
            let after_sha = after.as_ref().map(|(_, sha, _)| sha.clone());
            if check_target(target, &rel, after_sha.as_deref(), file_modes.after).is_ok() {
                before = after_sha;
                file_modes.before = file_modes.after;
            }
        }
        check_target(target, &rel, before.as_deref(), file_modes.before)?;
        changes.push(Change {
            rel,
            before,
            after,
            modes: file_modes,
        });
    }
    if modes.is_some_and(|m| !m.is_empty()) {
        return Err(violation(
            "Sandbox manifest contains unexpected Git file modes",
        ));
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
    fn rollback(self, merge_id: &str) -> Result<(), AppError> {
        let mut failed = Vec::new();
        for file in self.files.into_iter().rev() {
            let rel = &file.change.rel;
            let after = file.change.after.as_ref().map(|(_, sha, _)| sha.as_str());
            let result = check_target(&self.target, rel, after, file.change.modes.after)
                .and_then(|disk| replace(file.before, &self.target.join(rel), disk.is_some()));
            if result.is_err() {
                failed.push(Redactor::diagnostics().location(rel));
            }
        }
        if !failed.is_empty() {
            let mut error = rollback_error(
                merge_id,
                format!("未能完整撤销合入；请检查目标文件：{}", failed.join(", ")),
            );
            if let Some(detail) = &mut error.detail {
                detail["failedPaths"] = json!(failed);
            }
            return Err(error);
        }
        Ok(())
    }
}

fn rollback_error(merge_id: &str, message: String) -> AppError {
    let mut error = conflict(message);
    error.detail = Some(json!({"reason":"rollback_failed","mergeId":merge_id}));
    error
}

fn merge_error_context(
    mut error: AppError,
    merge_id: &str,
    cause: Option<(&str, AppError)>,
) -> AppError {
    let mut detail = match error.detail.take() {
        Some(Value::Object(detail)) => detail,
        Some(detail) => serde_json::Map::from_iter([("originalDetail".into(), detail)]),
        None => serde_json::Map::new(),
    };
    detail.insert("mergeId".into(), json!(merge_id));
    if let Some((key, cause)) = cause {
        detail.insert(key.into(), json!(cause));
    }
    error.detail = Some(Value::Object(detail));
    error
}

fn apply(
    archive: &Path,
    target: PathBuf,
    changes: Vec<Change>,
    merge_id: &str,
    mut replace_file: impl FnMut(Option<NamedTempFile>, &Path, bool) -> Result<(), AppError>,
) -> Result<Applied, AppError> {
    let mut files = Vec::with_capacity(changes.len());
    for change in changes {
        let (parent, _) = change.rel.rsplit_once('/').unwrap_or(("", &change.rel));
        let original = check_target(
            &target,
            &change.rel,
            change.before.as_deref(),
            change.modes.before,
        )?;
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
            require_archive_mode(&disk, change.modes.after)?;
            let mut stage = NamedTempFile::new_in(parent).map_err(file_error)?;
            if digest(&disk, Some(stage.as_file_mut()))? != (sha.clone(), *size) {
                return Err(violation("Sandbox archive changed during merge"));
            }
            let perms =
                permissions.unwrap_or(fs::metadata(disk).map_err(file_error)?.permissions());
            let perms = match change.modes.after {
                Some(mode) => mode.permissions(perms),
                None => perms,
            };
            stage.as_file().set_permissions(perms).map_err(file_error)?;
            require_archive_mode(stage.path(), change.modes.after)?;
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
        let rel = file.change.rel.clone();
        let disk_path = applied.target.join(&rel);
        let mut result = check_target(
            &applied.target,
            &rel,
            file.change.before.as_deref(),
            file.change.modes.before,
        )
        .and_then(|disk| replace_file(file.after.take(), &disk_path, disk.is_some()));
        if result.is_ok() {
            let mode = file.change.modes.after;
            applied.files.push(file);
            if let Some(mode) = mode {
                result = mode.matches_disk(&disk_path).and_then(|matches| {
                    if matches {
                        Ok(())
                    } else {
                        Err(target_conflict(&rel))
                    }
                });
            }
        }
        if let Err(mut error) = result {
            let replaced = applied.files.len();
            let rollback = applied.rollback(merge_id);
            let mut detail = json!({"reason":"apply_failed", "mergeId":merge_id,
                "failedPath":Redactor::diagnostics().location(&rel)});
            if let Some(original) = error.detail.take() {
                detail["originalDetail"] = original;
            }
            if rollback.is_ok() {
                detail["rolledBackFiles"] = json!(replaced);
            }
            error.detail = Some(detail);
            return Err(match rollback {
                Ok(()) => error,
                Err(rollback) => {
                    merge_error_context(rollback, merge_id, Some(("applyError", error)))
                }
            });
        }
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
        None if exists => fs::remove_file(target).map_err(file_error)?,
        None => (),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reviewed_binds_path_set_and_remerge() -> Result<(), AppError> {
        let req = SandboxMergePreviewReq {
            run_id: "run".into(),
            task_card_id: "card".into(),
            attempt: None,
            target_worktree_id: None,
        };
        let digest = |paths: &[&str], remerge| {
            let paths: Vec<_> = paths.iter().map(|p| p.to_string()).collect();
            let bound = reviewed(&req, 1, "out", "head", "state", &paths, remerge);
            hash(b"", &bound)
        };
        let a = digest(&["a", "b"], false)?;
        assert_eq!(a, digest(&["b", "a", "a"], false)?);
        assert_ne!(a, digest(&["a"], false)?);
        assert_ne!(a, digest(&["a", "b"], true)?);
        Ok(())
    }

    #[test]
    fn second_replace_failure_rolls_back() -> Result<(), Box<dyn std::error::Error>> {
        let target = tempfile::tempdir()?;
        let archive = tempfile::tempdir()?;
        let target_root = dunce::canonicalize(target.path())?;
        let archive_root = dunce::canonicalize(archive.path())?;
        let mut changes = Vec::new();
        for rel in ["first.txt", "second.txt"] {
            fs::write(target_root.join(rel), b"before")?;
            fs::write(archive_root.join(rel), b"after")?;
            changes.push(Change {
                rel: rel.into(),
                before: Some(hex::encode(Sha256::digest(b"before"))),
                after: Some((rel.into(), hex::encode(Sha256::digest(b"after")), 5)),
                modes: GitModes::default(),
            });
        }
        let error = apply(
            &archive_root,
            target_root.clone(),
            changes,
            "merge-fixture",
            |file, path, exists| {
                if path.ends_with("second.txt") {
                    assert_eq!(
                        fs::read(target_root.join("first.txt")).map_err(file_error)?,
                        b"after"
                    );
                    return Err(conflict("Injected replacement failure"));
                }
                replace(file, path, exists)
            },
        )
        .err()
        .ok_or_else(|| io::Error::other("injected replacement succeeded"))?;
        assert_eq!(error.code, ErrorCode::MergeConflict);
        let detail = error
            .detail
            .ok_or_else(|| io::Error::other("missing rollback detail"))?;
        assert_eq!(detail["mergeId"], "merge-fixture");
        assert_eq!(detail["failedPath"], "second.txt");
        assert_eq!(detail["rolledBackFiles"], 1);
        for rel in ["first.txt", "second.txt"] {
            assert_eq!(fs::read(target_root.join(rel))?, b"before");
        }
        Ok(())
    }
}

fn check_target(
    base: &Path,
    rel: &str,
    expected: Option<&str>,
    mode: Option<GitFileMode>,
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
                if meta.is_file()
                    && digest(&disk, None)?.0 == sha
                    && match mode {
                        Some(mode) => mode.matches_disk(&disk)?,
                        None => true,
                    }
                {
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

fn require_archive_mode(disk: &Path, mode: Option<GitFileMode>) -> Result<(), AppError> {
    if let Some(mode) = mode {
        if !mode.matches_disk(disk)? {
            return Err(records::stale("archive_mode"));
        }
    }
    Ok(())
}

fn target_conflict(rel: &str) -> AppError {
    let path = Redactor::diagnostics().location(rel);
    let mut error = conflict(format!("目标文件已更改或存在暂存修改，未合入：{path}"));
    error.detail = Some(json!({"failedPath": path}));
    error
}

pub(super) fn regular(root: &Path, rel: &str) -> Result<Option<PathBuf>, AppError> {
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

#[cfg(test)]
mod rollback_tests {
    use super::*;

    #[test]
    fn rollback_conflict_preserves_external_edit_and_identifies_merge(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let target = tempfile::tempdir()?;
        let file = target.path().join("edit");
        fs::write(&file, "external edit")?;
        let applied = Applied {
            target: dunce::canonicalize(target.path())?,
            files: vec![Staged {
                change: Change {
                    rel: "edit".into(),
                    before: None,
                    after: Some((
                        "archive/edit".into(),
                        hex::encode(Sha256::digest(b"ours")),
                        4,
                    )),
                    modes: GitModes::default(),
                },
                before: None,
                after: None,
            }],
        };
        let failure = applied
            .rollback("merge-123")
            .err()
            .ok_or("rollback overwrote external edit")?;
        assert_eq!(
            failure.detail,
            Some(json!({"reason":"rollback_failed","mergeId":"merge-123","failedPaths":["edit"]}))
        );
        assert_eq!(fs::read(file)?, b"external edit");
        Ok(())
    }
}

#[cfg(test)]
mod shadow_compensation {
    use super::*;

    #[test]
    fn undo_only_the_written_paths_still_matching_our_bytes(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let root = dunce::canonicalize(dir.path())?;
        let names = ["a", "b", "c", "d"];
        for name in names {
            fs::write(root.join(name), b"before")?;
        }
        let before = shadow::Image::capture(&root, names)?;
        for name in names {
            fs::write(root.join(name), b"after")?;
        }
        let after = shadow::Image::capture(&root, names)?;
        for fault in 0..=names.len() {
            let mut undo = Applied {
                target: root.clone(),
                files: vec![],
            };
            for (i, name) in names.iter().enumerate() {
                if i == fault {
                    fs::write(root.join(name), b"external")?;
                    if i == 2 {
                        fs::write(root.join("b"), b"also external")?;
                    }
                }
                let image = |source: &shadow::Image| shadow::Image {
                    entries: vec![source.entries[i].clone()],
                    files: source.files.clone(),
                };
                let result = undo.restore(&image(&after), &image(&before));
                if i == fault {
                    let error = result.err().ok_or("changed before restore")?;
                    assert_eq!(error.code, ErrorCode::RollbackTargetDrifted);
                    assert_eq!(error.detail, Some(json!({"driftedPaths":[name]})));
                    break;
                }
                result?;
            }
            assert_eq!(undo.files.len(), fault);
            let rollback = undo.rollback("demo");
            if fault == 2 {
                let err = rollback.err().ok_or("cannot overwrite edited b")?;
                assert_eq!(
                    err.detail.ok_or("failed paths")?["failedPaths"],
                    json!(["b"])
                );
            } else {
                rollback?;
            }
            for (i, name) in names.iter().enumerate() {
                let value = if i == fault {
                    "external"
                } else if i == 1 && fault == 2 {
                    "also external"
                } else {
                    "after"
                };
                assert_eq!(fs::read(root.join(name))?, value.as_bytes());
                fs::write(root.join(name), b"after")?;
            }
        }
        Ok(())
    }

    #[test]
    fn apply_failure_also_preserves_prior_and_future_external_edits(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let target = tempfile::tempdir()?;
        let archive = tempfile::tempdir()?;
        let root = dunce::canonicalize(target.path())?;
        let mut changes = Vec::new();
        for rel in ["a", "b", "c", "d"] {
            fs::write(root.join(rel), b"before")?;
            fs::write(archive.path().join(rel), b"after")?;
            changes.push(Change {
                rel: rel.into(),
                before: Some(hex::encode(Sha256::digest(b"before"))),
                after: Some((rel.into(), hex::encode(Sha256::digest(b"after")), 5)),
                modes: GitModes::default(),
            });
        }
        let archive_root = dunce::canonicalize(archive.path())?;
        let result = apply(
            &archive_root,
            root.clone(),
            changes,
            "demo",
            |stage, p, exists| {
                replace(stage, p, exists)?;
                if p.ends_with("b") {
                    fs::write(root.join("b"), b"edited").map_err(file_error)?;
                    fs::write(root.join("c"), b"external").map_err(file_error)?;
                }
                Ok(())
            },
        );
        assert!(result.is_err());
        for (name, value) in [
            ("a", "before"),
            ("b", "edited"),
            ("c", "external"),
            ("d", "before"),
        ] {
            assert_eq!(fs::read(root.join(name))?, value.as_bytes());
        }
        Ok(())
    }
}

use crate::{
    ipc::dto::{
        MergeAppliedEntry, MergeBatchReceipt, MergeQueueApplyReq, MergeQueueGetReq, MergeQueueView,
        MergeReadyBatch,
    },
    storage::repo::merge_queue::{self as queue, Batch, Sql},
};
use rusqlite::{params, Transaction};

const BATCH_CONFIRM: &str = "Confirm merge queue batch";

fn staged_overlaps(paths: &[String], staged: &[u8]) -> Result<Vec<String>, AppError> {
    let staged = std::str::from_utf8(staged).map_err(|_| violation("Invalid staged path"))?;
    let names: Vec<_> = staged.split_terminator('\0').map(path::scope_key).collect();
    Ok(paths
        .iter()
        .filter(|rel| {
            let key = path::scope_key(rel);
            names.iter().any(|n| overlaps(n, &key))
        })
        .cloned()
        .collect())
}

fn reject_staged(paths: &[String], staged: &[u8]) -> Result<(), AppError> {
    if let Some(rel) = staged_overlaps(paths, staged)?.first() {
        return Err(target_conflict(rel));
    }
    Ok(())
}

fn batch_payload(
    queue: &str,
    id: &str,
    digest: &str,
    head: &str,
    state: &str,
    paths: &[String],
) -> Value {
    json!({"queueId":queue,"batchId":id,"expectedBatchDigest":digest,"expectedTargetHead":head,
        "expectedTargetState":state,"approvedOutOfScopePaths":paths})
}

struct BatchStep {
    before: shadow::Image,
    after: shadow::Image,
    outside: Vec<String>,
}

struct BatchPlan {
    steps: Vec<BatchStep>,
    paths: Vec<String>,
    before: Vec<shadow::Entry>,
    after: Vec<shadow::Entry>,
    outside: Vec<String>,
}

impl BatchPlan {
    fn read(git: &shadow::Git<'_>, batch: &Batch) -> Result<Self, AppError> {
        let members: Vec<_> = batch
            .members
            .iter()
            .map(|m| {
                json!({
                    "entryId":m.id,"taskCardId":m.card,"attempt":m.attempt,"harvestSha":m.harvest
                })
            })
            .collect();
        if hash(
            b"",
            &json!({"queueId":batch.queue,"baseCommit":batch.base,"integrationCommit":batch.tip,
            "entries":members,"files":batch.files}),
        )? != batch.digest
        {
            return Err(records::stale("batch_digest"));
        }
        // Include transient paths that disappear from G..tip. They still need
        // CAS, scope review, and a preimage if a later entry fails.
        let mut first = BTreeMap::new();
        let mut last = BTreeMap::new();
        let mut outside = BTreeSet::new();
        let mut steps = Vec::new();
        let mut from = &batch.base;
        for member in &batch.members {
            let (before, after) = git.delta(from, &member.commit)?;
            let scope: BTreeSet<_> = member.scope.iter().map(|s| path::scope_key(s)).collect();
            let mut forced: BTreeSet<_> = member.outside.iter().cloned().collect();
            for (old, new) in before.entries.iter().zip(&after.entries) {
                let rel = &old.rel_path;
                if !scope.contains(&path::scope_key(rel)) {
                    forced.insert(rel.clone());
                }
                first.entry(rel.clone()).or_insert_with(|| old.clone());
                if last
                    .insert(rel.clone(), new.clone())
                    .as_ref()
                    .is_some_and(|prev| prev != old)
                {
                    return Err(records::stale("integration_chain"));
                }
            }
            outside.extend(forced.iter().cloned());
            steps.push(BatchStep {
                before,
                after,
                outside: forced.into_iter().collect(),
            });
            from = &member.commit;
        }
        for rel in &outside {
            path::project_file(rel)?;
        }
        let paths = first.keys().cloned().collect();
        let before: Vec<_> = first.into_values().collect();
        let after: Vec<_> = last.into_values().collect();
        shadow::validate(&before)?;
        shadow::validate(&after)?;
        Ok(Self {
            steps,
            paths,
            before,
            after,
            outside: outside.into_iter().collect(),
        })
    }

    fn preflight(&self, image: &shadow::Image, staged: &[u8]) -> Result<(), AppError> {
        reject_staged(&self.paths, staged)?;
        for (entry, actual) in self.before.iter().zip(&image.entries) {
            let rel = &entry.rel_path;
            if entry != actual {
                return Err(target_conflict(rel));
            }
        }
        Ok(())
    }

    fn write(&self, applied: &mut Applied) -> Result<(), AppError> {
        for step in &self.steps {
            for entry in &step.before.entries {
                if entry.exists
                    && fs::symlink_metadata(applied.target.join(&entry.rel_path))
                        .map_err(file_error)?
                        .permissions()
                        .readonly()
                {
                    return Err(target_conflict(&entry.rel_path));
                }
            }
            applied.restore(&step.before, &step.after)?;
        }
        let result = current_image(&applied.target, &self.paths)?;
        if result.entries != self.after {
            return Err(drifted(&differences(&self.after, &result.entries)));
        }
        Ok(())
    }
}

impl FilesystemSandboxStore {
    async fn queue_destination(
        &self,
        storage: &Storage,
        project: &str,
        worktree: Option<&str>,
    ) -> Result<Destination, AppError> {
        let record = storage
            .get_project(project)
            .await?
            .filter(|p| p.archived_at.is_none())
            .ok_or_else(|| AppError::new(ErrorCode::NotFound, "Active project was not found"))?;
        let root = PathBuf::from(record.project.root_path);
        let target = if let Some(id) = worktree {
            path::run_id(id)?;
            self.data_dir.join("worktrees").join(id)
        } else {
            root.clone()
        };
        Ok(Destination {
            project: project.to_owned(),
            root,
            target,
        })
    }

    async fn batch_destination(
        &self,
        storage: &Storage,
        batch: &Batch,
    ) -> Result<(Destination, String, Vec<u8>), AppError> {
        let dest = self
            .queue_destination(storage, &batch.project, batch.worktree.as_deref())
            .await?;
        if !path::same(
            Path::new(&dest.text()?),
            dunce::simplified(Path::new(&batch.target)),
        ) {
            return Err(records::stale("target_changed"));
        }
        let sel = SandboxMergePreviewReq {
            run_id: batch.anchor.clone(),
            task_card_id: batch.members[0].card.clone(),
            attempt: None,
            target_worktree_id: batch.worktree.clone(),
        };
        let (head, staged) = self.git_state(storage, &sel, &dest).await?;
        if head != batch.head {
            return Err(records::stale("target_head"));
        }
        Ok((dest, head, staged))
    }

    pub async fn queue_view(
        self,
        storage: &Storage,
        req: MergeQueueGetReq,
    ) -> Result<MergeQueueView, AppError> {
        let cursor = req.cursor.clone();
        let (mut view, batch) = storage
            .read(move |conn| {
                let tx = conn.unchecked_transaction().db()?;
                queue::view(&tx, &req)
            })
            .await?;
        let Some(batch) = batch else {
            if cursor.is_some() {
                return Err(records::stale("batch_cursor"));
            }
            return Ok(view);
        };
        let start = match cursor {
            None => 0,
            Some(value) => value
                .split_once(':')
                .filter(|(id, _)| *id == batch.id)
                .and_then(|(_, s)| s.parse::<usize>().ok())
                .filter(|&n| n < batch.files.len())
                .ok_or_else(|| records::stale("batch_cursor"))?,
        };
        let (dest, head, _) = self.batch_destination(storage, &batch).await?;
        let runtime = tokio::runtime::Handle::current();
        view.ready_batch = Some(
            tokio::task::spawn_blocking(move || {
                let git = shadow::Git::new(&self.exec, &runtime, &dest.target);
                let plan = BatchPlan::read(&git, &batch)?;
                let image =
                    shadow::Image::capture(&dest.target, plan.paths.iter().map(String::as_str))?;
                let state = image.state(true)?;
                let action = Action::SandboxMerge {
                    out_of_scope: batch.out_of_scope || !plan.outside.is_empty(),
                }
                .descriptor(batch.id.clone());
                let payload = batch_payload(
                    &batch.queue,
                    &batch.id,
                    &batch.digest,
                    &head,
                    &state,
                    &plan.outside,
                );
                let confirm = confirm::issue(
                    action
                        .confirm
                        .ok_or_else(|| violation("Missing batch confirmation"))?,
                    action.tier,
                    &payload,
                )?;
                let end = (start + 100).min(batch.files.len());
                Ok::<_, AppError>(MergeReadyBatch {
                    next_cursor: (end < batch.files.len()).then(|| format!("{}:{end}", batch.id)),
                    files: batch.files[start..end].to_vec(),
                    batch_id: batch.id,
                    batch_digest: batch.digest,
                    target_head: head,
                    target_state: state,
                    out_of_scope_paths: plan.outside,
                    confirm,
                })
            })
            .await
            .map_err(|_| violation("Batch preview worker failed"))??,
        );
        Ok(view)
    }

    pub async fn apply_queue_batch_with_events(
        self,
        storage: &Storage,
        locks: &ProjectWriteLock,
        req: MergeQueueApplyReq,
        events: Option<crate::orchestrator::events::KernelEventSink>,
    ) -> Result<MergeBatchReceipt, AppError> {
        let actor = ActorContext::desktop_with_request(req.idempotency_key.clone());
        self.apply_queue_batch_with_events_as(storage, locks, actor, req, events)
            .await
    }

    pub async fn apply_queue_batch_as(
        self,
        storage: &Storage,
        locks: &ProjectWriteLock,
        actor: ActorContext,
        req: MergeQueueApplyReq,
    ) -> Result<MergeBatchReceipt, AppError> {
        self.apply_queue_batch_with_events_as(storage, locks, actor, req, None)
            .await
    }

    pub async fn apply_queue_batch_with_events_as(
        self,
        storage: &Storage,
        locks: &ProjectWriteLock,
        actor: ActorContext,
        mut req: MergeQueueApplyReq,
        events: Option<crate::orchestrator::events::KernelEventSink>,
    ) -> Result<MergeBatchReceipt, AppError> {
        let key = &req.idempotency_key;
        if !(16..=128).contains(&key.len())
            || key.chars().any(|c| c.is_control() || c.is_whitespace())
            || !sha_ok(&req.expected_batch_digest)
            || !sha_ok(&req.expected_target_state)
            || !super::git::git_sha_ok(&req.expected_target_head)
            || path::run_id(&req.batch_id).is_err()
            || path::run_id(&req.queue_id).is_err()
        {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "Invalid batch key or expected digest",
            ));
        }
        let actor = actor.fill_request_id(key.clone());
        // SQLite 0014 counts characters, not bytes. Escape the reserved prefix too.
        if key.chars().count() < 16 || key.starts_with("utf8:") {
            req.idempotency_key = format!("utf8:{}", hex::encode(Sha256::digest(key.as_bytes())));
        }
        req.approved_out_of_scope_paths
            .get_or_insert_default()
            .sort();
        let storage = storage.clone();
        let locks = locks.clone();
        tokio::spawn(async move {
            let (receipt, changed) = self.apply_batch(&storage, &locks, actor, req).await?;
            if let (true, Some(sink)) = (changed, events) {
                sink.notify_batch_applied();
            }
            Ok(receipt)
        })
        .await
        .map_err(|_| violation("Batch merge worker failed"))?
    }
}

struct BatchRequest {
    req: MergeQueueApplyReq,
    payload: Value,
    digest: String,
}

enum BatchCheck {
    Replay(MergeBatchReceipt),
    Ready(Box<Batch>, Authorization),
}

impl BatchRequest {
    fn check(&self, guard: &mut Guard, tx: &Transaction<'_>) -> Result<BatchCheck, AppError> {
        let req = &self.req;
        let project = tx
            .query_row(
                "SELECT project_id FROM merge_queues WHERE id=?1",
                [&req.queue_id],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .db()?;
        guard.precheck_scope(tx, project.as_deref())?;
        if let Some(receipt) = queue::batch_replay(tx, guard, req, &self.digest)? {
            guard.authorize_replay(
                tx,
                project.as_deref(),
                BATCH_CONFIRM,
                &self.payload,
                req.confirm.as_ref(),
            )?;
            return Ok(BatchCheck::Replay(receipt));
        }
        let batch = queue::ready(tx, &req.queue_id, &req.batch_id)?;
        if batch.out_of_scope || batch.members.iter().any(|m| !m.outside.is_empty()) {
            guard.action = Action::SandboxMerge { out_of_scope: true }.descriptor(batch.id.clone());
        }
        let permit = guard.check(
            tx,
            project.as_deref(),
            BATCH_CONFIRM,
            &self.payload,
            req.confirm.as_ref(),
        )?;
        if req.expected_batch_digest != batch.digest {
            return Err(records::stale("batch_digest"));
        }
        if req.expected_target_head != batch.head {
            return Err(records::stale("target_head"));
        }
        Ok(BatchCheck::Ready(Box::new(batch), permit))
    }

    fn reserve(
        &self,
        tx: &Transaction<'_>,
        guard: &Guard,
        batch: &Batch,
        plan: &BatchPlan,
        snapshot: &shadow::Snapshot,
        target: &str,
    ) -> Result<MergeBatchReceipt, AppError> {
        let req = &self.req;
        let channel = crate::storage::repo::approval_audit::encode_tag(guard.actor.channel())?;
        let now = crate::clock::now_utc_ms();
        let mut applied = Vec::new();
        tx.execute("UPDATE merge_queue_batches SET state='applying',idempotency_key=?2,
            target_head_before=?3,target_state_before=?4,shadow_ref=?5,actor_channel=?6,actor_device_id=?7
            WHERE id=?1 AND state='ready'",
            params![batch.id,req.idempotency_key,batch.head,req.expected_target_state,snapshot.reference,
                channel,guard.actor.device_id()]).db()?;
        for (m, step) in batch.members.iter().zip(&plan.steps) {
            let id = new_id();
            let paths: Vec<_> = step.after.entries.iter().map(|e| &e.rel_path).collect();
            let receipt = json!({"mergeId":id,"mergedFiles":paths,"targetPath":target,"commitSha":null,
                "replayed":false,"forcedOutOfScope":step.outside,"shadowRef":snapshot.reference,
                "entryId":m.id,"after":step.after.entries});
            tx.execute("INSERT INTO sandbox_merges(id,run_id,task_card_id,attempt,target_worktree_id,target_path,
                merged_files_json,state,payload_digest,expected_outputs_digest,expected_target_head,
                expected_target_state,created_at,updated_at,actor_device_id,actor_channel,shadow_ref,
                shadow_sha,queue_batch_id,forced_out_of_scope_json,receipt_json)
                VALUES(?1,?2,?3,?4,?5,?6,?7,'applying',?8,?9,?10,?11,?12,?12,?13,?14,?15,?16,?17,?18,?19)",
                params![id,m.run,m.card,m.attempt,batch.worktree,target,json!(paths).to_string(),
                    self.digest,batch.digest,batch.head,req.expected_target_state,now,guard.actor.device_id(),
                    channel,snapshot.reference,snapshot.sha,batch.id,json!(step.outside).to_string(),receipt.to_string()]).db()?;
            applied.push(MergeAppliedEntry {
                entry_id: m.id.clone(),
                merge_id: id,
            });
        }
        Ok(MergeBatchReceipt {
            batch_id: batch.id.clone(),
            applied,
            shadow_ref: snapshot.reference.clone(),
            target_head_after: batch.head.clone(),
            post_merge_state: shadow::compute_state_sha(&plan.after, true)?,
            message: "已写入工作树，请自行提交".into(),
        })
    }
}

impl FilesystemSandboxStore {
    async fn apply_batch(
        self,
        storage: &Storage,
        locks: &ProjectWriteLock,
        actor: ActorContext,
        req: MergeQueueApplyReq,
    ) -> Result<(MergeBatchReceipt, bool), AppError> {
        let approved = req
            .approved_out_of_scope_paths
            .as_deref()
            .unwrap_or_default();
        let payload = batch_payload(
            &req.queue_id,
            &req.batch_id,
            &req.expected_batch_digest,
            &req.expected_target_head,
            &req.expected_target_state,
            approved,
        );
        let guard = Guard::new(
            actor,
            Action::SandboxMerge {
                out_of_scope: !approved.is_empty()
                    || req
                        .confirm
                        .as_ref()
                        .is_some_and(|c| c.reason == ConfirmReason::OutOfScopeMerge),
            },
            req.batch_id.clone(),
        );
        let request = std::sync::Arc::new(BatchRequest {
            digest: hash(b"", &payload)?,
            req,
            payload,
        });
        let review = request.clone();
        let expected = match storage
            .guarded(guard.clone(), move |g, tx| review.check(g, tx))
            .await?
        {
            BatchCheck::Replay(receipt) => return Ok((receipt, false)),
            BatchCheck::Ready(batch, _) => batch,
        };
        let _lock = storage.lock_project(&expected.project).await?;
        let _lease = locks.acquire(&expected.project, &expected.anchor)?;
        let (dest, _, _) = self.batch_destination(storage, &expected).await?;
        let runtime = tokio::runtime::Handle::current();
        let target = dest.target.clone();
        let exec = self.exec.clone();
        let worker = runtime.clone();
        // Read immutable Git objects off the SQLite writer. Recheck membership
        // inside the reservation so supersession during this read is harmless.
        let (plan, expected) = tokio::task::spawn_blocking(move || {
            let git = shadow::Git::new(&exec, &worker, &target);
            BatchPlan::read(&git, &expected).map(|plan| (plan, expected))
        })
        .await
        .map_err(|_| violation("Batch plan worker failed"))??;
        let (checked, head, staged) = self.batch_destination(storage, &expected).await?;
        if !path::same(&checked.target, &dest.target) {
            return Err(records::stale("target_changed"));
        }
        let mut guard = guard;
        storage
            .write(move |conn| {
                let git = shadow::Git::new(&self.exec, &runtime, &dest.target);
                let (receipt, permit) = guard.transaction(conn, |g, tx| {
                    let (batch, permit) = match request.check(g, tx)? {
                        BatchCheck::Replay(receipt) => return Ok((receipt, None)),
                        BatchCheck::Ready(batch, permit) => (batch, permit),
                    };
                    if batch != expected {
                        return Err(records::stale("batch_changed"));
                    }
                    if let Some(id) = records::applying_to(
                        tx,
                        batch.worktree.as_deref(),
                        dest.registered_text()?,
                    )? {
                        return Err(records::interrupted(id));
                    }
                    if !plan.outside.is_empty() && g.action.tier != arr_kernel_api::Tier::T3 {
                        g.action = Action::SandboxMerge { out_of_scope: true }
                            .descriptor(batch.id.clone());
                        return Err(violation("Batch requires T3 approval"));
                    }
                    if plan.outside
                        != request
                            .req
                            .approved_out_of_scope_paths
                            .as_deref()
                            .unwrap_or_default()
                    {
                        return Err(violation("Batch requires exact out-of-scope approvals"));
                    }
                    let image = shadow::Image::capture(
                        &dest.target,
                        plan.paths.iter().map(String::as_str),
                    )?;
                    if image.state(true)? != request.req.expected_target_state {
                        return Err(records::stale("target_state"));
                    }
                    plan.preflight(&image, &staged)?;
                    git.check_head(&head)?;
                    let snapshot = git.save_batch(&self.data_dir, &batch.id, &head, &image)?;
                    let receipt =
                        request.reserve(tx, g, &batch, &plan, &snapshot, &dest.text()?)?;
                    g.committing();
                    Ok((receipt, Some(permit)))
                })?;
                let Some(permit) = permit else {
                    return Ok((receipt, false));
                };
                // The durable applying rows block other writers and identify every
                // possible intermediate image for desktop crash recovery.
                let mut undo = Applied {
                    target: dest.target.clone(),
                    files: vec![],
                };
                let result = (|| {
                    git.check_head(&head)?;
                    plan.write(&mut undo)?;
                    git.check_head(&head)?;
                    let manifest = json!(PostManifest {
                        entries: plan.after,
                        written: plan.paths,
                        target_modes: true
                    });
                    guard.transaction(conn, |g, tx| {
                        queue::finish_batch(tx, &expected, &receipt, &manifest)?;
                        let detail = json!({
                            "batchId":expected.id,"shadowRef":receipt.shadow_ref,
                            "entries":receipt.applied.len()
                        });
                        g.succeeded(
                            tx,
                            permit,
                            detail.clone(),
                            "merge.queue.apply",
                            "merge_queue_batch",
                            detail,
                        )
                    })
                })();
                if let Err(error) = result {
                    if let Err(rollback) = undo.rollback(&expected.id) {
                        return Err(merge_error_context(
                            rollback,
                            &receipt.applied[0].merge_id,
                            Some(("applyError", error)),
                        ));
                    }
                    guard.transaction(conn, |g, tx| {
                        queue::fail_batch(tx, &expected.id)?;
                        g.append(
                            tx,
                            arr_kernel_api::AuditOutcome::Rejected,
                            json!({"batchId":expected.id,"code":error.code}),
                        )?;
                        Ok(())
                    })?;
                    return Err(error);
                }
                Ok((receipt, true))
            })
            .await
    }
}

fn interrupted_versions(
    tx: &Transaction<'_>,
    batch: &str,
) -> Result<BTreeMap<String, Vec<shadow::Entry>>, AppError> {
    let mut stmt = tx
        .prepare(
            "SELECT json_extract(receipt_json,'$.after') FROM sandbox_merges
             WHERE queue_batch_id=?1 AND state='applying'",
        )
        .db()?;
    let mut allowed = BTreeMap::<String, Vec<shadow::Entry>>::new();
    for raw in stmt
        .query_map([batch], |r| r.get::<_, Option<String>>(0))
        .db()?
    {
        let raw = raw.db()?.ok_or_else(|| records::stale("missing_receipt"))?;
        let entries: Vec<shadow::Entry> =
            serde_json::from_str(&raw).map_err(|_| records::stale("missing_receipt"))?;
        shadow::validate(&entries)?;
        for entry in entries {
            allowed
                .entry(entry.rel_path.clone())
                .or_default()
                .push(entry);
        }
    }
    Ok(allowed)
}

impl FilesystemSandboxStore {
    async fn recover_batch(
        self,
        storage: &Storage,
        guard: Guard,
        req: SandboxMergeRecoverReq,
        row: crate::storage::repo::m4_worktrees::SandboxMergeRecord,
        project: String,
        batch: String,
    ) -> Result<(), AppError> {
        let observed = async {
            let dest = self
                .queue_destination(storage, &project, row.target_worktree_id.as_deref())
                .await?;
            if !path::same(Path::new(&dest.text()?), Path::new(&row.target_path)) {
                return Err(records::stale("target_changed"));
            }
            let selection = SandboxMergePreviewReq {
                run_id: row.run_id,
                task_card_id: row.task_card_id,
                attempt: Some(row.attempt),
                target_worktree_id: row.target_worktree_id.clone(),
            };
            let (head, staged) = self.git_state(storage, &selection, &dest).await?;
            Ok((dest, head, staged))
        }
        .await;
        let runtime = tokio::runtime::Handle::current();
        storage
            .guarded(guard, move |guard, tx| {
                // A stale reservation is not an inspection failure. Only the same
                // applying member and batch can be released by either decision.
                let sha = tx
                    .query_row(
                        "SELECT m.shadow_sha FROM sandbox_merges m
                         JOIN merge_queue_batches b ON b.id=m.queue_batch_id
                         WHERE m.id=?1 AND b.id=?2 AND m.state='applying' AND b.state='applying'
                           AND m.target_path=?3 AND m.target_worktree_id IS ?4
                           AND m.expected_target_head IS ?5 AND m.expected_target_state IS ?6
                           AND m.shadow_ref IS ?7",
                        params![row.id, batch, row.target_path, row.target_worktree_id,
                            row.expected_target_head, row.expected_target_state, row.shadow_ref],
                        |r| r.get::<_, Option<String>>(0),
                    )
                    .optional()
                    .db()?
                    .ok_or_else(|| records::stale("not_applying"))?;
                let reference = shadow::reference(shadow::MERGE, &batch, true)?;
                let observed_head = observed.as_ref().ok().map(|(_, head, _)| head.clone());
                let mut drifted_paths = Vec::new();
                let inspected = (|| {
                    let (dest, head, staged) = observed?;
                    let allowed = interrupted_versions(tx, &batch)?;
                    let paths: Vec<_> = allowed.keys().cloned().collect();
                    drifted_paths = staged_overlaps(&paths, &staged)?;
                    if row.expected_target_head.as_ref() != Some(&head) {
                        return Err(records::stale("target_changed"));
                    }
                    if let Some(rel) = drifted_paths.first() {
                        return Err(target_conflict(rel));
                    }
                    let missing = || shadow::missing(&reference);
                    if row.shadow_ref.as_ref() != Some(&reference) {
                        return Err(missing());
                    }
                    let snapshot = shadow::Snapshot {
                        reference: reference.clone(),
                        sha: sha.ok_or_else(missing)?,
                    };
                    let git = shadow::Git::new(&self.exec, &runtime, &dest.target);
                    let original = shadow::load(&self.data_dir, Some(&git), &snapshot, &paths)
                        .map_err(|_| missing())?;
                    if Some(original.state(true)?) != row.expected_target_state {
                        return Err(missing());
                    }
                    let current = current_image(&dest.target, &paths)?;
                    for (old, actual) in original.entries.iter().zip(&current.entries) {
                        if old != actual && !allowed[&actual.rel_path].contains(actual) {
                            drifted_paths.push(actual.rel_path.clone());
                        }
                    }
                    if !drifted_paths.is_empty() {
                        return Err(drifted(&drifted_paths));
                    }
                    Ok((dest, head, paths, current, original))
                })();

                // Never downgrade a failed confirmation or a partially executed restore.
                let (permit, detail) = match inspected {
                    Ok((dest, head, paths, current, original)) => {
                        let detail = json!({
                            "operation":"restore_interrupted_batch","batchId":batch,"mergeId":row.id,
                            "targetHead":head,"targetState":current.state(true)?,"shadowRef":reference
                        });
                        let permit = guard.check(tx, Some(&project), "Restore interrupted merge batch",
                            &detail, req.confirm.as_ref())?;
                        shadow::Git::new(&self.exec, &runtime, &dest.target).check_head(&head)?;
                        Applied { target: dest.target.clone(), files: vec![] }.restore(&current, &original)?;
                        if current_image(&dest.target, &paths)?.entries != original.entries {
                            return Err(drifted(&paths));
                        }
                        (permit, detail)
                    }
                    Err(error) => {
                        let detail = json!({
                            "operation":"mark_interrupted_batch_failed","batchId":batch,"mergeId":row.id,
                            "shadowRef":row.shadow_ref.as_ref().unwrap_or(&reference),
                            "targetPath":row.target_path,"targetHead":observed_head,
                            "inspectionError":error.code,"driftedPaths":drifted_paths,
                            "filesystemModified":false
                        });
                        let permit = guard.check(tx, Some(&project), "Mark interrupted merge batch failed",
                            &detail, req.confirm.as_ref())?;
                        (permit, detail)
                    }
                };
                queue::fail_batch(tx, &batch)?;
                guard.succeeded(tx, permit, detail.clone(), "merge.queue.recover", "sandbox_merge", detail)
            })
            .await
    }
}
