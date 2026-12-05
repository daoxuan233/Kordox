use std::path::PathBuf;

use crate::{
    error::{AppError, ErrorCode},
    ipc::dto::{BridgeProjectPatch, Project, ProjectRegisterReq, ProjectUpdateReq},
    storage::{repo::audit_logs::AuditEntry, Storage},
};

use super::{filesystem, ProjectService};

impl ProjectService {
    pub async fn list(&self, storage: &Storage) -> Result<Vec<Project>, AppError> {
        Ok(storage
            .list_projects(false)
            .await?
            .into_iter()
            .map(|record| record.project)
            .collect())
    }

    pub async fn register(
        &self,
        storage: &Storage,
        req: ProjectRegisterReq,
    ) -> Result<Project, AppError> {
        let (root, name) = filesystem(move || registration_path(req)).await?;
        // Compare and mutate under the same lock; SQLite's UNIQUE index is case sensitive.
        let _guard = self.registry.lock().await;
        let mut archived = None;
        for record in storage.list_projects(true).await? {
            if !same_root(&record.project.root_path, &root) {
                continue;
            }
            if record.archived_at.is_none() {
                return Err(AppError::new(
                    ErrorCode::ProjectAlreadyRegistered,
                    "Project path is already registered",
                ));
            }
            archived.get_or_insert(record.project);
        }
        if let Some(mut project) = archived {
            if project.name != name {
                project = storage
                    .update_project(ProjectUpdateReq {
                        id: project.id,
                        name: Some(name),
                        ui_collapsed: None,
                        sort_order: None,
                        bridge_project_id: BridgeProjectPatch::Unchanged,
                    })
                    .await?;
            }
            storage.set_project_archived(&project.id, false).await?;
            return Ok(project);
        }
        storage.create_project(name, root).await
    }

    pub async fn update(
        &self,
        storage: &Storage,
        mut req: ProjectUpdateReq,
    ) -> Result<Project, AppError> {
        if let BridgeProjectPatch::Set(id) = &req.bridge_project_id {
            if !(1..=128).contains(&id.len())
                || !id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte))
            {
                return Err(AppError::new(
                    ErrorCode::InvalidArgument,
                    "bridgeProjectId must match ^[A-Za-z0-9._:-]{1,128}$",
                ));
            }
        }
        if let Some(name) = &mut req.name {
            trim_nonempty(name, "Project name must not be empty")?;
        }
        let _guard = self.registry.lock().await;
        let _registration = storage.lock_project(&req.id).await?;
        active_project(storage, &req.id).await?;
        storage.update_project(req).await
    }

    pub async fn unregister(&self, storage: &Storage, id: &str) -> Result<(), AppError> {
        let _guard = self.registry.lock().await;
        let _registration = storage.lock_project(id).await?;
        storage.set_project_archived(id, true).await?;
        storage
            .append_audit_log(AuditEntry {
                actor: "user".into(),
                action: "project_unregister".into(),
                subject_type: Some("project".into()),
                subject_id: Some(id.into()),
                payload: None,
            })
            .await?;
        Ok(())
    }
}

pub(super) async fn active_project(storage: &Storage, id: &str) -> Result<Project, AppError> {
    storage
        .get_project(id)
        .await?
        .filter(|record| record.archived_at.is_none())
        .map(|record| record.project)
        .ok_or_else(|| AppError::new(ErrorCode::NotFound, "Active project was not found"))
}

fn registration_path(req: ProjectRegisterReq) -> Result<(String, String), AppError> {
    let invalid = || {
        AppError::new(
            ErrorCode::ProjectPathInvalid,
            "Project path must resolve to an existing directory",
        )
    };
    if req.path.is_empty() {
        return Err(invalid());
    }
    let root = dunce::canonicalize(PathBuf::from(req.path)).map_err(|_| invalid())?;
    if !root.is_dir() {
        return Err(invalid());
    }
    let root_path = root.to_str().ok_or_else(invalid)?;
    let name = req
        .name
        .filter(|name| !name.trim().is_empty())
        .map(|name| name.trim().to_owned())
        .unwrap_or_else(|| {
            root.file_name()
                .and_then(|name| name.to_str())
                .unwrap_or(root_path)
                .to_owned()
        });
    Ok((root_path.to_owned(), name))
}

pub(super) fn same_root(left: &str, right: &str) -> bool {
    left == right || (cfg!(windows) && windows_case_key(left).eq(windows_case_key(right)))
}

fn windows_case_key(path: &str) -> impl Iterator<Item = char> + '_ {
    path.chars().map(|character| {
        // Compare case without conflating multi-character spellings of distinct paths.
        let mut upper = character.to_uppercase();
        let first = upper.next().unwrap_or(character);
        if upper.next().is_none() {
            first
        } else {
            character
        }
    })
}

pub(super) fn trim_nonempty(value: &mut String, message: &'static str) -> Result<(), AppError> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(AppError::new(ErrorCode::InvalidArgument, message));
    }
    if trimmed.len() != value.len() {
        *value = trimmed.to_owned();
    }
    Ok(())
}
