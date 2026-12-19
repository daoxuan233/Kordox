#![forbid(unsafe_code)]
#![deny(clippy::unwrap_used, clippy::expect_used)]

use std::time::Duration;

use arr_kernel::{paths::AppPaths, sandbox::FilesystemSandboxStore, storage::Storage};
use arrangement_studio::companion_host::{ShadowGc, SHADOW_GC_INITIAL_DELAY, SHADOW_GC_PERIOD};

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

struct Lab {
    _temp: tempfile::TempDir,
    paths: AppPaths,
    db: Storage,
}

impl Lab {
    fn new() -> TestResult<Self> {
        let temp = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR"))?;
        let data = dunce::canonicalize(temp.path())?;
        let paths = AppPaths {
            data_dir: data.clone(),
            db_path: data.join("test.sqlite3"),
            config_dir: data.join("config"),
            log_dir: data.join("logs"),
            aliases_path: data.join("config/model-aliases.json"),
            temp_dir: data.join("tmp"),
            sandbox_work_dir: data.join("sandbox"),
        };
        let db = Storage::init(&paths)?;
        Ok(Self {
            _temp: temp,
            paths,
            db,
        })
    }

    fn seed_device_and_session(&self) -> TestResult<rusqlite::Connection> {
        let sql = rusqlite::Connection::open(&self.paths.db_path)?;
        sql.execute_batch(
            "PRAGMA foreign_keys=ON;
             INSERT INTO companion_devices(id,display_name,pubkey,fingerprint,created_at)
             VALUES('demo-phone-1','demo-phone-1',lower(hex(zeroblob(32))),'fixture',0);
             INSERT INTO companion_sessions(id,device_id,path,created_at,last_request_at)
             VALUES(lower(hex(zeroblob(16))),'demo-phone-1','tailnet',0,0);",
        )?;
        Ok(sql)
    }
}

