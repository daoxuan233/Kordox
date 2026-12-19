use serde_json::Value;
use tauri::State;

use crate::{
    error::{AppError, ErrorCode},
    ipc::dto::{FeatureSettings, Settings, SettingsUpdateReq},
    storage::{repo::settings::FEATURE_SETTING_KEYS, Storage},
    trace_recorder::TraceRecorder,
    AppState,
};

#[tauri::command]
pub async fn settings_get(state: State<'_, AppState>) -> Result<Settings, AppError> {
    state.storage.settings_get().await
}

#[tauri::command]
pub async fn feature_setting_set(
    key: String,
    value: Value,
    state: State<'_, AppState>,
) -> Result<FeatureSettings, AppError> {
    apply_feature_setting(&state.storage, key, value).await
}

#[doc(hidden)]
pub async fn apply_feature_setting(
    storage: &Storage,
    key: String,
    value: Value,
) -> Result<FeatureSettings, AppError> {
    storage.feature_setting_set(&key, value).await
}

#[tauri::command]
pub async fn trace_record_enabled_get(
    project_id: String,
    recorder: State<'_, TraceRecorder>,
) -> Result<bool, AppError> {
    recorder.enabled(&project_id).await
}

#[tauri::command]
pub async fn trace_record_enabled_set(
    project_id: String,
    enabled: bool,
    recorder: State<'_, TraceRecorder>,
) -> Result<bool, AppError> {
    recorder.set_enabled(&project_id, enabled).await
}

#[tauri::command]
pub async fn trace_inspect(
    project_id: String,
    run_id: String,
    recorder: State<'_, TraceRecorder>,
) -> Result<String, AppError> {
    recorder.inspect(&project_id, &run_id).await
}

#[tauri::command]
pub async fn settings_update(req: Value, state: State<'_, AppState>) -> Result<Settings, AppError> {
    apply_settings_patch(&state.storage, req).await
}

#[doc(hidden)]
pub async fn apply_settings_patch(storage: &Storage, req: Value) -> Result<Settings, AppError> {
    let patch = decode_patch(req)?;
    if let Some(seat) = patch.revoke_seat {
        storage.revoke_seat(seat).await?;
        return storage.settings_get().await;
    }
    storage.settings_update(patch).await
}

fn decode_patch(req: Value) -> Result<SettingsUpdateReq, AppError> {
    for key in FEATURE_SETTING_KEYS {
        if req.get(key).is_some() {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                format!("{key}: use feature_setting_set instead of settings_update"),
            ));
        }
    }
    if req.get("revokeSeat").is_some_and(|value| !value.is_null())
        && req.as_object().is_some_and(|patch| patch.len() != 1)
    {
        return Err(AppError::new(
            ErrorCode::InvalidArgument,
            "Revoke a seat separately from other settings",
        ));
    }
    // Decode inside the command so R3Limit rejection has the structured IPC error code.
    if req
        .pointer("/review/r3Limit")
        .is_some_and(|limit| !matches!(limit.as_u64(), Some(1 | 2)))
    {
        return Err(AppError::new(
            ErrorCode::InvalidArgument,
            "r3Limit must be 1 or 2",
        ));
    }
    serde_json::from_value(req)
        .map_err(|_| AppError::new(ErrorCode::InvalidArgument, "Invalid settings patch"))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::ipc::dto::{R3Limit, WriteIsolationMode};

    #[test]
    fn settings_ipc_decodes_write_isolation_as_a_top_level_patch() -> Result<(), AppError> {
        let patch = decode_patch(json!({"writeIsolation": "git_worktree"}))?;
        assert_eq!(patch.write_isolation, Some(WriteIsolationMode::GitWorktree));
        assert!(patch.review.is_none() && patch.route_pins.is_none());
        assert_eq!(
            decode_patch(json!({"writeIsolation": "local"}))
                .err()
                .map(|e| e.code),
            Some(ErrorCode::InvalidArgument)
        );
        Ok(())
    }

    #[test]
    fn settings_ipc_maps_invalid_r3_limit_to_invalid_argument() -> Result<(), AppError> {
        for invalid in [
            json!(0),
            json!(3),
            json!(-1),
            json!(256),
            json!("2"),
            json!(null),
        ] {
            let req =
                json!({"review":{"master":true,"r1":true,"r2":true,"r3":true,"r3Limit":invalid}});
            assert_eq!(
                decode_patch(req).err().map(|error| error.code),
                Some(ErrorCode::InvalidArgument)
            );
        }
        let req = json!({"review":{"master":true,"r1":true,"r2":true,"r3":true,"r3Limit":1}});
        assert_eq!(
            decode_patch(req)?.review.map(|review| review.r3_limit),
            Some(R3Limit::One)
        );
        Ok(())
    }
}
