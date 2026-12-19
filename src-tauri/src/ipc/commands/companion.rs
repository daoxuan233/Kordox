use tauri::State;

use crate::{companion_host::desktop, error::AppError, ipc::dto::*, AppState};

#[tauri::command]
pub async fn companion_status(state: State<'_, AppState>) -> Result<CompanionStatus, AppError> {
    desktop(&state).status().await
}

#[tauri::command]
pub async fn companion_gateway_set(
    req: CompanionGatewaySetReq,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    desktop(&state).gateway_set(req.enabled).await
}

#[tauri::command]
pub async fn companion_settings_set(
    req: CompanionSettingsSetReq,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    desktop(&state).settings_set(req).await
}

#[tauri::command]
pub async fn companion_pair_begin(
    state: State<'_, AppState>,
) -> Result<CompanionPairBeginRes, AppError> {
    desktop(&state).pair_begin().await
}

#[tauri::command]
pub async fn companion_pair_confirm(
    req: CompanionPairConfirmReq,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    desktop(&state).pair_confirm(req).await
}

#[tauri::command]
pub async fn companion_device_update(
    req: CompanionDeviceUpdateReq,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    desktop(&state).device_update(req).await
}

#[tauri::command]
pub async fn companion_revoke(
    req: CompanionRevokeReq,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    desktop(&state).revoke(req).await
}

#[tauri::command]
pub async fn companion_sessions_list(
    state: State<'_, AppState>,
) -> Result<Vec<CompanionSessionInfo>, AppError> {
    desktop(&state).sessions_list().await
}
