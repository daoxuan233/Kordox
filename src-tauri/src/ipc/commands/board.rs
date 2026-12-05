use tauri::State;

use crate::{
    error::AppError,
    ipc::dto::{BoardSnapshotReq, WorkBoardSnapshot},
    telemetry::workboard,
    AppState,
};

#[tauri::command]
pub async fn board_snapshot(
    req: BoardSnapshotReq,
    state: State<'_, AppState>,
) -> Result<WorkBoardSnapshot, AppError> {
    workboard::snapshot(&state.storage, req).await
}
