use crate::{
    error::{AppError, ErrorCode},
    ipc::dto::{EvalReportReadReq, EvalReportView},
    AppState,
};
use tauri::State;

#[tauri::command]
pub async fn eval_report_read(
    req: EvalReportReadReq,
    state: State<'_, AppState>,
) -> Result<EvalReportView, AppError> {
    let data_dir = state.paths.data_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        arr_kernel::ipc::eval::eval_report_read(&data_dir, req)
    })
    .await
    .map_err(|_| AppError::new(ErrorCode::InvalidArgument, "Cannot read local eval report"))?
}
