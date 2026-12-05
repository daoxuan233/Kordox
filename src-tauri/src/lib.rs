#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

pub use arr_core::{
    aliases, clock, drivers, error, export, guard, ids, orchestrator, policy, preflight, projects,
    runner, runs, sandbox, storage, telemetry, transport,
};
pub mod ipc;
pub mod logging;
pub mod paths;
mod webview_tuning;

#[cfg(feature = "e2e-hooks")]
mod e2e;

use std::{sync::OnceLock, time::Instant};

use tauri::{Emitter, Manager, WebviewWindowBuilder};
use tracing_appender::non_blocking::WorkerGuard;

use crate::{
    error::{AppError, ErrorCode},
    ipc::commands,
    paths::AppPaths,
    runner::contract::RunnerSet,
};

const MAIN_WINDOW: &str = "main";

pub struct AppState {
    pub paths: AppPaths,
    pub storage: storage::Storage,
    pub aliases: std::sync::Arc<aliases::ModelAliasRegistry>,
    pub projects: projects::ProjectService,
    pub runs: runs::RunService,
    pub runners: RunnerSet,
    pub orchestrator: orchestrator::OrchestratorEngine,
    pub plugins: transport::SidecarManager,
    pub ssh: std::sync::Arc<transport::SshTransport>,
    pub lan: std::sync::Arc<transport::LanNodeTransport>,
    pub local_share: arr_core::local_share::LocalNodeShareService,
    pub project_write_locks: projects::write_lock::ProjectWriteLock,
    pub worktrees: sandbox::worktree::WorktreeManager,
    pub(crate) started_at: Instant,
    pub(crate) ready_ms: OnceLock<u64>,
    _logging_guard: WorkerGuard,
}

