use arr_core::{
    devices::{self, DeviceAddSshReq, DevicePairLanReq, DeviceRemoveReq, DeviceView},
    local_share::{LocalShareStatus, LocalShareToggleReq},
};
use tauri::{AppHandle, Emitter, State};

use crate::{
    error::AppError,
    ipc::events::{EventEnvelope, NODE_STATUS},
    AppState,
};

#[tauri::command]
pub async fn device_list(state: State<'_, AppState>) -> Result<Vec<DeviceView>, AppError> {
    devices::list(&state.storage).await
}

#[tauri::command]
pub async fn device_add_ssh(
    req: DeviceAddSshReq,
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<DeviceView, AppError> {
    let record = state.ssh.add_device(req).await?;
    publish_nodes(&state, &app).await;
    devices::view(&state.storage, record).await
}

#[tauri::command]
pub async fn device_pair_lan(
    req: DevicePairLanReq,
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<DeviceView, AppError> {
    let record = state.lan.pair_device(req).await?;
    publish_nodes(&state, &app).await;
    devices::view(&state.storage, record).await
}

#[tauri::command]
pub async fn device_remove(
    req: DeviceRemoveReq,
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<(), AppError> {
    state.storage.remove_device(&req.id).await?;
    publish_nodes(&state, &app).await;
    Ok(())
}

#[tauri::command]
pub async fn local_share_status(state: State<'_, AppState>) -> Result<LocalShareStatus, AppError> {
    state.local_share.status().await
}

#[tauri::command]
pub async fn local_share_toggle(
    req: LocalShareToggleReq,
    state: State<'_, AppState>,
) -> Result<LocalShareStatus, AppError> {
    state.local_share.toggle(req).await
}

async fn publish_nodes(state: &AppState, app: &AppHandle) {
    let Ok(config) = state.aliases.config() else {
        return;
    };
    let Ok(nodes) = state.runners.node_status(&state.storage, &config).await else {
        return;
    };
    let _ = app.emit(NODE_STATUS, EventEnvelope::new(nodes));
}
