use tauri::State;

use crate::{
    error::AppError,
    ipc::dto::{
        ArtifactContent, SandboxArtifactReadReq, SandboxMergePreviewReq, SandboxMergePreviewRes,
        SandboxMergeRecoverReq, SandboxMergeReq, SandboxMergeRes,
    },
    sandbox::FilesystemSandboxStore,
    AppState,
};

#[tauri::command]
pub async fn sandbox_artifact_read(
    req: SandboxArtifactReadReq,
    state: State<'_, AppState>,
) -> Result<ArtifactContent, AppError> {
    FilesystemSandboxStore::new(&state.paths)
        .with_exec(state.runners.exec().clone())
        .read_with_storage(&state.storage, req)
        .await
}

#[tauri::command]
pub async fn sandbox_merge_recover(
    req: SandboxMergeRecoverReq,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    FilesystemSandboxStore::new(&state.paths)
        .with_exec(state.runners.exec().clone())
        .with_shared_baselines(state.runs.shared_baselines())
        .merge_recover(&state.storage, &state.project_write_locks, req)
        .await
}

#[tauri::command]
pub async fn sandbox_merge_outputs(
    req: Option<serde_json::Value>,
    state: State<'_, AppState>,
) -> Result<SandboxMergeRes, AppError> {
    let req = SandboxMergeReq::from_wire(req.unwrap_or_default())?;
    FilesystemSandboxStore::new(&state.paths)
        .with_exec(state.runners.exec().clone())
        .with_shared_baselines(state.runs.shared_baselines())
        .merge_outputs(&state.storage, &state.project_write_locks, req)
        .await
}

#[tauri::command]
pub async fn sandbox_merge_preview(
    req: SandboxMergePreviewReq,
    state: State<'_, AppState>,
) -> Result<SandboxMergePreviewRes, AppError> {
    FilesystemSandboxStore::new(&state.paths)
        .with_exec(state.runners.exec().clone())
        .with_shared_baselines(state.runs.shared_baselines())
        .merge_preview(&state.storage, req)
        .await
}

#[tauri::command]
pub async fn merge_rollback(
    req: crate::ipc::dto::MergeRollbackReq,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    FilesystemSandboxStore::new(&state.paths)
        .with_exec(state.runners.exec().clone())
        .with_shared_baselines(state.runs.shared_baselines())
        .merge_rollback(&state.storage, &state.project_write_locks, req)
        .await
}
