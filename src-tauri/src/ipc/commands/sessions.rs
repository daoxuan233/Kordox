use tauri::{AppHandle, Emitter, State};

use crate::{
    error::AppError,
    ipc::{
        dto::{
            SessionCreateReq, SessionDetail, SessionDetailReq, SessionListReq, SessionSummary,
            SessionUpdateReq,
        },
        events::{SessionChangedEvent, SESSION_CHANGED},
    },
    AppState,
};

#[tauri::command]
pub async fn session_list(
    req: SessionListReq,
    state: State<'_, AppState>,
) -> Result<Vec<SessionSummary>, AppError> {
    state.projects.list_sessions(&state.storage, req).await
}

#[tauri::command]
pub async fn session_create(
    req: SessionCreateReq,
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<SessionSummary, AppError> {
    let session = state.projects.create_session(&state.storage, req).await?;
    emit_changed(&app, &session);
    Ok(session)
}

#[tauri::command]
pub async fn session_update(
    req: SessionUpdateReq,
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<SessionSummary, AppError> {
    let session = state.projects.update_session(&state.storage, req).await?;
    emit_changed(&app, &session);
    Ok(session)
}

#[tauri::command]
pub async fn session_detail(
    req: SessionDetailReq,
    state: State<'_, AppState>,
) -> Result<SessionDetail, AppError> {
    state.storage.session_detail(&req.session_id).await
}

fn emit_changed(app: &AppHandle, session: &SessionSummary) {
    if let Err(error) = app.emit(SESSION_CHANGED, SessionChangedEvent::new(session.clone())) {
        tracing::warn!(%error, "Could not emit session:changed");
    }
}
