#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

pub use arr_kernel::{
    aliases, clock, drivers, error, export, guard, ids, orchestrator, policy, preflight, projects,
    runs, sandbox, storage, telemetry, transport,
};
pub mod runner {
    #[cfg(feature = "mod-drivers")]
    pub use arr_drivers::runner::{parsers, supervisor};
    pub use arr_kernel::runner::*;
}
pub mod companion_host;
pub mod hard_check;
pub mod ipc;
pub mod local_share;
pub mod logging;
pub mod paths;
pub mod trace_recorder;
mod webview_tuning;

#[cfg(feature = "e2e-hooks")]
mod e2e;

pub fn enabled_modules() -> Vec<String> {
    let modules: &[&str] = &[
        #[cfg(feature = "mod-drivers")]
        "drivers",
        #[cfg(feature = "mod-isolation")]
        "isolation",
        #[cfg(feature = "mod-gates")]
        "gates",
        #[cfg(feature = "mod-context")]
        "context",
        #[cfg(feature = "mod-smdp")]
        "smdp",
        #[cfg(feature = "mod-companion")]
        "companion",
        "merge-queue",
        "evidence",
        "race",
        #[cfg(feature = "mod-memory")]
        "memory",
        #[cfg(feature = "mod-sandbox")]
        "host-hard-check",
    ];
    modules.iter().map(|id| (*id).to_owned()).collect()
}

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

#[cfg(feature = "mod-sandbox")]
pub fn decode_verifier_profile(
    source: &str,
) -> Result<(String, arr_kernel::verification::VerifierNeeds), AppError> {
    let invalid = || {
        AppError::new(
            ErrorCode::ConfigInvalid,
            "Invalid verify.toml sandbox policy",
        )
    };
    if source.len() > arr_kernel_api::verify::MAX_VERIFY_CONFIG_BYTES || source.contains('\0') {
        return Err(invalid());
    }
    let mut document: toml::Table = toml::from_str(source).map_err(|_| invalid())?;
    let Some(table) = document.remove("sandbox") else {
        return Ok((source.into(), Default::default()));
    };
    let needs: arr_kernel::verification::VerifierNeeds = table.try_into().map_err(|_| invalid())?;
    arr_sandbox::proxy::ConnectPolicy::allowlist(&needs.package_sources).map_err(|_| invalid())?;
    Ok((toml::to_string(&document).map_err(|_| invalid())?, needs))
}

#[cfg(feature = "mod-sandbox")]
pub fn host_sandbox() -> Option<std::sync::Arc<dyn arr_sandbox::SandboxProvider>> {
    use arr_sandbox::{effective_caps, FsStrength, HostSandbox};
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    let host = HostSandbox::new(std::env::current_exe().ok()?.with_file_name(
        if cfg!(target_os = "macos") {
            "kordox-seatbelt"
        } else {
            "kordox-sandbox-exec"
        },
    ));
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    let host = HostSandbox;
    (effective_caps(Some(&host)).fs >= FsStrength::Standard).then(|| std::sync::Arc::new(host) as _)
}

