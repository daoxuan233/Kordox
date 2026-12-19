use super::desktop_owner;
use crate::{
    error::AppError,
    ipc::dto::{ExeCapsEntry, ExeCapsList, ExeCapsProbeReq},
    AppState,
};
use tauri::State;

#[tauri::command]
pub async fn exe_caps_list(state: State<'_, AppState>) -> Result<ExeCapsList, AppError> {
    let config = state.aliases.config()?;
    Ok(ExeCapsList {
        entries: state.storage.exe_caps_inventory(&config).await?,
        enabled_modules: crate::enabled_modules(),
    })
}

#[tauri::command]
pub async fn exe_caps_probe(
    req: ExeCapsProbeReq,
    state: State<'_, AppState>,
) -> Result<ExeCapsEntry, AppError> {
    let config = state.aliases.config()?;
    #[cfg(feature = "mod-drivers")]
    if req.is_mcp() {
        return state
            .storage
            .exe_caps_probe_with_mcp(
                desktop_owner(),
                req,
                &config,
                &state.runners,
                arr_kernel::runner::local_cli::mcp_sidecar(),
                arr_drivers::runner::probe::mcp_probe,
            )
            .await;
    }
    state
        .storage
        .exe_caps_probe(desktop_owner(), req, &config, &state.runners)
        .await
}
