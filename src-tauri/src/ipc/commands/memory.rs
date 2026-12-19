use crate::{error::AppError, AppState};
use arr_kernel::ipc::dto::{
    MemoryCandidateResolveReq, MemoryCandidatesListReq, MemoryCandidatesPage, MemoryResolveReceipt,
};
use tauri::State;

#[tauri::command]
pub async fn memory_candidates_list(
    req: MemoryCandidatesListReq,
    state: State<'_, AppState>,
) -> Result<MemoryCandidatesPage, AppError> {
    state.orchestrator.memory_candidates_list(req).await
}

#[tauri::command]
pub async fn memory_candidate_resolve(
    req: MemoryCandidateResolveReq,
    state: State<'_, AppState>,
) -> Result<MemoryResolveReceipt, AppError> {
    state.orchestrator.memory_candidate_resolve(req).await
}
