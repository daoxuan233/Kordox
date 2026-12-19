use tauri::State;

use crate::{
    error::{AppError, ErrorCode},
    ipc::dto::WorkflowTemplateDocument,
    ipc::dto::{WorkflowCloneReq, WorkflowDeleteReq, WorkflowGetReq, WorkflowSaveReq},
    AppState,
};

#[tauri::command]
pub async fn workflow_list(
    state: State<'_, AppState>,
) -> Result<Vec<WorkflowTemplateDocument>, AppError> {
    state.storage.list_workflow_documents().await
}

#[tauri::command]
pub async fn workflow_get(
    req: WorkflowGetReq,
    state: State<'_, AppState>,
) -> Result<WorkflowTemplateDocument, AppError> {
    state
        .storage
        .get_workflow_document(&req.id)
        .await?
        .ok_or_else(|| AppError::new(ErrorCode::NotFound, "Workflow template was not found"))
}

#[tauri::command]
pub async fn workflow_save(
    req: WorkflowSaveReq,
    state: State<'_, AppState>,
) -> Result<WorkflowTemplateDocument, AppError> {
    state.storage.save_workflow_document(req.template).await
}

#[tauri::command]
pub async fn workflow_clone(
    req: WorkflowCloneReq,
    state: State<'_, AppState>,
) -> Result<WorkflowTemplateDocument, AppError> {
    state
        .storage
        .clone_workflow_document(&req.source_id, req.name)
        .await
}

#[tauri::command]
pub async fn workflow_delete(
    req: WorkflowDeleteReq,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state.storage.delete_workflow_template(&req.id).await
}
