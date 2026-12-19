use crate::{error::AppError, AppState};
use arr_kernel::orchestrator::events::race_report::{
    RaceReportGetReq, RaceReportGetResult, RaceWeeklyDto, RaceWeeklyGetReq,
};
use tauri::State;

#[tauri::command]
pub async fn race_report_get(
    req: RaceReportGetReq,
    state: State<'_, AppState>,
) -> Result<RaceReportGetResult, AppError> {
    state.storage.race_report_get(req.run_id).await
}

#[tauri::command]
pub async fn race_weekly_get(
    req: RaceWeeklyGetReq,
    state: State<'_, AppState>,
) -> Result<RaceWeeklyDto, AppError> {
    state
        .storage
        .race_weekly_get(req.project_id, req.end_ms)
        .await
}
