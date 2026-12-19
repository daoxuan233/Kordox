use crate::{
    error::{AppError, ErrorCode},
    ipc::dto::{
        RaceScheduleConsentReq, RaceScheduleFiresReq, RaceScheduleFiresRes, RaceScheduleListReq,
        RaceScheduleSetStateReq, RaceScheduleUpsertReq, RaceScheduleView, RaceStartReq,
        RaceStarted,
    },
    AppState,
};
use tauri::{AppHandle, State};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

#[tauri::command]
pub async fn race_start(
    req: RaceStartReq,
    state: State<'_, AppState>,
) -> Result<RaceStarted, AppError> {
    state
        .orchestrator
        .race_start(state.aliases.config()?, req.spec)
        .await
}

#[tauri::command]
pub async fn race_schedule_list(
    req: RaceScheduleListReq,
    state: State<'_, AppState>,
) -> Result<Vec<RaceScheduleView>, AppError> {
    state.orchestrator.race_schedule_list(req.project_id).await
}

#[tauri::command]
pub async fn race_schedule_upsert(
    req: RaceScheduleUpsertReq,
    state: State<'_, AppState>,
) -> Result<RaceScheduleView, AppError> {
    state.orchestrator.race_schedule_upsert(req).await
}

#[tauri::command]
pub async fn race_schedule_consent(
    req: RaceScheduleConsentReq,
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<RaceScheduleView, AppError> {
    let s = state.orchestrator.race_consent_preview(&req).await?;
    let time = |m: u16| format!("{:02}:{:02}", m / 60, m % 60);
    let message=format!("Allow scheduled sandbox writes and automatic resume after quota resets?\nProject: {}\n{} to {} ({}, days mask {})\nModels: {}\nToken limit: {}, cost limit (micro USD): {} (0 = unlimited)\nDigest: {}",
        s.project_id,time(s.window_start_min),time(s.window_end_min),s.time_zone,s.days_mask,
        s.spec.seats.iter().map(|s|s.model.as_str()).collect::<Vec<_>>().join(", "),
        s.budget.max_tokens,s.budget.max_cost_micros,s.schedule_digest);
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .message(message)
        .title("Kordox: confirm race schedule")
        .buttons(MessageDialogButtons::OkCancel)
        .show(move |approved| {
            let _ = tx.send(approved);
        });
    if rx.await != Ok(true) {
        return Err(AppError::new(
            ErrorCode::CancelledByUser,
            "Race schedule not approved",
        ));
    }
    // Recompare the digest under the same writer lock as the consent audit.
    state.orchestrator.race_schedule_consent(req).await
}

#[tauri::command]
pub async fn race_schedule_set_state(
    req: RaceScheduleSetStateReq,
    state: State<'_, AppState>,
) -> Result<RaceScheduleView, AppError> {
    state.orchestrator.race_schedule_set_state(req).await
}

#[tauri::command]
pub async fn race_schedule_fires(
    req: RaceScheduleFiresReq,
    state: State<'_, AppState>,
) -> Result<RaceScheduleFiresRes, AppError> {
    state.orchestrator.race_schedule_fires(req).await
}
