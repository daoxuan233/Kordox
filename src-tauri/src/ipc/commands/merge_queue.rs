use tauri::State;

use crate::{
    error::AppError,
    ipc::dto::{MergeBatchReceipt, MergeQueueApplyReq, MergeQueueGetReq, MergeQueueView},
    sandbox::FilesystemSandboxStore,
    AppState,
};

fn store(state: &AppState) -> FilesystemSandboxStore {
    FilesystemSandboxStore::new(&state.paths)
        .with_exec(state.runners.exec().clone())
        .with_shared_baselines(state.runs.shared_baselines())
}

#[tauri::command]
pub async fn merge_queue_get(
    req: MergeQueueGetReq,
    state: State<'_, AppState>,
) -> Result<MergeQueueView, AppError> {
    store(&state).queue_view(&state.storage, req).await
}

#[tauri::command]
pub async fn merge_queue_apply(
    req: MergeQueueApplyReq,
    state: State<'_, AppState>,
) -> Result<MergeBatchReceipt, AppError> {
    let actor = arr_kernel_api::ActorContext::desktop_with_request(req.idempotency_key.clone());
    store(&state)
        .apply_queue_batch_with_events_as(
            &state.storage,
            &state.project_write_locks,
            actor,
            req,
            Some(state.queue_events.clone()),
        )
        .await
}
