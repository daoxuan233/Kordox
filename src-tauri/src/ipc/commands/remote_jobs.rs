use arr_cnp::types::*;
use tauri::{AppHandle, Emitter, State};

use crate::{
    error::{AppError, ErrorCode},
    ipc::events::{EventEnvelope, RUN_SPAN},
    AppState,
};

#[tauri::command]
pub fn plugin_list(state: State<'_, AppState>) -> Vec<PluginStatusView> {
    let config = state.aliases.config().ok();
    let expected = config.iter().flat_map(|config| config.runners.keys());
    state.plugins.list(expected)
}

macro_rules! remote_command {
    ($neutral:ident, $method:ident, $request:ty, $result:ty) => {
        #[tauri::command]
        pub async fn $neutral(
            transport_id: String,
            req: $request,
            state: State<'_, AppState>,
        ) -> Result<$result, AppError> {
            state.runners.remote_ext(&transport_id)?.$method(req).await
        }
    };
}

remote_command!(remote_job_inspect, inspect, RemoteJobReq, RemoteJobInspect);
remote_command!(remote_job_diff, diff, RemoteJobReq, RemoteJobDiff);
remote_command!(
    remote_job_review,
    review,
    RemoteJobReviewReq,
    RemoteJobSummary
);
remote_command!(remote_job_merge, merge, RemoteJobMergeReq, RemoteJobSummary);
remote_command!(
    remote_job_discard,
    discard,
    RemoteJobDiscardReq,
    RemoteJobDiscardReport
);
remote_command!(remote_iso_gc, iso_gc, RemoteIsoGcReq, RemoteIsoGcReport);
remote_command!(
    remote_route_preview,
    route_preview,
    RemoteRoutePreviewReq,
    RemoteRoutePreview
);

#[tauri::command]
pub async fn remote_job_cancel(
    transport_id: String,
    req: RemoteJobCancelReq,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let span_id = req.span_id.clone();
    let span = state
        .storage
        .get_span(&span_id)
        .await?
        .ok_or_else(|| AppError::new(ErrorCode::NotFound, "Span was not found"))?;
    if span.view.runner.as_str() != transport_id {
        return Err(AppError::new(
            ErrorCode::InvalidArgument,
            "Span belongs to a different transport",
        ));
    }
    state.runners.remote_ext(&transport_id)?.cancel(req).await?;
    if let Some(span) = state.storage.get_span(&span_id).await? {
        if app.emit(RUN_SPAN, EventEnvelope::new(span.view)).is_err() {
            tracing::warn!("Could not publish remote cancellation");
        }
    }
    Ok(())
}
