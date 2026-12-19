use tauri::State;

use crate::{
    error::AppError,
    ipc::dto::{
        ApprovalAuditListReq, ApprovalAuditRecord, AuditChainReport, AuditLogQueryReq,
        AuditLogQueryRes,
    },
    storage::repo::approval_audit::AuditFilter,
    AppState,
};

#[tauri::command]
pub async fn audit_logs_query(
    req: AuditLogQueryReq,
    state: State<'_, AppState>,
) -> Result<AuditLogQueryRes, AppError> {
    state.storage.query_audit_logs(req).await
}

#[tauri::command]
pub async fn approval_audit_list(
    req: ApprovalAuditListReq,
    state: State<'_, AppState>,
) -> Result<Vec<ApprovalAuditRecord>, AppError> {
    let filter = AuditFilter {
        channel: req.channel,
        device_id: req.device_id,
        tier: req.tier,
        outcome: req.outcome,
        action: req.action,
    };
    state
        .storage
        .list_approval_audit(filter, req.before_seq, req.limit.unwrap_or(50))
        .await
}

#[tauri::command]
pub async fn approval_audit_verify(
    state: State<'_, AppState>,
) -> Result<AuditChainReport, AppError> {
    state.storage.verify_approval_audit_chain().await
}
