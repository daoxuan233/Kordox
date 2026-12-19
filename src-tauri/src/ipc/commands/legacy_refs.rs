use tauri::State;

use crate::{
    error::AppError,
    ipc::dto::{
        LegacyRefPreview, LegacyRefsCleanupReport, LegacyRefsCleanupReq, LegacyRefsPreviewReq,
    },
    AppState,
};

#[tauri::command]
pub async fn legacy_refs_preview(
    req: LegacyRefsPreviewReq,
    state: State<'_, AppState>,
) -> Result<Vec<LegacyRefPreview>, AppError> {
    state
        .worktrees
        .legacy_refs_preview(&state.storage, &req.project_id)
        .await
}

#[tauri::command]
pub async fn legacy_refs_cleanup(
    req: LegacyRefsCleanupReq,
    state: State<'_, AppState>,
) -> Result<LegacyRefsCleanupReport, AppError> {
    state
        .worktrees
        .legacy_refs_cleanup(&state.storage, req)
        .await
}
