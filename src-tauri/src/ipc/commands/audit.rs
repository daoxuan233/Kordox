use tauri::State;

use crate::{
    error::AppError,
    ipc::dto::{AuditLogQueryReq, AuditLogQueryRes},
    AppState,
};

#[tauri::command]
pub async fn audit_logs_query(
    req: AuditLogQueryReq,
    state: State<'_, AppState>,
) -> Result<AuditLogQueryRes, AppError> {
    state.storage.query_audit_logs(req).await
}
