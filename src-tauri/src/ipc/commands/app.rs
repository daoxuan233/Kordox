use tauri::State;

use crate::{error::AppError, AppState};

use super::super::dto::{AppInfo, AppMarkReadyReq, IPC_VERSION};

#[tauri::command]
pub fn app_info(state: State<'_, AppState>) -> Result<AppInfo, AppError> {
    let paths = &state.paths;
    let version = env!("CARGO_PKG_VERSION");
    tracing::info!(version, ipc_version = IPC_VERSION, "app_info");
    Ok(AppInfo {
        version: version.into(),
        ipc_version: IPC_VERSION,
        data_dir: paths.data_dir.to_string_lossy().into_owned(),
        db_path: paths.db_path.to_string_lossy().into_owned(),
        aliases_path: paths.aliases_path.to_string_lossy().into_owned(),
        platform: std::env::consts::OS.into(),
    })
}

#[tauri::command]
pub fn app_mark_ready(req: AppMarkReadyReq, state: State<'_, AppState>) -> Result<(), AppError> {
    state.ready_ms.get_or_init(|| {
        let ready_ms = state.started_at.elapsed().as_millis() as u64;
        tracing::info!(
            ready_ms,
            first_paint_ms = req.first_paint_ms,
            "app_mark_ready"
        );
        ready_ms
    });
    Ok(())
}
