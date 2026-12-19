use super::desktop_owner;
use crate::{
    error::AppError,
    ipc::dto::{SeatNetworkSetReq, SeatNetworkView, SeatRef},
    AppState,
};
use arr_kernel::policy::PolicyEngine;
use tauri::State;

async fn live_view(state: &AppState, seat: &SeatRef, mut view: SeatNetworkView) -> SeatNetworkView {
    // A missing or broken route must not prevent revocation or imply enforcement.
    if let Ok(base) = state.aliases.config() {
        if let Ok(config) = PolicyEngine::seat_config(&state.storage, &base).await {
            view.enforcement =
                state
                    .runs
                    .seat_network_enforcement(&state.runners, &config, seat, &view);
        }
    }
    view
}

#[tauri::command]
pub async fn seat_network_get(
    seat: SeatRef,
    state: State<'_, AppState>,
) -> Result<SeatNetworkView, AppError> {
    let view = state.storage.seat_network_get(seat.clone()).await?;
    Ok(live_view(&state, &seat, view).await)
}

#[tauri::command]
pub async fn seat_network_set(
    req: SeatNetworkSetReq,
    state: State<'_, AppState>,
) -> Result<SeatNetworkView, AppError> {
    let seat = req.seat.clone();
    let view = state.storage.seat_network_set(desktop_owner(), req).await?;
    Ok(live_view(&state, &seat, view).await)
}
