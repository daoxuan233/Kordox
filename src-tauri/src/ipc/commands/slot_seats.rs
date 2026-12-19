use super::desktop_owner;
use crate::{
    error::AppError,
    ipc::dto::{SlotSeatsSetReq, SlotSeatsView},
    AppState,
};
use tauri::State;

#[tauri::command]
pub async fn slot_seats_get(state: State<'_, AppState>) -> Result<SlotSeatsView, AppError> {
    let base = state.aliases.config()?;
    state.storage.slot_seats_get(&base).await
}

#[tauri::command]
pub async fn slot_seats_set(
    req: SlotSeatsSetReq,
    state: State<'_, AppState>,
) -> Result<SlotSeatsView, AppError> {
    let base = state.aliases.config()?;
    state
        .storage
        .slot_seats_set(desktop_owner(), req, &base)
        .await
}
