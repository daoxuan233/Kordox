use tauri::State;

use crate::{
    error::AppError,
    ipc::dto::{
        OrchCancelReq, OrchDecideReq, OrchGetReq, OrchInterruptReq, OrchStartReq, OrchStartRes,
        OrchTriagePreviewReq, OrchWaitAndResumeReq, OrchestrationRunView, RunEventsPageReq,
        RunEventsPageRes, TriagePreview,
    },
    AppState,
};

#[tauri::command]
pub async fn orch_triage_preview(
    req: OrchTriagePreviewReq,
    state: State<'_, AppState>,
) -> Result<TriagePreview, AppError> {
    let config = state.aliases.config()?;
    state.orchestrator.triage_preview(&config, req).await
}

#[tauri::command]
pub async fn orch_start(
    req: OrchStartReq,
    state: State<'_, AppState>,
) -> Result<OrchStartRes, AppError> {
    state.orchestrator.start(state.aliases.config()?, req).await
}

#[tauri::command]
pub async fn orch_get(
    req: OrchGetReq,
    state: State<'_, AppState>,
) -> Result<OrchestrationRunView, AppError> {
    state.orchestrator.get(req).await
}

#[tauri::command]
pub async fn orch_decide(
    req: OrchDecideReq,
    state: State<'_, AppState>,
) -> Result<OrchestrationRunView, AppError> {
    state
        .orchestrator
        .decide_as(super::desktop_owner(), state.aliases.config().ok(), req)
        .await
}

#[tauri::command]
pub async fn orch_cancel(req: OrchCancelReq, state: State<'_, AppState>) -> Result<(), AppError> {
    state.orchestrator.cancel(req).await
}

#[tauri::command]
pub async fn orch_interrupt(
    req: OrchInterruptReq,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state.orchestrator.interrupt(req).await
}

#[tauri::command]
pub async fn orch_wait_and_resume(
    req: OrchWaitAndResumeReq,
    state: State<'_, AppState>,
) -> Result<OrchestrationRunView, AppError> {
    state
        .orchestrator
        .wait_and_resume(state.aliases.config().ok(), req)
        .await
}

#[tauri::command]
pub async fn run_events_page(
    req: RunEventsPageReq,
    state: State<'_, AppState>,
) -> Result<RunEventsPageRes, AppError> {
    state.orchestrator.run_events_page(req).await
}
