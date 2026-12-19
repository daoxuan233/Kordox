use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};

use arr_kernel_api::AuditOutcome;
use serde_json::json;

use super::{
    git::{git_sha_ok, WorktreeGit},
    path,
    worktree::WorktreeManager,
};
use crate::{
    approval::guard::{desktop_owner, Action, Guard},
    error::{AppError, ErrorCode},
    ipc::dto::{
        IsoRefOrigin, IsoRefState, LegacyRefPreview, LegacyRefsCleanupReport, LegacyRefsCleanupReq,
        SpanState,
    },
    storage::Storage,
};

/// The exact `refs/heads/<transport>-iso/` prefix constrained by migration 0002.
pub const LEGACY_ISO_REF_NAMESPACE: &str = concat!("refs/heads/", "bridge", "-iso/");

impl WorktreeManager {
    pub async fn legacy_refs_preview(
        &self,
        storage: &Storage,
        project_id: &str,
    ) -> Result<Vec<LegacyRefPreview>, AppError> {
        let git = self.legacy_refs_git(storage, project_id).await?;
        preview(storage, project_id, git.as_ref()).await
    }

    pub async fn legacy_refs_cleanup(
        &self,
        storage: &Storage,
        mut req: LegacyRefsCleanupReq,
    ) -> Result<LegacyRefsCleanupReport, AppError> {
        if req.targets.is_empty()
            || req.targets.len() > 128
            || req.targets.iter().any(|target| {
                !target.id.starts_with(LEGACY_ISO_REF_NAMESPACE)
                    || !git_sha_ok(&target.expected_sha)
            })
        {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "Select 1 to 128 legacy refs with their previewed SHAs",
            ));
        }
        req.targets.sort_unstable_by(|a, b| a.id.cmp(&b.id));
        if req.targets.windows(2).any(|pair| pair[0].id == pair[1].id) {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "Duplicate legacy ref ID",
            ));
        }

        let lock = storage.lock_project(&req.project_id).await?;
        let git = self
            .legacy_refs_git(storage, &req.project_id)
            .await?
            .ok_or_else(|| stale("The project repository is unavailable"))?;
        let rows: BTreeMap<_, _> = preview(storage, &req.project_id, Some(&git))
            .await?
            .into_iter()
            .map(|row| (row.id.clone(), row))
            .collect();
        let selected = req.targets.iter().map(|target| {
            let row = rows.get(&target.id).filter(|row| {
                row.cleanable && row.current_sha.as_deref() == Some(target.expected_sha.as_str())
            }).ok_or_else(|| stale("A selected legacy ref changed or is not cleanable"))?;
            Ok(json!({
                "id": target.id, "expectedSha": target.expected_sha, "mergedIntoHead": row.merged_into_head,
            }))
        }).collect::<Result<Vec<_>, AppError>>()?;
        let payload = json!({"projectId": req.project_id, "targets": selected});
        let storage = storage.clone();
        // Once started, the worker owns both the project lock and result persistence.
        // Dropping the IPC request must not interrupt it between Git and SQLite.
        tokio::spawn(async move {
            let _lock = lock;
            cleanup(&storage, git, req, payload).await
        })
        .await
        .map_err(|_| AppError::new(ErrorCode::DbError, "Legacy ref cleanup worker stopped"))?
    }

    async fn legacy_refs_git(
        &self,
        storage: &Storage,
        project_id: &str,
    ) -> Result<Option<WorktreeGit>, AppError> {
        let record = storage
            .get_project(project_id)
            .await?
            .ok_or_else(|| AppError::new(ErrorCode::NotFound, "Project not found"))?;
        let root = path::root(Path::new(&record.project.root_path));
        Ok(match root {
            Ok(root) => WorktreeGit::open(&self.exec, &root).await.ok(),
            Err(_) => None,
        })
    }
}

