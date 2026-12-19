use tauri::State;

use crate::{error::AppError, ipc::dto::EvidenceReportGetRes, storage::Storage, AppState};

#[tauri::command]
pub async fn evidence_report_get(
    batch_id: String,
    state: State<'_, AppState>,
) -> Result<EvidenceReportGetRes, AppError> {
    report(&state.storage, &batch_id).await
}

#[doc(hidden)]
pub async fn report(storage: &Storage, batch_id: &str) -> Result<EvidenceReportGetRes, AppError> {
    Ok(EvidenceReportGetRes {
        view: storage.evidence_report_view(batch_id).await?,
    })
}
