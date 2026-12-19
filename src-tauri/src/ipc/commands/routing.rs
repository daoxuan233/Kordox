use crate::{
    error::AppError,
    ipc::dto::{RoutingSuggestionAcceptReq, RoutingSuggestionAccepted},
    AppState,
};
use tauri::State;

#[tauri::command]
pub async fn routing_suggestion_accept(
    req: RoutingSuggestionAcceptReq,
    state: State<'_, AppState>,
) -> Result<RoutingSuggestionAccepted, AppError> {
    state.orchestrator.routing_suggestion_accept(req).await
}
