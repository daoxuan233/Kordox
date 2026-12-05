use tauri::State;

use crate::{
    error::AppError,
    ipc::dto::{RunCancelReq, RunStartReq, RunStartRes, TranscriptPageReq, TranscriptPageRes},
    AppState,
};

#[tauri::command]
pub async fn run_start(
    req: RunStartReq,
    state: State<'_, AppState>,
) -> Result<RunStartRes, AppError> {
    state
        .runs
        .start(&state.storage, state.aliases.config()?, &state.runners, req)
        .await
}

#[tauri::command]
pub async fn run_cancel(req: RunCancelReq, state: State<'_, AppState>) -> Result<(), AppError> {
    state.runs.cancel(&state.storage, &req.span_id).await
}

#[tauri::command]
pub async fn transcript_page(
    req: TranscriptPageReq,
    state: State<'_, AppState>,
) -> Result<TranscriptPageRes, AppError> {
    state
        .storage
        .transcript_page(&req.span_id, req.after_seq, req.limit)
        .await
}
