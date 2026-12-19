use tauri::{AppHandle, Emitter, State};

use crate::{
    drivers::probe_driver,
    error::{AppError, ErrorCode},
    ipc::{
        dto::{
            ConsentGetReq, ConsentGrantReq, ConsentRecord, CustomDriver, DriverDeleteReq,
            DriverProbeReq, DriverProbeResult, DriverUpsertReq, PolicyProfile, PolicyUpdateReq,
            PreflightReport, PreflightReq,
        },
        events::{CliStatusEvent, CLI_STATUS},
    },
    preflight,
    runner::probe,
    AppState,
};

#[tauri::command]
pub async fn consent_get(
    req: ConsentGetReq,
    state: State<'_, AppState>,
) -> Result<Option<ConsentRecord>, AppError> {
    state.storage.get_consent(req.scope).await
}

#[tauri::command]
pub async fn consent_grant(
    req: ConsentGrantReq,
    state: State<'_, AppState>,
) -> Result<ConsentRecord, AppError> {
    state
        .storage
        .decide_consent_as(super::desktop_owner(), req)
        .await
}

#[tauri::command]
pub async fn policy_get(state: State<'_, AppState>) -> Result<PolicyProfile, AppError> {
    state.storage.active_policy().await
}

#[tauri::command]
pub async fn policy_update(
    req: PolicyUpdateReq,
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<PolicyProfile, AppError> {
    let profile = state
        .storage
        .update_policy_as(super::desktop_owner(), req)
        .await?;
    emit_status(&state, &app).await;
    Ok(profile)
}

#[tauri::command]
pub async fn driver_list(state: State<'_, AppState>) -> Result<Vec<CustomDriver>, AppError> {
    state.storage.list_custom_drivers().await
}

#[tauri::command]
pub async fn driver_upsert(
    req: DriverUpsertReq,
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<CustomDriver, AppError> {
    let config = state.aliases.config()?;
    if config.executables.contains_key(&req.spec.id) || config.aliases.contains_key(&req.spec.id) {
        return Err(AppError::new(
            ErrorCode::InvalidArgument,
            "Driver ID conflicts with an existing executable or alias",
        ));
    }
    let driver = state
        .storage
        .upsert_custom_driver(req.spec, req.enabled)
        .await?;
    emit_status(&state, &app).await;
    Ok(driver)
}

#[tauri::command]
pub async fn driver_delete(
    req: DriverDeleteReq,
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<(), AppError> {
    state.storage.delete_custom_driver(&req.id).await?;
    emit_status(&state, &app).await;
    Ok(())
}

#[tauri::command]
pub async fn driver_probe(
    req: DriverProbeReq,
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<DriverProbeResult, AppError> {
    let config = state.aliases.config()?;
    let result = probe_driver(state.runners.exec(), &state.storage, &config, req).await?;
    emit_status(&state, &app).await;
    Ok(result)
}

#[tauri::command]
pub async fn preflight_check(
    req: PreflightReq,
    state: State<'_, AppState>,
) -> Result<PreflightReport, AppError> {
    let config = state.aliases.config()?;
    preflight::check(&state.storage, &config, &state.project_write_locks, req).await
}

async fn emit_status(state: &AppState, app: &AppHandle) {
    if let Ok(statuses) = probe::status(&state.aliases, &state.storage).await {
        if app.emit(CLI_STATUS, CliStatusEvent::new(statuses)).is_err() {
            tracing::warn!("Failed to emit CLI status event");
        }
    }
}
