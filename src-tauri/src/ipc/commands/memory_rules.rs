use crate::{error::AppError, AppState};
use arr_kernel::ipc::dto::{
    MemoryItemReq, MemoryItemView, MemoryItemsListReq, MemoryItemsPage, MemoryRetireReceipt,
    MemoryRetireSuggestionsReq,
};
use tauri::State;

#[tauri::command]
pub async fn memory_items_list(
    req: MemoryItemsListReq,
    state: State<'_, AppState>,
) -> Result<MemoryItemsPage, AppError> {
    state.orchestrator.memory_items_list(req).await
}

#[tauri::command]
pub async fn memory_item_sync(
    req: MemoryItemReq,
    state: State<'_, AppState>,
) -> Result<MemoryItemView, AppError> {
    state.orchestrator.memory_item_sync(req).await
}

#[tauri::command]
pub async fn memory_retire_suggestions(
    req: MemoryRetireSuggestionsReq,
    state: State<'_, AppState>,
) -> Result<Vec<MemoryItemView>, AppError> {
    state.orchestrator.memory_retire_suggestions(req).await
}

#[tauri::command]
pub async fn memory_item_retire(
    req: MemoryItemReq,
    state: State<'_, AppState>,
) -> Result<MemoryRetireReceipt, AppError> {
    state.orchestrator.memory_item_retire(req).await
}
