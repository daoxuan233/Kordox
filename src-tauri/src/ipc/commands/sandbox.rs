use tauri::State;

use crate::{
    error::AppError,
    ipc::dto::{ArtifactContent, SandboxArtifactReadReq, SandboxMergeReq, SandboxMergeRes},
    sandbox::FilesystemSandboxStore,
    AppState,
};

#[tauri::command]
pub async fn sandbox_artifact_read(
    req: SandboxArtifactReadReq,
    state: State<'_, AppState>,
) -> Result<ArtifactContent, AppError> {
    FilesystemSandboxStore::new(&state.paths)
        .read_with_storage(&state.storage, req)
        .await
}

#[tauri::command]
pub async fn sandbox_merge_outputs(
    req: SandboxMergeReq,
    state: State<'_, AppState>,
) -> Result<SandboxMergeRes, AppError> {
    FilesystemSandboxStore::new(&state.paths)
        .merge_outputs(&state.storage, &state.project_write_locks, req)
        .await
}
