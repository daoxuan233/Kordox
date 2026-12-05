use arr_cnp::types::*;
use serde::{de::DeserializeOwned, Serialize};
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
    ($neutral:ident, $legacy:ident, $method:ident, $request:ty, $legacy_request:ty, $result:ty, $legacy_result:ty) => {
        #[tauri::command]
        pub async fn $neutral(
            transport_id: String,
            req: $request,
            state: State<'_, AppState>,
        ) -> Result<$result, AppError> {
            state.runners.remote_ext(&transport_id)?.$method(req).await
        }

        // Migration alias used by the V1.1 desktop.
        #[tauri::command]
        pub async fn $legacy(
            req: $legacy_request,
            state: State<'_, AppState>,
        ) -> Result<$legacy_result, AppError> {
            let result = state
                .runners
                .remote_ext("mac-bridge")?
                .$method(convert(req)?)
                .await?;
            convert(result)
        }
    };
}

remote_command!(
    remote_task_inspect,
    bridge_task_inspect,
    inspect,
    RemoteTaskReq,
    BridgeTaskReq,
    RemoteTaskInspect,
    BridgeTaskInspect
);
remote_command!(
    remote_task_diff,
    bridge_task_diff,
    diff,
    RemoteTaskReq,
    BridgeTaskReq,
    RemoteTaskDiff,
    BridgeTaskDiff
);
remote_command!(
    remote_task_review,
    bridge_task_review,
    review,
    RemoteTaskReviewReq,
    BridgeTaskReviewReq,
    RemoteTaskSummary,
    BridgeTaskSummary
);
remote_command!(
    remote_task_merge,
    bridge_task_merge,
    merge,
    RemoteTaskMergeReq,
    BridgeTaskMergeReq,
    RemoteTaskSummary,
    BridgeTaskSummary
);
remote_command!(
    remote_task_discard,
    bridge_task_discard,
    discard,
    RemoteTaskDiscardReq,
    BridgeTaskDiscardReq,
    RemoteTaskDiscardReport,
    BridgeTaskDiscardReport
);
remote_command!(
    remote_iso_gc,
    bridge_iso_gc,
    iso_gc,
    RemoteIsoGcReq,
    BridgeIsoGcReq,
    RemoteIsoGcReport,
    BridgeIsoGcReport
);
remote_command!(
    remote_route_preview,
    bridge_route_preview,
    route_preview,
    RemoteRoutePreviewReq,
    BridgeRoutePreviewReq,
    RemoteRoutePreview,
    BridgeRoutePreview
);
remote_command!(
    remote_legacy_sync_pause,
    bridge_legacy_sync_pause,
    legacy_sync_pause,
    RemoteLegacySyncPauseReq,
    BridgeLegacySyncPauseReq,
    (),
    ()
);

#[tauri::command]
pub async fn remote_task_cancel(
    transport_id: String,
    req: RemoteTaskCancelReq,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    cancel(&state, &app, &transport_id, req).await
}

#[tauri::command]
pub async fn bridge_task_cancel(
    req: BridgeTaskCancelReq,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    cancel(&state, &app, "mac-bridge", convert(req)?).await
}

async fn cancel(
    state: &AppState,
    app: &AppHandle,
    transport_id: &str,
    req: RemoteTaskCancelReq,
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
    state.runners.remote_ext(transport_id)?.cancel(req).await?;
    if let Some(span) = state.storage.get_span(&span_id).await? {
        if app.emit(RUN_SPAN, EventEnvelope::new(span.view)).is_err() {
            tracing::warn!("Could not publish remote cancellation");
        }
    }
    Ok(())
}

fn convert<T: Serialize, U: DeserializeOwned>(value: T) -> Result<U, AppError> {
    serde_json::to_value(value)
        .and_then(serde_json::from_value)
        .map_err(|_| {
            AppError::new(
                ErrorCode::InvalidArgument,
                "Could not translate a V1.1 remote task payload",
            )
        })
}