pub fn run(started_at: Instant) -> tauri::Result<()> {
    tauri::Builder::default()
        // Single-instance must run before any other plugin or application setup.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
                for result in [window.unminimize(), window.show(), window.set_focus()] {
                    if result.is_err() {
                        tracing::warn!("Could not bring the main window to the foreground");
                    }
                }
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            let mut paths = paths::resolve(app.handle())?;
            let logging_guard = logging::init(&paths.log_dir)?;
            let storage = storage::Storage::init(&paths)?;
            if paths::aliases_override().is_none() {
            let overrides = paths.config_dir.join("v3/overrides.json");
            match tauri::async_runtime::block_on(arr_core::config_v3::migrate_legacy_aliases_to_v3(
                &storage,
                &paths.aliases_path,
                &overrides,
            )) {
                Ok(Some(path)) => paths.aliases_path = path,
                Ok(None) => match arr_core::config_v3::initialize_v3_overrides(&overrides) {
                    Ok(()) => paths.aliases_path = overrides,
                    Err(error) => tracing::warn!(code = ?error.code, "Could not initialize v3 alias overrides"),
                },
                Err(error) => {
                    tracing::warn!(code = ?error.code, "Could not migrate alias configuration")
                }
            }
            }
            let events = app.handle().clone();
            let aliases =
                std::sync::Arc::new(aliases::ModelAliasRegistry::init(&paths, move |event| {
                    if events.emit(ipc::events::ALIASES_RELOADED, event).is_err() {
                        tracing::warn!("Could not publish alias reload");
                    }
                }));
            let events = app.handle().clone();
            let runs = runs::RunService::init(&paths, move |event| {
                ipc::events::publish_run(&events, event)
            });
            let local_aliases = aliases.clone();
            let local_storage = storage.clone();
            let local =
                runner::local_cli::LocalTransport::headless().with_health(Box::new(move || {
                    let aliases = local_aliases.clone();
                    let storage = local_storage.clone();
                    Box::pin(
                        async move { runner::local_cli::node_health(&aliases, &storage).await },
                    )
                }));
            let (mut runners, ssh, lan) = RunnerSet::with_local(std::sync::Arc::new(local))
                .with_devices(storage.clone(), &paths.data_dir)?;
            let local_share = arr_core::local_share::LocalNodeShareService::new(paths.data_dir.join("asnode"));
            let plugins = transport::SidecarManager::discover(&paths, &mut runners);
            let projects = projects::ProjectService::init(&paths);
            let worktrees = sandbox::worktree::WorktreeManager::new(&paths.data_dir);
            let project_write_locks = projects::write_lock::ProjectWriteLock::default();
            let events = app.handle().clone();
            let orchestrator = orchestrator::OrchestratorEngine::new(
                storage.clone(),
                runs.clone(),
                runners.clone(),
            )
            .with_write_locks(project_write_locks.clone())
            .with_emitter(move |event| {
                if events.emit(ipc::events::ORCH_RUN, event).is_err() {
                    tracing::warn!("Could not publish orchestration update");
                }
            });
            app.manage(AppState {
                paths,
                storage,
                aliases,
                projects,
                runs,
                runners,
                orchestrator,
                plugins,
                ssh,
                lan,
                local_share,
                project_write_locks,
                worktrees,
                started_at,
                ready_ms: OnceLock::new(),
                _logging_guard: logging_guard,
            });

            let events = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                let state = events.state::<AppState>();
                let mut probes = tokio::task::JoinSet::new();
                for id in state.runners.ids().filter(|id| *id != "local") {
                    let id = id.to_owned();
                    let runners = state.runners.clone();
                    let storage = state.storage.clone();
                    probes.spawn(async move {
                        if let Err(error) = runners.probe_health(&storage, &id).await {
                            let transport = arr_cnp::redact::Redactor::diagnostics().text(&id);
                            tracing::warn!(transport, "Transport health check failed: {error}");
                        }
                    });
                }
                while let Some(result) = probes.join_next().await {
                    if result.is_err() {
                        tracing::warn!("Transport health check did not complete");
                    }
                    let Ok(config) = state.aliases.config() else {
                        continue;
                    };
                    if let Ok(nodes) = state.runners.node_status(&state.storage, &config).await {
                        let _ = events.emit(ipc::events::NODE_STATUS, ipc::events::EventEnvelope::new(nodes));
                    }
                }
            });

            let config = app
                .config()
                .app
                .windows
                .iter()
                .find(|config| config.label == MAIN_WINDOW)
                .ok_or_else(|| {
                    AppError::new(ErrorCode::ConfigInvalid, "Main window is not configured")
                })?;
            let builder = WebviewWindowBuilder::from_config(app, config)?;
            webview_tuning::apply(builder).build()?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::app::app_info,
            commands::app::app_mark_ready,
            commands::settings::settings_get,
            commands::settings::settings_update,
            commands::projects::project_list,
            commands::projects::project_register,
            commands::projects::project_update,
            commands::projects::project_unregister,
            commands::projects::project_files,
            commands::sessions::session_list,
            commands::sessions::session_create,
            commands::sessions::session_update,
            commands::sessions::session_detail,
            commands::runs::run_start,
            commands::runs::run_cancel,
            commands::runs::transcript_page,
            commands::artifacts::artifact_read,
            commands::aliases::aliases_snapshot,
            commands::aliases::aliases_reload,
            commands::aliases::aliases_preview,
            commands::cli::cli_status,
            commands::cli::cli_probe,
            commands::policy_cli::consent_get,
            commands::policy_cli::consent_grant,
            commands::policy_cli::policy_get,
            commands::policy_cli::policy_update,
            commands::policy_cli::driver_list,
            commands::policy_cli::driver_upsert,
            commands::policy_cli::driver_delete,
            commands::policy_cli::driver_probe,
            commands::policy_cli::preflight_check,
            commands::workflow::workflow_list,
            commands::workflow::workflow_get,
            commands::workflow::workflow_save,
            commands::workflow::workflow_clone,
            commands::workflow::workflow_delete,
            commands::remote_tasks::plugin_list,
            commands::remote_tasks::remote_task_inspect,
            commands::remote_tasks::remote_task_diff,
            commands::remote_tasks::remote_task_review,
            commands::remote_tasks::remote_task_merge,
            commands::remote_tasks::remote_task_discard,
            commands::remote_tasks::remote_task_cancel,
            commands::remote_tasks::remote_route_preview,
            commands::remote_tasks::remote_legacy_sync_pause,
            commands::remote_tasks::remote_iso_gc,
            commands::devices::device_list,
            commands::devices::device_add_ssh,
            commands::devices::device_pair_lan,
            commands::devices::device_remove,
            commands::devices::local_share_status,
            commands::devices::local_share_toggle,
            commands::nodes::node_status,
            commands::remote_tasks::bridge_task_cancel,
            commands::orchestration::orch_triage_preview,
            commands::orchestration::orch_start,
            commands::orchestration::orch_get,
            commands::orchestration::orch_decide,
            commands::orchestration::orch_cancel,
            commands::spans::span_tool_events,
            commands::board::board_snapshot,
            commands::sandbox::sandbox_artifact_read,
            commands::remote_tasks::bridge_iso_gc,
            commands::remote_tasks::bridge_task_discard,
            commands::remote_tasks::bridge_task_inspect,
            commands::remote_tasks::bridge_task_diff,
            commands::remote_tasks::bridge_route_preview,
            commands::remote_tasks::bridge_task_review,
            commands::remote_tasks::bridge_legacy_sync_pause,
            commands::orchestration::orch_interrupt,
            commands::audit::audit_logs_query,
            commands::export::orch_export_bundle,
            commands::projects::project_write_lock_status,
            commands::projects::project_worktree_list,
            commands::projects::project_worktree_discard,
            commands::sandbox::sandbox_merge_outputs,
            commands::remote_tasks::bridge_task_merge,
        ])
        .build(tauri::generate_context!())?
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                tauri::async_runtime::block_on(async {
                    let state = app.state::<AppState>();
                    state.orchestrator.stop().await;
                    if let Err(error) = state.local_share.stop().await {
                        tracing::warn!(code = ?error.code, "Could not stop the compute node listener");
                    }
                });
            }
        });
    Ok(())
}
