use tauri::{AppHandle, Emitter, State};
use tokio::sync::Mutex;

use crate::{
    error::{AppError, ErrorCode},
    ipc::{
        dto::{CliProbeReq, CliProbeResult, CliStatus},
        events::{CliStatusEvent, CLI_STATUS},
    },
    runner::probe,
    AppState,
};

static REFRESH: Mutex<()> = Mutex::const_new(());

#[tauri::command]
pub async fn cli_state_import(
    driver_id: String,
    confirmed: bool,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let base = state.aliases.config()?;
    let config = crate::policy::PolicyEngine::runtime_config(&state.storage, &base).await?;
    let home = std::env::home_dir()
        .ok_or_else(|| AppError::new(ErrorCode::SandboxViolation, "Missing real home"))?;
    state
        .runs
        .import_state_files(
            &state.storage,
            (*config).clone(),
            driver_id,
            home,
            confirmed,
        )
        .await
}

#[tauri::command]
pub async fn cli_status(state: State<'_, AppState>) -> Result<Vec<CliStatus>, AppError> {
    probe::status(&state.aliases, &state.storage).await
}

#[tauri::command]
pub async fn cli_probe(
    req: CliProbeReq,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Vec<CliProbeResult>, AppError> {
    let _guard = REFRESH.lock().await;
    let remotes: Vec<_> = state
        .runners
        .ids()
        .filter(|id| {
            *id != "local"
                && req
                    .executables
                    .as_ref()
                    .is_none_or(|ids| ids.iter().any(|selected| selected == *id))
        })
        .collect();
    if req.live && req.executables.is_some() && !remotes.is_empty() {
        return Err(AppError::new(
            ErrorCode::InvalidArgument,
            "Transport probes are passive",
        ));
    }
    let live = req.live;
    let (mut results, challenge) = match probe::refresh_with_status(
        state.runners.exec(),
        &state.aliases,
        &state.storage,
        req,
        |statuses| {
            if app.emit(CLI_STATUS, CliStatusEvent::new(statuses)).is_err() {
                tracing::warn!("Failed to emit CLI status event");
            }
        },
    )
    .await
    {
        Ok(results) => (results, None),
        Err(error)
            if matches!(
                error.code,
                ErrorCode::ConfirmationRequired | ErrorCode::ConfirmDigestMismatch
            ) =>
        {
            (Vec::new(), Some(error))
        }
        Err(error) => return Err(error),
    };
    for id in remotes.into_iter().filter(|_| !live) {
        let started = std::time::Instant::now();
        let result = state.runners.probe_health(&state.storage, id).await;
        if let Ok(nodes) = state
            .runners
            .node_status(&state.storage, &*state.aliases.config()?)
            .await
        {
            let _ = app.emit(
                crate::ipc::events::NODE_STATUS,
                crate::ipc::events::EventEnvelope::new(nodes),
            );
        }
        let record = state.storage.latest_cli_probe(id, Some(false)).await?;
        let Some(record) = record else {
            results.push(CliProbeResult {
                executable: id.into(),
                ok: result.is_ok(),
                live: false,
                version: None,
                resolved_path: None,
                program_kind: None,
                error_code: result.as_ref().err().and_then(|error| {
                    serde_json::to_value(error.code)
                        .ok()?
                        .as_str()
                        .map(str::to_owned)
                }),
                detail: result.err().map(|error| error.message),
                duration_ms: u64::try_from(started.elapsed().as_millis()).ok(),
                probed_at: crate::clock::now_utc_ms(),
            });
            continue;
        };
        let probe = record.probe;
        results.push(CliProbeResult {
            executable: probe.executable,
            ok: probe.ok,
            live: false,
            version: probe.version,
            resolved_path: probe.resolved_path,
            program_kind: probe.program_kind,
            error_code: probe
                .error_code
                .and_then(|code| serde_json::to_value(code).ok()?.as_str().map(str::to_owned)),
            detail: probe
                .detail
                .as_ref()
                .and_then(|v| v.get("summary")?.as_str().map(str::to_owned)),
            duration_ms: u64::try_from(started.elapsed().as_millis()).ok(),
            probed_at: probe.probed_at,
        });
    }
    challenge.map_or(Ok(results), Err)
}
