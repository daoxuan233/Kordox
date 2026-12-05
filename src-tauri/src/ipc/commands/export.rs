use tauri::State;

use crate::{
    error::AppError,
    ipc::dto::{OrchExportReq, OrchExportRes},
    AppState,
};

#[tauri::command]
pub async fn orch_export_bundle(
    req: OrchExportReq,
    state: State<'_, AppState>,
) -> Result<OrchExportRes, AppError> {
    let strip = state
        .aliases
        .config()
        .ok()
        .map(|c| c.policies.env_strip.clone())
        .unwrap_or_default();
    crate::export::bundle(&state.storage, state.paths.data_dir.clone(), strip, req).await
}
