use tauri::State;

use crate::{
    error::AppError,
    ipc::dto::{AliasSnapshot, AliasesPreviewReq, CommandPreview},
    policy::PolicyEngine,
    AppState,
};

#[tauri::command]
pub async fn aliases_snapshot(state: State<'_, AppState>) -> Result<AliasSnapshot, AppError> {
    let Ok(base) = state.aliases.config() else {
        return Ok(state.aliases.snapshot());
    };
    let config = PolicyEngine::runtime_config(&state.storage, &base).await?;
    Ok(state.aliases.runtime_view(&config))
}

#[tauri::command]
pub async fn aliases_reload(state: State<'_, AppState>) -> Result<AliasSnapshot, AppError> {
    let view = state.aliases.reload()?;
    let Ok(base) = state.aliases.config() else {
        return Ok(view);
    };
    let config = PolicyEngine::runtime_config(&state.storage, &base).await?;
    Ok(state.aliases.runtime_view(&config))
}

#[tauri::command]
pub async fn aliases_preview(
    req: AliasesPreviewReq,
    state: State<'_, AppState>,
) -> Result<CommandPreview, AppError> {
    let base = state.aliases.config()?;
    PolicyEngine::runtime_config(&state.storage, &base)
        .await?
        .preview(
            req.role,
            req.alias.as_deref(),
            req.effort,
            req.node.as_deref(),
        )
}