pub struct AppState {
    pub paths: AppPaths,
    pub storage: storage::Storage,
    pub aliases: std::sync::Arc<aliases::ModelAliasRegistry>,
    pub projects: projects::ProjectService,
    pub runs: runs::RunService,
    pub runners: RunnerSet,
    pub orchestrator: std::sync::Arc<orchestrator::OrchestratorEngine>,
    queue_events: orchestrator::events::KernelEventSink,
    pub plugins: transport::SidecarManager,
    pub ssh: std::sync::Arc<transport::SshTransport>,
    pub lan: std::sync::Arc<transport::LanNodeTransport>,
    pub local_share: crate::local_share::LocalNodeShareService,
    pub project_write_locks: projects::write_lock::ProjectWriteLock,
    pub worktrees: sandbox::worktree::WorktreeManager,
    #[cfg(feature = "mod-companion")]
    pub companion: std::sync::Arc<companion_host::Host>,
    pub shadow_gc: companion_host::ShadowGc,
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
            let builder = arr_kernel::kernel::KernelBuilder::new(storage.clone());
            #[cfg(feature = "mod-drivers")]
            let builder = builder.with_module(std::sync::Arc::new(arr_drivers::DriversModule));
            #[cfg(feature = "mod-isolation")]
            let builder = builder.with_module(std::sync::Arc::new(arr_mod_isolation::IsolationModule));
            #[cfg(feature = "mod-gates")]
            // Registers both the harvest hook and the optional verifier provider.
            let builder = builder.with_module(std::sync::Arc::new(arr_mod_gates::GatesModule(
                sandbox::harvest_gate::with_scan_input,
            )));
            #[cfg(feature = "mod-context")]
            let builder = builder.with_module(std::sync::Arc::new(
                arr_mod_context::ContextModule::new(&paths.data_dir),
            ));
            #[cfg(feature = "mod-smdp")]
            let builder = builder.with_module(std::sync::Arc::new(arr_mod_smdp::SmdpModule));
            #[cfg(feature = "mod-contracts")]
            let builder = builder.with_module(std::sync::Arc::new(arr_mod_contracts::ContractsModule));
            #[cfg(feature = "mod-memory")]
            let builder = builder.with_module(std::sync::Arc::new(arr_mod_memory::MemoryModule));
            #[cfg(feature = "mod-sandbox")]
            let hard_check = std::sync::Arc::new(hard_check::HostHardCheckModule::new(
                &paths.data_dir, storage.clone(),
            ));
            #[cfg(feature = "mod-sandbox")]
            let builder = builder.with_module(hard_check.clone());
            let mut kernel = builder.build()?;
            tauri::async_runtime::block_on(kernel.start())?;
            let exec = runner::ExecServices::from_capabilities(kernel.capabilities());
            #[cfg(feature = "mod-sandbox")]
            let host = host_sandbox();
            let context = kernel.context();
            if paths::aliases_override().is_none() {
            let overrides = paths.config_dir.join("v3/overrides.json");
            match tauri::async_runtime::block_on(arr_kernel::config_v3::migrate_legacy_aliases_to_v3(
                &storage,
                &paths.aliases_path,
                &overrides,
            )) {
                Ok(Some(path)) => paths.aliases_path = path,
                Ok(None) => match arr_kernel::config_v3::initialize_v3_overrides(&overrides) {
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
            let runs = runs::RunService::init(&paths, move |event| ipc::events::publish_run(&events, event))
                .with_kernel(&kernel)
                .with_contracts(&kernel, &storage)
                .with_kernel_events(orchestrator::events::KernelEventSink::new(
                    tauri::async_runtime::handle().inner().clone(),
                    {
                        let host = app.handle().clone();
                        move |request| {
                            let host = host.clone();
                            async move {
                                if let Some(kernel) = host.try_state::<tokio::sync::Mutex<arr_kernel::kernel::Kernel>>() {
                                    return request.dispatch(kernel.lock().await.events()).await;
                                }
                                Ok(None)
                            }
                        }
                    },
                ));
            #[cfg(feature = "mod-sandbox")]
            let runs = runs.with_hard_check(&kernel);
            #[cfg(feature = "mod-sandbox")]
            let runs = if let Some(provider) = host {
                let data = paths.data_dir.clone();
                let runs = runs.with_sandbox_provider(provider.clone()).with_verifier_decoder(decode_verifier_profile);
                if let Ok(process) = exec.process() {
                    hard_check.attach(provider.clone(), process.clone());
                    let launcher = arr_sandbox::SandboxedLauncher::new(process.clone())
                        .with_host(provider, move |cwd, attempt| {
                            let home = arr_sandbox::environment::verifier_home(&data, attempt)
                                .map_err(|_| AppError::new(ErrorCode::SandboxViolation, "Cannot create verifier HOME"))?;
                            let needs=arr_kernel::verification::verifier_needs();
                            let mut policy = arr_kernel::verification::verifier_policy(cwd,home.path(),needs.package_sources,needs.local_sockets);
                            let real = std::env::home_dir().ok_or_else(||AppError::new(ErrorCode::SandboxViolation,"Missing real home"))?;
                            policy.deny_roots=arr_sandbox::environment::deny_roots(&real);
                            policy.read_roots=arr_sandbox::environment::read_roots(&real)
                                .map_err(|_|AppError::new(ErrorCode::SandboxViolation,"Invalid toolchain roots"))?;
                            Ok((policy, home))
                        });
                    runs.with_verifier_launcher(std::sync::Arc::new(launcher))
                } else { runs }
            } else { runs };
            #[cfg(any(feature = "mod-smdp", feature = "mod-memory"))]
            kernel.execution_hooks().bind_reviews(&runs);
            kernel.bind_memory();
            if let Err(error) = tauri::async_runtime::block_on(runs.reconcile_card_worktrees(&storage)) {
                tracing::warn!(code = ?error.code, "Could not reconcile card worktrees at startup");
            }
            let local_aliases = aliases.clone();
            let local_storage = storage.clone();
            let local =
                runner::local_cli::LocalTransport::new(exec.clone()).with_health(Box::new(move || {
                    let aliases = local_aliases.clone();
                    let storage = local_storage.clone();
                    Box::pin(
                        async move { runner::local_cli::node_health(&aliases, &storage).await },
                    )
                }));
            let (mut runners, ssh, lan) = RunnerSet::with_local(std::sync::Arc::new(local))
                .with_exec(exec.clone())
                .with_devices(storage.clone(), &paths.data_dir)?;
            let runs = runs.with_remote_sandbox(lan.clone());
            #[cfg(feature = "mod-sandbox")]
            let runs = runs.with_verifier_decoder(decode_verifier_profile);
            let local_share =
                crate::local_share::LocalNodeShareService::new(paths.data_dir.join("asnode"));
            let plugins = transport::SidecarManager::discover(&paths, &mut runners);
            let runs = runs.with_contract_recovery(storage.clone(), aliases.clone(), runners.clone());
            let projects = projects::ProjectService::init(&paths);
            let worktrees = sandbox::worktree::WorktreeManager::new(&paths.data_dir)
                .with_exec(exec)
                .with_baselines(runs.shared_baselines());
            let project_write_locks = projects::write_lock::ProjectWriteLock::default();
            let recorder = trace_recorder::TraceRecorder::new(storage.clone(), paths.data_dir.clone());
            app.manage(recorder.clone());
            let events = app.handle().clone();
            let queue_events = orchestrator::events::KernelEventSink::new(
                tauri::async_runtime::handle().inner().clone(),
                {
                    let host = app.handle().clone();
                    move |request| {
                        let host = host.clone();
                        async move {
                            // Setup moves this very kernel into managed state after Companion starts.
                            if let Some(kernel) = host.try_state::<tokio::sync::Mutex<arr_kernel::kernel::Kernel>>() {
                                return request.dispatch(kernel.lock().await.events()).await;
                            }
                            Ok(None)
                        }
                    }
                },
            );
            let orchestrator = orchestrator::OrchestratorEngine::new(
                storage.clone(),
                runs.clone(),
                runners.clone(),
            )
            .with_context(context)
            .with_write_locks(project_write_locks.clone())
            .with_aliases(aliases.clone())
            .with_kernel_events(queue_events.clone())
            .with_emitter(move |event| {
                recorder.on_update(&event.data);
                if events.emit(ipc::events::ORCH_RUN, event).is_err() {
                    tracing::warn!("Could not publish orchestration update");
                }
            });
            #[cfg(feature = "mod-companion")]
            let orchestrator = {
                let awake=std::sync::Arc::new(arr_mod_companion::SystemKeepAwake::default());
                orchestrator.with_keep_awake(awake.clone()).with_keep_awake_status(move || awake.is_active())
            };
            let orchestrator = std::sync::Arc::new(orchestrator);
            if let Err(error) = tauri::async_runtime::block_on(async {
                orchestrator.recover_active_dags(aliases.config()?).await
            }) {
                tracing::warn!(code = ?error.code, "Could not recover active orchestration DAGs at startup");
            }
            #[cfg(feature = "mod-companion")]
            let companion = {
                use tauri_plugin_dialog::DialogExt;

                let aliases = aliases.clone();
                let engine = orchestrator.clone();
                let runs = runs.clone();
                let runners = runners.clone();
                let locks = project_write_locks.clone();
                let worktrees = worktrees.clone();
                let events = app.handle().clone();
                let confirmations = events.clone();
                tauri::async_runtime::block_on(async {
                    companion_host::Host::start(
                        storage.clone(),
                        &paths,
                        kernel.events(),
                        move || Ok(arr_kernel::companion::router::MethodServices {
                            config: aliases.config()?,
                            engine: engine.clone(),
                            runs: runs.clone(),
                            runners: runners.clone(),
                            locks: locks.clone(),
                            worktrees: worktrees.clone(),
                        }),
                        move |code| {
                            confirmations.dialog()
                                .message(format!("Companion confirmation code: {code}"))
                                .title("Kordox")
                                .show(|_| {});
                        },
                        move |status| ipc::events::publish_companion_status(&events, status),
                    )
                })
            };
            let shadow_gc = companion_host::ShadowGc::start(
                storage.clone(),
                sandbox::FilesystemSandboxStore::new(&paths).with_exec(runners.exec().clone()),
            );
            app.manage(tokio::sync::Mutex::new(kernel));
            tauri::async_runtime::block_on(async {
                if let Err(error) = orchestrator.start_race_reports().await {
                    tracing::warn!(code = ?error.code, "Race report recovery incomplete");
                }
                orchestrator.start_race_scheduler();
                orchestrator.start_memory_maintenance();
            });
            app.manage(AppState {
                paths,
                storage,
                aliases,
                projects,
                runs,
                runners,
                orchestrator,
                queue_events,
                plugins,
                ssh,
                lan,
                local_share,
                project_write_locks,
                worktrees,
                #[cfg(feature = "mod-companion")]
                companion,
                shadow_gc,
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
                        state.orchestrator.node_status_updated();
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
            commands::exe_caps::exe_caps_list,
            commands::exe_caps::exe_caps_probe,
            commands::slot_seats::slot_seats_get,
            commands::slot_seats::slot_seats_set,
            commands::seat_network::seat_network_get,
            commands::seat_network::seat_network_set,
            commands::policy_cli::preflight_check,
            commands::workflow::workflow_list,
            commands::workflow::workflow_get,
            commands::workflow::workflow_save,
            commands::workflow::workflow_clone,
            commands::workflow::workflow_delete,
            commands::harness::verify_profile_get,
            commands::harness::verify_profile_trust,
            commands::harness::card_verifications_list,
            commands::harness::card_verify_override,
            commands::harness::harvest_findings_list,
            commands::harness::harvest_findings_accept,
            commands::harness::card_worktrees_list,
            commands::remote_jobs::plugin_list,
            commands::remote_jobs::remote_job_inspect,
            commands::remote_jobs::remote_job_diff,
            commands::remote_jobs::remote_job_review,
            commands::remote_jobs::remote_job_merge,
            commands::remote_jobs::remote_job_discard,
            commands::remote_jobs::remote_job_cancel,
            commands::remote_jobs::remote_route_preview,
            commands::remote_jobs::remote_iso_gc,
            commands::legacy_refs::legacy_refs_preview,
            commands::legacy_refs::legacy_refs_cleanup,
            commands::devices::device_list,
            commands::devices::device_add_ssh,
            commands::devices::device_pair_lan,
            commands::devices::device_remove,
            commands::devices::local_share_status,
            commands::devices::local_share_toggle,
            commands::nodes::node_status,
            commands::orchestration::orch_triage_preview,
            commands::orchestration::orch_start,
            commands::orchestration::orch_get,
            commands::orchestration::orch_decide,
            commands::orchestration::orch_cancel,
            commands::spans::span_tool_events,
            commands::board::board_snapshot,
            commands::sandbox::sandbox_artifact_read,
            commands::orchestration::orch_interrupt,
            commands::audit::audit_logs_query,
            commands::export::orch_export_bundle,
            commands::projects::project_write_lock_status,
            commands::projects::project_worktree_list,
            commands::projects::project_worktree_discard,
            commands::sandbox::sandbox_merge_outputs,
            commands::sandbox::sandbox_merge_preview,
            commands::sandbox::sandbox_merge_recover,
            commands::audit::approval_audit_list,
            commands::audit::approval_audit_verify,
            commands::companion::companion_status,
            commands::companion::companion_gateway_set,
            commands::companion::companion_settings_set,
            commands::companion::companion_pair_begin,
            commands::companion::companion_pair_confirm,
            commands::companion::companion_device_update,
            commands::companion::companion_revoke,
            commands::companion::companion_sessions_list,
            commands::sandbox::merge_rollback,
            commands::board::inbox_list,
            commands::cli::cli_state_import,
            commands::settings::trace_record_enabled_get,
            commands::settings::trace_record_enabled_set,
            commands::settings::trace_inspect,
            commands::orchestration::orch_wait_and_resume,
            commands::orchestration::run_events_page,
            commands::eval::eval_report_read,
            commands::settings::feature_setting_set,
            commands::merge_queue::merge_queue_get,
            commands::merge_queue::merge_queue_apply,
            commands::evidence::evidence_report_get,
            commands::race::race_start,
            commands::race::race_schedule_list,
            commands::race::race_schedule_upsert,
            commands::race::race_schedule_consent,
            commands::race::race_schedule_set_state,
            commands::race::race_schedule_fires,
            commands::routing::routing_suggestion_accept,
            commands::race_report::race_report_get,
            commands::race_report::race_weekly_get,
            commands::memory::memory_candidates_list,
            commands::memory::memory_candidate_resolve,
            commands::hard_check::ast_grep_probe,
            commands::memory_rules::memory_items_list,
            commands::memory_rules::memory_item_sync,
            commands::memory_rules::memory_retire_suggestions,
            commands::memory_rules::memory_item_retire,
        ])
        .build(tauri::generate_context!())?
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                tauri::async_runtime::block_on(async {
                    let state = app.state::<AppState>();
                    crate::companion_host::shutdown(&state).await;
                    state.orchestrator.stop().await;
                    if let Err(error) = state.local_share.stop().await {
                        tracing::warn!(code = ?error.code, "Could not stop the compute node listener");
                    }
                    let kernel = app.state::<tokio::sync::Mutex<arr_kernel::kernel::Kernel>>();
                    let stopped = kernel.lock().await.stop().await;
                    if let Err(error) = stopped {
                        tracing::warn!(code = ?error.code, "Could not stop kernel modules");
                    }
                });
            }
        });
    Ok(())
}