#[tokio::test]
async fn shadow_gc_is_scheduled_and_abortable_with_or_without_companion() -> TestResult {
    let lab = Lab::new()?;
    let gc = ShadowGc::start(lab.db.clone(), FilesystemSandboxStore::new(&lab.paths));
    assert_eq!(
        gc.schedule(),
        Some((SHADOW_GC_INITIAL_DELAY, SHADOW_GC_PERIOD))
    );
    assert!(!gc.finished());
    gc.stop();
    gc.stop();
    assert_eq!(gc.schedule(), None);
    tokio::time::timeout(Duration::from_secs(1), async {
        while !gc.finished() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await?;
    Ok(())
}

#[test]
fn exit_hook_is_unique_adjacent_and_preserves_original_teardown() -> TestResult {
    let src = include_str!("../src/lib.rs");
    let exit = "crate::companion_host::shutdown(&state).await;";
    assert_eq!(src.matches(exit).count(), 1);
    let (_, following) = src.split_once(exit).ok_or("exit hook is missing")?;
    let expected = r#"state.orchestrator.stop().await;
                    if let Err(error) = state.local_share.stop().await {
                        tracing::warn!(code = ?error.code, "Could not stop the compute node listener");
                    }
                    let kernel = app.state::<tokio::sync::Mutex<arr_kernel::kernel::Kernel>>();
                    let stopped = kernel.lock().await.stop().await;
                    if let Err(error) = stopped {
                        tracing::warn!(code = ?error.code, "Could not stop kernel modules");
                    }"#;
    assert!(following.trim_start().starts_with(expected));
    Ok(())
}

#[cfg(not(feature = "mod-companion"))]
mod disabled {
    use super::*;
    use arrangement_studio::{
        companion_host::Desktop,
        error::{AppError, ErrorCode},
        ipc::dto::*,
    };
    use serde_json::json;

    #[tokio::test]
    async fn seven_unavailable_commands_do_not_write_even_with_valid_requests() -> TestResult {
        fn unavailable<T>(result: Result<T, AppError>) {
            let Err(error) = result else {
                panic!("uncompiled command succeeded")
            };
            assert_eq!(error.code, ErrorCode::NotImplemented);
            assert_eq!(
                error.detail,
                Some(json!({"feature":"mod-companion","reason":"not_compiled"}))
            );
        }
        let lab = Lab::new()?;
        let sql = lab.seed_device_and_session()?;
        let before: i64 = sql.query_row("PRAGMA data_version", [], |r| r.get(0))?;
        let desktop = Desktop(&lab.db, &lab.paths.data_dir);
        unavailable(desktop.status().await);
        unavailable(desktop.gateway_set(true).await);
        unavailable(desktop.settings_set(serde_json::from_value(json!({
            "tailnetWssEnabled":true, "keepAwakePinned":true, "relayEnabled":true,
            "relayKind":"self_hosted", "relayUrl":"wss://relay.example.com", "relayConsent":true
        }))?).await);
        unavailable(desktop.pair_begin().await);
        unavailable(
            desktop
                .pair_confirm(CompanionPairConfirmReq {
                    pairing_id: "demo-pairing".into(),
                    sas_matches: true,
                })
                .await,
        );
        unavailable(desktop.device_update(serde_json::from_value(json!({
            "deviceId":"demo-phone-1", "scopes":[], "tierMax":"t1", "grants":[],
            "allowTaskDispatch":false, "maxTaskBudgetTokens":200000, "requireWebauthnT2":false
        }))?).await);
        unavailable(desktop.sessions_list().await);
        let after: i64 = sql.query_row("PRAGMA data_version", [], |r| r.get(0))?;
        assert_eq!(before, after);
        assert!(!lab.paths.data_dir.join("companion").exists());
        Ok(())
    }

    #[tokio::test]
    async fn disabled_build_still_revokes_device_and_closes_its_durable_session() -> TestResult {
        let lab = Lab::new()?;
        let sql = lab.seed_device_and_session()?;
        let desktop = Desktop(&lab.db, &lab.paths.data_dir);
        desktop
            .revoke(CompanionRevokeReq {
                device_id: Some("demo-phone-1".into()),
                all: None,
            })
            .await?;
        let revoked: bool = sql.query_row(
            "SELECT revoked_at IS NOT NULL FROM companion_devices",
            [],
            |r| r.get(0),
        )?;
        let reason: String =
            sql.query_row("SELECT close_reason FROM companion_sessions", [], |r| {
                r.get(0)
            })?;
        assert!(revoked);
        assert_eq!(reason, "revoked");
        Ok(())
    }
}

#[cfg(feature = "mod-companion")]
mod enabled {
    use super::*;
    use std::{
        future,
        sync::{Arc, Mutex},
        time::Instant,
    };

    use arr_kernel::{
        aliases::ModelAliasRegistry,
        companion::{admin, router::MethodServices},
        kernel::InMemoryEventBus,
        orchestrator::OrchestratorEngine,
        projects::write_lock::ProjectWriteLock,
        runner::local_only,
        runs::RunService,
        sandbox::worktree::WorktreeManager,
    };
    use arr_kernel_api::TestOnly;
    use arrangement_studio::{
        companion_host::{
            awake_reason, exercise_cleanup, Desktop, Host, COMPANION_SHUTDOWN_BUDGET,
        },
        error::{AppError, ErrorCode},
        ipc::dto::{CompanionAwakeReason, CompanionRevokeReq},
    };

    fn host(lab: &Lab) -> Arc<Host> {
        let aliases = ModelAliasRegistry::init(&lab.paths, |_| {});
        let runs = RunService::init(&lab.paths, |_| {});
        let runners = local_only();
        let engine = Arc::new(OrchestratorEngine::new(
            lab.db.clone(),
            runs.clone(),
            runners.clone(),
        ));
        let worktrees = WorktreeManager::new(&lab.paths.data_dir);
        Host::start(
            lab.db.clone(),
            &lab.paths,
            &InMemoryEventBus::default(),
            move || {
                Ok(MethodServices {
                    config: aliases.config()?,
                    engine: engine.clone(),
                    runs: runs.clone(),
                    runners: runners.clone(),
                    locks: ProjectWriteLock::default(),
                    worktrees: worktrees.clone(),
                })
            },
            |_| {},
            |_| {},
        )
    }

    #[test]
    fn sleep_inhibition_truth_table() {
        use CompanionAwakeReason::*;
        for gateway in [false, true] {
            for sessions in [0, 1] {
                for running in [false, true] {
                    for pinned in [false, true] {
                        let reason = awake_reason(gateway, sessions, running, pinned);
                        assert_eq!(
                            reason.is_some(),
                            gateway && (sessions > 0 || running || pinned)
                        );
                    }
                }
            }
        }
        assert!(awake_reason(true, 1, true, true) == Some(ActiveSession));
        assert!(awake_reason(true, 0, true, false) == Some(RunningTask));
        assert!(awake_reason(true, 0, false, true) == Some(Pinned));
    }

    #[tokio::test]
    async fn default_off_idempotent_gateway_set_no_relay_segment_and_durable_app_exit() -> TestResult
    {
        let lab = Lab::new()?;
        let host = host(&lab);
        let desktop = Desktop(&host);
        assert!(!desktop.status().await?.gateway_enabled);
        assert_eq!(host.probe(), (true, 0, 0));
        assert!(!lab.paths.data_dir.join("companion").exists());
        desktop.gateway_set(true).await?;
        desktop.gateway_set(true).await?;
        assert_eq!(host.probe(), (false, 0, 0));
        assert!(!host.relay_segment_configured().await);
        assert!(!desktop.status().await?.relay_connected);
        let sql = lab.seed_device_and_session()?;
        assert_eq!(desktop.sessions_list().await?.len(), 1);
        host.shutdown().await;
        host.shutdown().await;
        assert_eq!(host.probe(), (true, 0, 0));
        let reason: String =
            sql.query_row("SELECT close_reason FROM companion_sessions", [], |r| {
                r.get(0)
            })?;
        assert_eq!(reason, "app_exit");
        Ok(())
    }

    #[tokio::test]
    async fn revocation_and_gate_closed_after_inflight_cleanup_are_not_bypassed() -> TestResult {
        let lab = Lab::new()?;
        let sql = lab.seed_device_and_session()?;
        let host = host(&lab);
        let desktop = Desktop(&host);
        desktop.gateway_set(true).await?;
        desktop
            .revoke(CompanionRevokeReq {
                all: Some(true),
                device_id: None,
            })
            .await?;
        assert!(admin::sessions_list(&lab.db).await?.is_empty());
        host.shutdown().await;
        assert!(desktop.gateway_set(true).await.is_err());
        assert!(desktop.pair_begin().await.is_err());
        assert_eq!(host.probe(), (true, 0, 0));
        let reason: String =
            sql.query_row("SELECT close_reason FROM companion_sessions", [], |r| {
                r.get(0)
            })?;
        assert_eq!(reason, "revoked");
        Ok(())
    }

    #[tokio::test]
    async fn closing_qr_releases_the_database_and_memory_slot_immediately() -> TestResult {
        let lab = Lab::new()?;
        let host = host(&lab);
        let desktop = Desktop(&host);
        desktop.gateway_set(true).await?;
        host.fixture_listener(TestOnly::new()).await?;
        let first = desktop.pair_begin().await?;
        let qr: serde_json::Value = serde_json::from_str(&first.qr_payload)?;
        assert_eq!(qr["id"], first.pairing_id);
        assert_eq!(qr["exp"], first.expires_at);
        assert_eq!(qr["v"], 1);
        assert!(first.expires_at - arr_kernel::clock::now_utc_ms() <= 120_000);
        assert!(desktop.pair_begin().await.is_err());
        desktop
            .pair_confirm(arr_kernel::ipc::dto::CompanionPairConfirmReq {
                pairing_id: first.pairing_id,
                sas_matches: false,
            })
            .await?;
        host.fixture_listener(TestOnly::new()).await?;
        let next = desktop.pair_begin().await?;
        assert!(next.expires_at > arr_kernel::clock::now_utc_ms());
        assert_ne!(next.pairing_id, qr["id"]);
        host.shutdown().await;
        Ok(())
    }

    #[tokio::test]
    async fn app_exit_still_abandons_pairing_when_the_ledger_close_fails() -> TestResult {
        let lab = Lab::new()?;
        let sql = lab.seed_device_and_session()?;
        sql.execute_batch(
            "CREATE TRIGGER fixture_close_fault BEFORE UPDATE OF close_reason ON companion_sessions
             WHEN NEW.close_reason='app_exit'
             BEGIN SELECT raise(ABORT, 'fixture close fault'); END;",
        )?;
        let host = host(&lab);
        let desktop = Desktop(&host);
        desktop.gateway_set(true).await?;
        host.fixture_listener(TestOnly::new()).await?;
        let offer = desktop.pair_begin().await?;
        host.shutdown().await;
        let pairing: String = sql.query_row(
            "SELECT state FROM companion_pairings WHERE id=?1",
            [&offer.pairing_id],
            |r| r.get(0),
        )?;
        assert_eq!(pairing, "rejected");
        assert_eq!(host.probe(), (true, 0, 0));
        Ok(())
    }

    #[tokio::test]
    async fn failed_session_cleanup_still_releases_wake_unregisters_and_waits_for_transport() {
        let order = Arc::new(Mutex::new(Vec::new()));
        let record = |step| {
            let order = order.clone();
            move || {
                order
                    .lock()
                    .unwrap_or_else(|err| err.into_inner())
                    .push(step)
            }
        };
        let drain = record("app_exit");
        let unregister = record("unregister");
        let held = exercise_cleanup(
            TestOnly::new(),
            async move {
                drain();
                Err(AppError::new(ErrorCode::DbError, "fixture close error"))
            },
            record("release"),
            async move { unregister() },
            async { record("transport")() },
        )
        .await;
        assert_eq!(held, 0);
        assert_eq!(
            *order.lock().unwrap_or_else(|err| err.into_inner()),
            ["app_exit", "release", "unregister", "transport"]
        );
    }

    #[tokio::test]
    async fn stalled_drain_and_stalled_unregister_share_one_exit_budget() {
        for drain_stalls in [false, true] {
            let start = Instant::now();
            let held = exercise_cleanup(
                TestOnly::new(),
                async move {
                    if drain_stalls {
                        future::pending().await
                    } else {
                        Ok(())
                    }
                },
                || {},
                future::pending(),
                async {},
            )
            .await;
            assert!(start.elapsed() <= COMPANION_SHUTDOWN_BUDGET + Duration::from_millis(400));
            assert_eq!(held, 0);
        }
    }

    #[tokio::test]
    async fn panic_in_drain_or_unregister_does_not_escape_or_keep_the_os_guard() {
        for panic_in_drain in [false, true] {
            let held = exercise_cleanup(
                TestOnly::new(),
                async move {
                    assert!(!panic_in_drain, "inject drain panic");
                    Ok(())
                },
                || {},
                async move { assert!(panic_in_drain, "inject unregister panic") },
                async {},
            )
            .await;
            assert_eq!(held, 0);
        }
    }
}
