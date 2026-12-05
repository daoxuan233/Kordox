use tauri::State;

use crate::{
    error::AppError,
    ipc::dto::{Page, SpanToolEvent, SpanToolEventsReq},
    AppState,
};

#[tauri::command]
pub async fn span_tool_events(
    req: SpanToolEventsReq,
    state: State<'_, AppState>,
) -> Result<Page<SpanToolEvent>, AppError> {
    state
        .storage
        .list_tool_events_page(&req.span_id, req.cursor.as_deref(), req.limit)
        .await
}
