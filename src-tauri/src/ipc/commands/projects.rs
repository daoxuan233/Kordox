use tauri::State;

use crate::{
    error::{AppError, ErrorCode},
    ipc::dto::{
        FileEntry, Page, Project, ProjectFilesReq, ProjectRegisterReq, ProjectUnregisterReq,
        ProjectUpdateReq, ProjectWorktreeDiscardReq, ProjectWorktreeListReq, ProjectWorktreeView,
        ProjectWriteLockStatus, ProjectWriteLockStatusReq,
    },
    AppState,
};

#[tauri::command]
pub async fn project_list(state: State<'_, AppState>) -> Result<Vec<Project>, AppError> {
    state.projects.list(&state.storage).await
}

#[tauri::command]
pub fn project_write_lock_status(
    req: ProjectWriteLockStatusReq,
    state: State<'_, AppState>,
) -> ProjectWriteLockStatus {
    state.project_write_locks.status(req.project_id)
}

#[tauri::command]
pub async fn project_worktree_list(
    req: ProjectWorktreeListReq,
    state: State<'_, AppState>,
) -> Result<Vec<ProjectWorktreeView>, AppError> {
    state.worktrees.list(&state.storage, req.project_id).await
}

#[tauri::command]
pub async fn project_worktree_discard(
    req: ProjectWorktreeDiscardReq,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state
        .worktrees
        .discard_as(&state.storage, super::desktop_owner(), req)
        .await
}

#[tauri::command]
pub async fn project_register(
    req: ProjectRegisterReq,
    state: State<'_, AppState>,
) -> Result<Project, AppError> {
    state.projects.register(&state.storage, req).await
}

#[tauri::command]
pub async fn project_update(
    req: ProjectUpdateReq,
    state: State<'_, AppState>,
) -> Result<Project, AppError> {
    state.projects.update(&state.storage, req).await
}

#[tauri::command]
pub async fn project_unregister(
    req: ProjectUnregisterReq,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state.projects.unregister(&state.storage, &req.id).await
}

#[tauri::command]
pub async fn project_files(
    req: serde_json::Value,
    state: State<'_, AppState>,
) -> Result<Page<FileEntry>, AppError> {
    // Keep missing, negative or non-integer limits in the structured IPC error contract.
    let req = serde_json::from_value::<ProjectFilesReq>(req)
        .map_err(|error| AppError::new(ErrorCode::InvalidArgument, error.to_string()))?;
    state.projects.files(&state.storage, req).await
}
