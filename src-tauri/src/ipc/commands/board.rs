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

#[tauri::command]
pub async fn inbox_list(
    req: crate::ipc::dto::InboxListReq,
    state: State<'_, AppState>,
) -> Result<crate::ipc::dto::InboxListResult, AppError> {
    use crate::error::ErrorCode;
    use rusqlite::{Connection, OpenFlags};

    let path = state.paths.db_path.clone();
    let failure = || AppError::new(ErrorCode::DbError, "Could not read the Companion inbox");
    tauri::async_runtime::spawn_blocking(move || {
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|_| failure())?;
        arr_kernel::companion::inbox::project(&conn, None, req.segment)
    })
    .await
    .map_err(|_| failure())?
}