async fn cleanup(
    storage: &Storage,
    git: WorktreeGit,
    req: LegacyRefsCleanupReq,
    payload: serde_json::Value,
) -> Result<LegacyRefsCleanupReport, AppError> {
    let auth_payload = payload.clone();
    let project_id = req.project_id.clone();
    let guard = Guard::new(
        desktop_owner(),
        Action::LegacyRefCleanup,
        project_id.clone(),
    );
    // Commit the exact deletion intent before making any irreversible Git change.
    // An authorization without a completion is available for reconciliation.
    let authorization_seq = storage
        .guarded(guard.clone(), move |guard, tx| {
            guard.check(
                tx,
                Some(&project_id),
                "Confirm deletion of the selected legacy Git refs",
                &auth_payload,
                req.confirm.as_ref(),
            )?;
            guard.append(
                tx,
                AuditOutcome::Succeeded,
                json!({"phase": "authorized", "selection": auth_payload}),
            )
        })
        .await?;

    let mut report = LegacyRefsCleanupReport {
        deleted: Vec::new(),
        skipped: Vec::new(),
    };
    for target in req.targets {
        if matches!(git.checked_out(&target.id).await, Ok(false))
            && git
                .command(&[
                    "update-ref",
                    "--no-deref",
                    "-d",
                    &target.id,
                    &target.expected_sha,
                ])
                .await
                .is_ok()
        {
            report.deleted.push(target.id);
        } else {
            report.skipped.push(target.id);
        }
    }

    let detail = json!({
        "phase": "completed", "authorizationSeq": authorization_seq, "selection": payload,
        "deleted": report.deleted, "skipped": report.skipped,
    });
    if let Err(error) = storage
        .record_legacy_ref_cleanup(guard, req.project_id, report.deleted.clone(), detail)
        .await
    {
        tracing::error!(authorization_seq, code = ?error.code, "Could not persist legacy ref cleanup result");
        let mut error = AppError::new(
                error.code,
                "Git cleanup ran, but its result could not be saved. Reconcile against the authorized selection.",
            );
        error.detail = Some(json!({
            "phase": "result_persistence_failed", "authorizationSeq": authorization_seq,
            "deleted": report.deleted, "skipped": report.skipped,
        }));
        return Err(error);
    }
    Ok(report)
}

async fn preview(
    storage: &Storage,
    project_id: &str,
    git: Option<&WorktreeGit>,
) -> Result<Vec<LegacyRefPreview>, AppError> {
    let mut refs = BTreeMap::new();
    let mut merged = BTreeSet::new();
    let mut checked_out = BTreeSet::new();
    if let Some(git) = git {
        let inventory = git
            .command(&[
                "for-each-ref",
                "--format=%(refname)%00%(objectname)%00%(symref)",
                LEGACY_ISO_REF_NAMESPACE,
            ])
            .await?;
        for line in git_text(&inventory)?.lines() {
            let mut parts = line.splitn(3, '\0');
            let (Some(id), Some(sha), Some(symbolic)) = (parts.next(), parts.next(), parts.next())
            else {
                return Err(stale("Git returned an invalid legacy ref listing"));
            };
            if id.starts_with(LEGACY_ISO_REF_NAMESPACE) && git_sha_ok(sha) {
                refs.insert(id.to_owned(), (sha.to_owned(), !symbolic.is_empty()));
            }
        }
        if let Ok(output) = git
            .command(&[
                "for-each-ref",
                "--merged=HEAD",
                "--format=%(refname)",
                LEGACY_ISO_REF_NAMESPACE,
            ])
            .await
        {
            merged.extend(git_text(&output)?.lines().map(str::to_owned));
        }
        let worktrees = git
            .command(&["worktree", "list", "--porcelain", "-z"])
            .await?;
        checked_out.extend(
            git_text(&worktrees)?
                .split('\0')
                .filter_map(|field| field.strip_prefix("branch "))
                .map(str::to_ascii_lowercase),
        );
    }

    let stored: BTreeMap<_, _> = storage
        .list_project_refs(project_id)
        .await?
        .into_iter()
        .map(|row| (row.ref_name.clone(), row))
        .collect();
    let ids: BTreeSet<_> = refs.keys().chain(stored.keys()).collect();
    Ok(ids
        .into_iter()
        .map(|id| {
            let row = stored.get(id);
            let current = refs.get(id);
            let blocked = if row.is_some_and(|row| row.state == IsoRefState::GcDeleted) {
                Some("already_cleaned")
            } else if git.is_none() {
                Some("repository_unavailable")
            } else if current.is_none() {
                Some("ref_missing")
            } else if current.is_some_and(|(_, symbolic)| *symbolic) {
                Some("symbolic_ref")
            } else if checked_out.contains(&id.to_ascii_lowercase()) {
                Some("checked_out")
            } else if row.and_then(|row| row.span_state).is_some_and(|s| {
                matches!(
                    s,
                    SpanState::Queued | SpanState::Running | SpanState::WaitingUser
                )
            }) {
                Some("span_active")
            } else {
                None
            };
            LegacyRefPreview {
                id: id.clone(),
                project_id: project_id.into(),
                state: row.map(|row| row.state),
                origin: row.map_or(IsoRefOrigin::LegacyInventory, |row| row.origin),
                base_sha: row.map(|row| row.base_sha.clone()),
                current_sha: current.map(|(sha, _)| sha.clone()),
                created_at: row.map(|row| row.created_at),
                merged_into_head: merged.contains(id),
                cleanable: blocked.is_none(),
                blocked_reason: blocked.map(str::to_owned),
            }
        })
        .collect())
}

fn git_text(bytes: &[u8]) -> Result<&str, AppError> {
    std::str::from_utf8(bytes).map_err(|_| stale("Git returned a non-UTF-8 ref listing"))
}

fn stale(message: &str) -> AppError {
    AppError::new(ErrorCode::DecisionStale, message)
}
