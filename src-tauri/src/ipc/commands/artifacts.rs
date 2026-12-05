use tauri::State;

use crate::{
    error::AppError,
    ipc::dto::{ArtifactContent, ArtifactReadReq},
    AppState,
};

#[tauri::command]
pub async fn artifact_read(
    req: ArtifactReadReq,
    state: State<'_, AppState>,
) -> Result<ArtifactContent, AppError> {
    state.projects.read_artifact(&state.storage, req).await
}
