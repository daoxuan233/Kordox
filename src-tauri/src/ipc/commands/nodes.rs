use tauri::State;

use crate::{error::AppError, ipc::dto::NodeStatus, AppState};

#[tauri::command]
pub async fn node_status(state: State<'_, AppState>) -> Result<Vec<NodeStatus>, AppError> {
    state
        .runners
        .node_status(&state.storage, &*state.aliases.config()?)
        .await
}
