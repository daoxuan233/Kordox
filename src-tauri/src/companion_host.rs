//! Desktop assembly and lifetime of the Companion gateway and shadow GC.
use std::{
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};

use arr_kernel::{
    sandbox::{shadow, FilesystemSandboxStore},
    storage::Storage,
};
use tauri::async_runtime::{self, JoinHandle};

use crate::AppState;

pub const SHADOW_GC_INITIAL_DELAY: Duration = Duration::from_secs(30);
pub const SHADOW_GC_PERIOD: Duration = Duration::from_secs(60 * 60);
pub const COMPANION_SHUTDOWN_BUDGET: Duration = Duration::from_secs(2);

#[doc(hidden)]
pub struct ShadowGc {
    task: JoinHandle<()>,
    registered: AtomicBool,
}

impl ShadowGc {
    pub fn start(db: Storage, store: FilesystemSandboxStore) -> Self {
        let task = async_runtime::spawn(async move {
            let first = tokio::time::Instant::now() + SHADOW_GC_INITIAL_DELAY;
            let mut ticks = tokio::time::interval_at(first, SHADOW_GC_PERIOD);
            ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                ticks.tick().await;
                if let Err(error) = shadow::gc(&db, &store, arr_kernel::clock::now_utc_ms()).await {
                    tracing::warn!(code = ?error.code, "Shadow snapshot collection failed");
                }
            }
        });
        Self {
            task,
            registered: AtomicBool::new(true),
        }
    }

    pub fn stop(&self) {
        self.registered.store(false, Ordering::Release);
        self.task.abort();
    }

    #[doc(hidden)]
    pub fn schedule(&self) -> Option<(Duration, Duration)> {
        self.registered
            .load(Ordering::Acquire)
            .then_some((SHADOW_GC_INITIAL_DELAY, SHADOW_GC_PERIOD))
    }

    #[doc(hidden)]
    pub fn finished(&self) -> bool {
        self.task.inner().is_finished()
    }
}

impl Drop for ShadowGc {
    fn drop(&mut self) {
        self.stop();
    }
}

pub async fn shutdown(state: &AppState) {
    state.shadow_gc.stop();
    #[cfg(feature = "mod-companion")]
    state.companion.shutdown().await;
}

#[cfg(feature = "mod-companion")]
#[doc(hidden)]
pub struct Desktop<'a>(pub &'a Host);

#[cfg(not(feature = "mod-companion"))]
#[doc(hidden)]
pub struct Desktop<'a>(pub &'a Storage, pub &'a std::path::Path);

pub(crate) fn desktop(state: &AppState) -> Desktop<'_> {
    #[cfg(feature = "mod-companion")]
    return Desktop(&state.companion);
    #[cfg(not(feature = "mod-companion"))]
    Desktop(&state.storage, &state.paths.data_dir)
}

use crate::{error::AppError, ipc::dto::*};

#[cfg(not(feature = "mod-companion"))]
fn not_compiled() -> AppError {
    let mut error = AppError::not_implemented("Companion gateway");
    error.detail = Some(serde_json::json!({"feature":"mod-companion","reason":"not_compiled"}));
    error
}

macro_rules! desktop_commands {
    ($(fn $name:ident($($arg:ident: $ty:ty),*) -> $res:ty;)*) => {
        impl Desktop<'_> {
            $(
                pub async fn $name(&self, $($arg: $ty),*) -> Result<$res, AppError> {
                    #[cfg(feature = "mod-companion")]
                    return self.0.$name($($arg),*).await;
                    #[cfg(not(feature = "mod-companion"))]
                    {
                        $(let _ = $arg;)*
                        Err(not_compiled())
                    }
                }
            )*
        }
    };
}

desktop_commands! {
    fn status() -> CompanionStatus;
    fn gateway_set(enabled: bool) -> ();
    fn settings_set(req: CompanionSettingsSetReq) -> ();
    fn pair_begin() -> CompanionPairBeginRes;
    fn pair_confirm(req: CompanionPairConfirmReq) -> ();
    fn device_update(req: CompanionDeviceUpdateReq) -> ();
    fn sessions_list() -> Vec<CompanionSessionInfo>;
}

impl Desktop<'_> {
    pub async fn revoke(&self, req: CompanionRevokeReq) -> Result<(), AppError> {
        let device = match (req.device_id.as_deref(), req.all.unwrap_or(false)) {
            (Some(id), false) if !id.is_empty() => Some(id),
            (None, true) => None,
            _ => {
                return Err(AppError::new(
                    crate::error::ErrorCode::InvalidArgument,
                    "Specify one device or revoke all",
                ))
            }
        };
        #[cfg(feature = "mod-companion")]
        return self.0.revoke(device).await;
        #[cfg(not(feature = "mod-companion"))]
        revoke_offline(self.0, self.1, device).await
    }
}

#[cfg(feature = "mod-companion")]
pub use enabled::*;

#[cfg(feature = "mod-companion")]
mod enabled {
    use std::{
        fs,
        future::Future,
        panic::{catch_unwind, AssertUnwindSafe},
        path::{Path, PathBuf},
        sync::{Arc, Mutex as SyncMutex, OnceLock, Weak},
    };

    use arr_kernel::{
        clock::now_utc_ms,
        companion::{
            admin::{self, Settings, StatusSnapshot},
            devices, outbox, pairing,
            relay::Relay,
            router::{CcpRouter, MethodServices},
            session::RpConfig,
            system_clock, CompanionSink,
        },
        error::{AppError, ErrorCode},
        ipc::dto::{
            CompanionAwakeReason, CompanionDeviceUpdateReq, CompanionPairBeginRes,
            CompanionPairConfirmReq, CompanionPairingStatus, CompanionSessionInfo,
            CompanionSettingsSetReq, CompanionStatus,
        },
        kernel::InMemoryEventBus,
        paths::{is_link_or_reparse, AppPaths},
    };
    use arr_kernel_api::companion::{
        CompanionTransport, KeepAwake, KeepAwakeGuard, PipeId, PushSender, RelayMailbox,
        TransportConfig, TransportError, TransportErrorKind, TransportStatus,
    };
    use arr_mod_companion::{SystemKeepAwake, WebPushSender, WsTransport};
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine as _};
    use rustls::{
        pki_types::{CertificateDer, PrivateKeyDer},
        ServerConfig,
    };
    use serde::Deserialize;
    use serde_json::json;
    use tokio::{
        sync::Mutex,
        time::{timeout_at, Instant},
    };

    use super::*;

    const STATUS_PERIOD: Duration = Duration::from_millis(500);

    #[derive(Default, Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct RuntimeConfig {
        rp_id: Option<String>,
        #[serde(default)]
        allowed_origins: Vec<String>,
        tailnet_wss_url: Option<tauri::Url>,
        vapid_subject: Option<String>,
    }

    impl RuntimeConfig {
        fn load(config_dir: &Path) -> Result<Self, AppError> {
            match fs::read(config_dir.join("companion.json")) {
                Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| invalid_config()),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
                Err(_) => Err(invalid_config()),
            }
        }
    }

    fn invalid_config() -> AppError {
        AppError::new(
            ErrorCode::ConfigInvalid,
            "Invalid Companion runtime configuration",
        )
    }

    fn unavailable() -> AppError {
        AppError::new(
            ErrorCode::RemoteUnavailable,
            "Companion gateway is unavailable",
        )
    }

    fn transport_error(_: TransportError) -> AppError {
        unavailable()
    }

    fn material(data_dir: &Path, name: &str) -> Result<Vec<u8>, AppError> {
        let dir = companion_key_dir(data_dir);
        let path = dir.join(name);
        let directory = fs::symlink_metadata(&dir).map_err(|_| invalid_config())?;
        let file = fs::symlink_metadata(&path).map_err(|_| invalid_config())?;
        if is_link_or_reparse(&directory)
            || is_link_or_reparse(&file)
            || !directory.is_dir()
            || !file.is_file()
            || file.len() > 65_535
        {
            return Err(invalid_config());
        }
        fs::read(path).map_err(|_| invalid_config())
    }

    #[doc(hidden)]
    pub fn companion_key_dir(data: &Path) -> PathBuf {
        data.join("companion")
    }

    fn server_tls(data: &Path) -> Result<Arc<ServerConfig>, AppError> {
        let cert = CertificateDer::from(material(data, "tailnet.cert.der")?);
        let key = PrivateKeyDer::try_from(material(data, "tailnet.key.der")?)
            .map_err(|_| invalid_config())?;
        let config =
            ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
                .with_safe_default_protocol_versions()
                .map_err(|_| invalid_config())?
                .with_no_client_auth()
                .with_single_cert(vec![cert], key)
                .map_err(|_| invalid_config())?;
        Ok(Arc::new(config))
    }

    fn push_sender(data: &Path, subject: &str) -> Result<Arc<dyn PushSender>, AppError> {
        let mut bytes = material(data, "vapid.pk8")?;
        let sender = WebPushSender::new(&bytes, subject);
        bytes.fill(0);
        std::hint::black_box(&mut bytes);
        Ok(Arc::new(sender.map_err(|_| invalid_config())?))
    }

    // The adapter holds only a weak reference: WsTransport -> sink -> adapter.
    #[derive(Default)]
    struct SinkWire(OnceLock<Weak<WsTransport>>);

    impl SinkWire {
        fn transport(&self) -> Result<Arc<WsTransport>, TransportError> {
            self.0
                .get()
                .and_then(Weak::upgrade)
                .ok_or_else(|| TransportError {
                    kind: TransportErrorKind::PipeClosed,
                    detail: "Companion transport is stopped".into(),
                })
        }
    }

    #[async_trait::async_trait]
    impl CompanionTransport for SinkWire {
        async fn send(&self, pipe: PipeId, frame: Vec<u8>) -> Result<(), TransportError> {
            self.transport()?.send(pipe, frame).await
        }

        async fn close(&self, pipe: PipeId) {
            if let Ok(transport) = self.transport() {
                transport.close(pipe).await;
            }
        }

        async fn apply(&self, config: TransportConfig) -> Result<TransportStatus, TransportError> {
            self.transport()?.apply(config).await
        }
    }

    #[doc(hidden)]
    pub fn awake_reason(
        gateway: bool,
        sessions: usize,
        running: bool,
        pinned: bool,
    ) -> Option<CompanionAwakeReason> {
        use CompanionAwakeReason::*;
        if !gateway {
            None
        } else if sessions > 0 {
            Some(ActiveSession)
        } else if running {
            Some(RunningTask)
        } else {
            pinned.then_some(Pinned)
        }
    }

    #[derive(Default)]
    struct Wake {
        native: SystemKeepAwake,
        held: SyncMutex<Option<(Box<dyn KeepAwakeGuard>, CompanionAwakeReason)>>,
        sealed: AtomicBool,
    }

    impl Wake {
        fn set(&self, reason: Option<CompanionAwakeReason>) {
            let Some(reason) = reason else {
                if !self.sealed.load(Ordering::Acquire) {
                    self.release_all();
                }
                return;
            };
            {
                let mut held = self.held.lock().unwrap_or_else(|err| err.into_inner());
                if self.sealed.load(Ordering::Acquire) {
                    return;
                }
                if let Some((_, old)) = held.as_mut() {
                    *old = reason;
                    return;
                }
            }
            let guard = self.native.hold("Companion gateway is in use");
            let mut held = self.held.lock().unwrap_or_else(|err| err.into_inner());
            if !self.sealed.load(Ordering::Acquire) {
                *held = Some((guard, reason));
            }
        }

        fn reason(&self) -> Option<CompanionAwakeReason> {
            self.held
                .lock()
                .unwrap_or_else(|err| err.into_inner())
                .as_ref()
                .and_then(|(_, reason)| self.native.is_active().then_some(*reason))
        }

        fn release_all(&self) {
            let guard = self
                .held
                .lock()
                .unwrap_or_else(|err| err.into_inner())
                .take();
            if catch_unwind(AssertUnwindSafe(|| drop(guard))).is_err() {
                tracing::warn!("Companion sleep inhibitor cleanup panicked");
            }
        }

        fn count(&self) -> usize {
            usize::from(
                self.held
                    .lock()
                    .unwrap_or_else(|err| err.into_inner())
                    .is_some(),
            )
        }
    }

    struct ReleaseOnDrop(Arc<Wake>);

    impl Drop for ReleaseOnDrop {
        fn drop(&mut self) {
            self.0.release_all();
        }
    }

    async fn finish_shutdown(
        wake: Arc<Wake>,
        drain: impl Future<Output = Result<(), AppError>> + Send + 'static,
        unregister: impl Future<Output = ()> + Send + 'static,
        transport_wait: impl Future<Output = ()> + Send,
    ) {
        let deadline = Instant::now() + COMPANION_SHUTDOWN_BUDGET;
        let on_drop = ReleaseOnDrop(wake.clone());
        let mut cleanup = async_runtime::spawn(async move {
            let wake = on_drop;
            if let Err(error) = drain.await {
                tracing::warn!(code = ?error.code, "Companion session cleanup failed");
            }
            wake.0.release_all();
            unregister.await;
        });
        match timeout_at(deadline, &mut cleanup).await {
            Ok(Ok(())) => {}
            Ok(Err(error)) => tracing::warn!(
                panic = matches!(error, tauri::Error::JoinError(join) if join.is_panic()),
                "Companion cleanup task failed"
            ),
            Err(_) => {
                cleanup.abort();
                tracing::warn!("Companion cleanup exceeded the exit budget");
            }
        }
        wake.release_all();
        // Poll transport retirement even after the budget elapsed so its
        // cancellation is issued before abandoning any remaining joins.
        let mut transport_wait = std::pin::pin!(transport_wait);
        let contained = std::future::poll_fn(|cx| {
            catch_unwind(AssertUnwindSafe(|| transport_wait.as_mut().poll(cx))).unwrap_or_else(
                |_| {
                    tracing::warn!("Companion transport shutdown panicked");
                    std::task::Poll::Ready(())
                },
            )
        });
        if timeout_at(deadline, contained).await.is_err() {
            tracing::warn!("Companion transport joins exceeded the exit budget");
        }
        wake.release_all();
    }

    struct Applied {
        tailnet: Option<String>,
        mailbox: Option<RelayMailbox>,
    }

    struct Live {
        router: Arc<Mutex<CcpRouter>>,
        sink: Arc<CompanionSink>,
        transport: Arc<WsTransport>,
        wake: Arc<Wake>,
        relay: Arc<Relay>,
        refresh: SyncMutex<Option<tokio::task::JoinHandle<()>>>,
        mailboxes: tokio::sync::watch::Receiver<arr_kernel::companion::relay::Mailboxes>,
        relay_changes: tokio::sync::watch::Sender<i64>,
        applied: Mutex<Applied>,
        pairing: Mutex<Option<CompanionPairingStatus>>,
        _push: Option<Arc<dyn PushSender>>,
    }

    impl Live {
        async fn start(host: &Host) -> Result<Self, AppError> {
            let data = &host.paths.data_dir;
            let clock = system_clock();
            let relay = Arc::new(Relay::start(host.db.clone(), data, clock.clone()).await?);
            pairing::gateway_key(data)?;
            let push = host
                .config
                .vapid_subject
                .as_deref()
                .map(|subject| push_sender(data, subject))
                .transpose()?;
            let mut router = CcpRouter::new(host.db.clone(), &host.paths, clock);
            let rp = RpConfig {
                rp_id: host.config.rp_id.clone().unwrap_or_default(),
                allowed_origins: host.config.allowed_origins.clone(),
            };
            let services = (host.services)()?;
            let screen = host.screen.clone();
            router.configure_methods(services, rp, move |_, code| screen(code));
            let mut revoked = router.sessions().changes();
            let wire = Arc::new(SinkWire::default());
            let (sink, router) = CompanionSink::assemble(router, wire.clone());
            let sink = Arc::new(sink);
            let mut transport = WsTransport::new(sink.clone());
            if host.config.tailnet_wss_url.is_some() {
                transport = transport.with_tailnet_tls(server_tls(data)?);
            }
            let transport = Arc::new(transport);
            wire.0
                .set(Arc::downgrade(&transport))
                .map_err(|_| unavailable())?;
            let (relay_changes, mut changed) = tokio::sync::watch::channel(0_i64);
            let (trigger, changes) = tokio::sync::watch::channel(0_i64);
            let (output, mailboxes) = tokio::sync::watch::channel(Default::default());
            let task_relay = relay.clone();
            let refresh = tokio::spawn(async move {
                let updates = async {
                    loop {
                        tokio::select! {
                            event = changed.changed() => if event.is_err() { break; },
                            event = revoked.changed() => if event.is_err() { break; },
                        }
                        trigger.send_modify(|seq| *seq = seq.wrapping_add(1));
                    }
                };
                tokio::select! {
                    _ = updates => {}
                    _ = task_relay.refresh(changes, output) => {}
                }
            });
            Ok(Self {
                router,
                sink,
                transport,
                wake: Arc::default(),
                relay,
                refresh: SyncMutex::new(Some(refresh)),
                mailboxes,
                relay_changes,
                applied: Mutex::new(Applied {
                    tailnet: None,
                    mailbox: None,
                }),
                pairing: Mutex::default(),
                _push: push,
            })
        }

        fn close_admission(&self) {
            self.sink.close_gate();
            self.transport.begin_shutdown();
            self.wake.sealed.store(true, Ordering::Release);
        }

        async fn shutdown(self: Arc<Self>) {
            let drain = self.sink.clone();
            let unregister = self.clone();
            finish_shutdown(
                self.wake.clone(),
                async move { drain.drain_and_close_app_exit().await },
                async move {
                    unregister.stop_refresh();
                    unregister.applied.lock().await.mailbox = None;
                },
                async {
                    // Dropping the refresh task revokes the local lease even
                    // if the preceding cleanup task panicked or timed out.
                    self.stop_refresh();
                    self.transport.shutdown_wait().await;
                },
            )
            .await;
        }

        fn stop_refresh(&self) {
            if let Some(task) = self
                .refresh
                .lock()
                .unwrap_or_else(|err| err.into_inner())
                .take()
            {
                task.abort();
            }
        }

        async fn apply(
            &self,
            tailnet: Option<String>,
            relay: Option<RelayMailbox>,
        ) -> Result<(), AppError> {
            let mut applied = self.applied.lock().await;
            let apply = |tailnet: Option<String>, relay| {
                self.transport.apply(TransportConfig {
                    listen_port: None,
                    ice_lite: false,
                    tailnet_wss: tailnet,
                    relay,
                })
            };
            let changed_mailbox = match (&applied.mailbox, &relay) {
                (Some(a), Some(b)) => {
                    a.url != b.url
                        || a.mailbox_id != b.mailbox_id
                        || a.registration != b.registration
                }
                (Some(_), None) => true,
                _ => false,
            };
            // Retire the old lease before dialing a different endpoint. A failed
            // connection must not keep a revoked mailbox or old consent alive.
            if changed_mailbox {
                let status = apply(applied.tailnet.clone(), None)
                    .await
                    .map_err(transport_error)?;
                applied.mailbox = None;
                self.router.lock().await.routes.status = status;
            }
            if applied.tailnet != tailnet {
                let status = apply(tailnet.clone(), applied.mailbox.clone())
                    .await
                    .map_err(transport_error)?;
                applied.tailnet.clone_from(&tailnet);
                let mut router = self.router.lock().await;
                router.routes.status = status;
                router.routes.tailnet_wss.clone_from(&tailnet);
            }
            if applied.mailbox != relay {
                let status = apply(tailnet.clone(), relay.clone())
                    .await
                    .map_err(transport_error)?;
                *applied = Applied {
                    tailnet: tailnet.clone(),
                    mailbox: relay,
                };
                let mut router = self.router.lock().await;
                router.routes.status = status;
                router.routes.tailnet_wss = tailnet;
            }
            Ok(())
        }
    }

    impl Drop for Live {
        fn drop(&mut self) {
            self.stop_refresh();
            self.close_admission();
            self.wake.release_all();
        }
    }

    #[derive(Default)]
    enum Lifecycle {
        #[default]
        Idle,
        Live(Arc<Live>),
        Exiting(Option<Arc<Live>>),
    }

    pub struct Host {
        db: Storage,
        paths: AppPaths,
        config: RuntimeConfig,
        services: Box<dyn Fn() -> Result<MethodServices, AppError> + Send + Sync>,
        screen: Arc<dyn Fn(&str) + Send + Sync>,
        publish: Box<dyn Fn(CompanionStatus) + Send + Sync>,
        edits: Mutex<()>,
        state: SyncMutex<Lifecycle>,
        last: SyncMutex<Option<CompanionStatus>>,
        workers: SyncMutex<Vec<tokio::task::AbortHandle>>,
    }

    impl Host {
        pub fn start(
            db: Storage,
            paths: &AppPaths,
            bus: &InMemoryEventBus,
            services: impl Fn() -> Result<MethodServices, AppError> + Send + Sync + 'static,
            screen: impl Fn(&str) + Send + Sync + 'static,
            publish: impl Fn(CompanionStatus) + Send + Sync + 'static,
        ) -> Arc<Self> {
            let config = RuntimeConfig::load(&paths.config_dir).unwrap_or_else(|error| {
                tracing::warn!(code = ?error.code, "Companion runtime settings could not be loaded");
                RuntimeConfig::default()
            });
            let projector = outbox::spawn_outbox_projector(bus, db.clone(), system_clock());
            let host = Arc::new(Self {
                db,
                config,
                paths: AppPaths {
                    data_dir: paths.data_dir.clone(),
                    db_path: paths.db_path.clone(),
                    log_dir: paths.log_dir.clone(),
                    config_dir: paths.config_dir.clone(),
                    aliases_path: paths.aliases_path.clone(),
                    temp_dir: paths.temp_dir.clone(),
                    sandbox_work_dir: paths.sandbox_work_dir.clone(),
                },
                services: Box::new(services),
                screen: Arc::new(screen),
                publish: Box::new(publish),
                edits: Mutex::default(),
                state: SyncMutex::default(),
                last: SyncMutex::default(),
                workers: SyncMutex::new(vec![projector.abort_handle()]),
            });
            let reference = Arc::downgrade(&host);
            let worker = tokio::spawn(async move {
                let mut ticks = tokio::time::interval(STATUS_PERIOD);
                ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                loop {
                    ticks.tick().await;
                    let Some(host) = reference.upgrade() else {
                        break;
                    };
                    if let Ok(_edit) = host.edits.try_lock() {
                        if let Err(error) = host.reconcile(false).await {
                            tracing::debug!(code = ?error.code, "Companion configuration is not active");
                        }
                    };
                }
            });
            host.workers
                .lock()
                .unwrap_or_else(|err| err.into_inner())
                .push(worker.abort_handle());
            host
        }

        fn live(&self) -> Option<Arc<Live>> {
            match &*self.state.lock().unwrap_or_else(|err| err.into_inner()) {
                Lifecycle::Live(live) => Some(live.clone()),
                _ => None,
            }
        }

        fn check_edit(&self) -> Result<(), AppError> {
            if matches!(
                *self.state.lock().unwrap_or_else(|err| err.into_inner()),
                Lifecycle::Exiting(_)
            ) {
                return Err(unavailable());
            }
            Ok(())
        }

        async fn reconcile(&self, reload: bool) -> Result<(), AppError> {
            self.check_edit()?;
            let cfg = admin::status_snapshot(&self.db).await?;
            if !cfg.gateway_enabled {
                if let Some(live) = self.live() {
                    live.close_admission();
                    live.clone().shutdown().await;
                    let mut state = self.state.lock().unwrap_or_else(|err| err.into_inner());
                    if matches!(&*state, Lifecycle::Live(current) if Arc::ptr_eq(current, &live)) {
                        *state = Lifecycle::Idle;
                    }
                }
                self.publish_status(self.status().await?);
                return Ok(());
            }

            let live = if let Some(live) = self.live() {
                live
            } else {
                let live = Arc::new(Live::start(self).await?);
                let mut state = self.state.lock().unwrap_or_else(|err| err.into_inner());
                if matches!(*state, Lifecycle::Exiting(_)) {
                    return Err(unavailable());
                }
                *state = Lifecycle::Live(live.clone());
                live
            };
            let tailnet = self.tailnet_url(&cfg)?;
            let relay = if cfg.relay_enabled {
                let mut mailboxes = if reload {
                    live.relay_changes
                        .send_modify(|seq| *seq = seq.wrapping_add(1));
                    live.relay.reconnect().await?
                } else {
                    live.mailboxes.borrow().clone()
                };
                mailboxes.retain(|_, m| Some(&m.url) == cfg.relay_url.as_ref());
                mailboxes.pop_first().map(|(_, m)| m)
            } else {
                None
            };
            let result = live.apply(tailnet, relay).await;
            {
                let mut pairing = live.pairing.lock().await;
                if let Some(offer) = pairing.as_mut() {
                    if now_utc_ms() >= offer.expires_at {
                        live.sink.cancel_pairing_by_id(&offer.pairing_id).await?;
                        pairing.take();
                    } else {
                        offer.sas = live.sink.pairing_sas(&offer.pairing_id).await;
                    }
                }
            }
            use arr_kernel::ipc::dto::OrchestrationState::*;
            let running = self.db.active_runs().await?.iter().any(|run| {
                matches!(
                    run.view.state,
                    Planning | AssignTasks | Execution | Reporting
                )
            });
            live.wake.set(awake_reason(
                true,
                live.sink.active_count().await,
                running,
                cfg.keep_awake_pinned,
            ));
            self.publish_status(self.status().await?);
            result
        }

        fn tailnet_url(&self, cfg: &StatusSnapshot) -> Result<Option<String>, AppError> {
            if !cfg.tailnet_wss_enabled {
                return Ok(None);
            }
            let Some(mut url) = self.config.tailnet_wss_url.clone() else {
                return Ok(None);
            };
            if url.scheme() != "wss"
                || url.host().is_none()
                || !url.username().is_empty()
                || url.password().is_some()
                || url.query().is_some()
                || url.fragment().is_some()
                || url.port() == Some(0)
            {
                return Err(invalid_config());
            }
            if let Some(port) = cfg.listen_port {
                url.set_port(Some(port)).map_err(|_| invalid_config())?;
            }
            Ok(Some(url.into()))
        }

        fn publish_status(&self, status: CompanionStatus) {
            let mut previous = self.last.lock().unwrap_or_else(|err| err.into_inner());
            if previous.as_ref() != Some(&status) {
                *previous = Some(status.clone());
                (self.publish)(status);
            }
        }

        pub async fn status(&self) -> Result<CompanionStatus, AppError> {
            let cfg = admin::status_snapshot(&self.db).await?;
            let live = self.live();
            let (status, tailnet_available, wake, pairing) = if let Some(live) = live {
                let status = live.transport.status().await;
                let wake = live.wake.reason().filter(|_| cfg.gateway_enabled);
                (
                    Some(status),
                    live.transport.tailnet_addr().await.is_some(),
                    wake,
                    live.pairing.lock().await.clone(),
                )
            } else {
                (None, false, None, None)
            };
            Ok(CompanionStatus {
                gateway_enabled: cfg.gateway_enabled,
                tailnet_wss_enabled: cfg.tailnet_wss_enabled,
                keep_awake_pinned: cfg.keep_awake_pinned,
                listen_port: cfg.listen_port,
                relay_enabled: cfg.relay_enabled,
                relay_kind: cfg.relay_kind,
                relay_url: cfg.relay_url,
                relay_consented_at: cfg.relay_consented_at,
                vapid_public_key: cfg.vapid_public_key,
                lan_available: cfg.gateway_enabled
                    && status.as_ref().is_some_and(|s| s.udp_port.is_some()),
                tailnet_available: cfg.gateway_enabled && tailnet_available,
                relay_connected: cfg.gateway_enabled
                    && cfg.relay_enabled
                    && status.is_some_and(|s| s.relay_connected),
                keep_awake_reason: wake,
                session_count: cfg.session_count,
                pending_count: cfg.pending_count,
                pairing,
                paired_device_count: cfg.paired_device_count,
            })
        }

        pub async fn gateway_set(&self, enabled: bool) -> Result<(), AppError> {
            let _edit = self.edits.lock().await;
            self.check_edit()?;
            let cfg = admin::status_snapshot(&self.db).await?;
            admin::gateway_set(
                &self.db,
                enabled,
                cfg.tailnet_wss_enabled,
                cfg.keep_awake_pinned,
                cfg.listen_port,
                now_utc_ms(),
            )
            .await?;
            self.reconcile(true).await
        }

        pub async fn settings_set(&self, req: CompanionSettingsSetReq) -> Result<(), AppError> {
            let _edit = self.edits.lock().await;
            self.check_edit()?;
            admin::settings_set(
                &self.db,
                Settings {
                    tailnet_wss_enabled: req.tailnet_wss_enabled,
                    keep_awake_pinned: req.keep_awake_pinned,
                    listen_port: req.listen_port,
                    relay_enabled: req.relay_enabled,
                    relay_kind: req.relay_kind,
                    relay_url: req.relay_url,
                    relay_consent: req.relay_consent == Some(true),
                },
                now_utc_ms(),
            )
            .await?;
            self.reconcile(true).await
        }

        pub async fn pair_begin(&self) -> Result<CompanionPairBeginRes, AppError> {
            let _edit = self.edits.lock().await;
            let live = self
                .live()
                .filter(|live| !live.sink.gate_closed())
                .ok_or_else(unavailable)?;
            let tailnet = live
                .applied
                .lock()
                .await
                .tailnet
                .clone()
                .ok_or_else(unavailable)?;
            let cfg = admin::status_snapshot(&self.db).await?;
            let pending =
                pairing::begin(self.db.clone(), &self.paths.data_dir, system_clock()).await?;
            let pairing_id = pending.id().to_owned();
            let expires_at = pending.expires_at;
            let mut candidates = vec![json!({"proto":"wss","url":tailnet})];
            if let Some(relay) = cfg.relay_url.filter(|_| cfg.relay_enabled) {
                candidates.push(json!({"proto":"relay","url":format!("{}/v1/mailbox/{pairing_id}", relay.trim_end_matches('/'))}));
            }
            let qr_payload = json!({"v":1, "id":pairing_id, "psk":B64.encode(pending.qr_psk()), "exp":expires_at, "candidates":candidates}).to_string();
            live.sink.register_pairing(pending).await?;
            *live.pairing.lock().await = Some(CompanionPairingStatus {
                pairing_id: pairing_id.clone(),
                expires_at,
                sas: None,
            });
            self.publish_status(self.status().await?);
            Ok(CompanionPairBeginRes {
                pairing_id,
                expires_at,
                qr_payload,
            })
        }

        pub async fn pair_confirm(&self, req: CompanionPairConfirmReq) -> Result<(), AppError> {
            let _edit = self.edits.lock().await;
            let live = self.live().ok_or_else(unavailable)?;
            let sas = live.sink.pairing_sas(&req.pairing_id).await;
            let result = if req.sas_matches || sas.is_some() {
                live.sink
                    .confirm_pairing(&req.pairing_id, req.sas_matches)
                    .await
                    .map(|_| ())
            } else {
                live.sink.cancel_pairing_by_id(&req.pairing_id).await
            };
            if result.is_ok() || !req.sas_matches {
                live.pairing
                    .lock()
                    .await
                    .take_if(|p| p.pairing_id == req.pairing_id);
                if let Err(error) = self.reconcile(true).await {
                    tracing::warn!(code = ?error.code, "Could not refresh Companion after pairing");
                }
            }
            result
        }

        pub async fn device_update(&self, req: CompanionDeviceUpdateReq) -> Result<(), AppError> {
            let _edit = self.edits.lock().await;
            self.check_edit()?;
            devices::update(
                &self.db,
                &req.device_id,
                devices::Policy {
                    scopes: req.scopes,
                    tier_max: req.tier_max,
                    grants: req.grants,
                    allow_task_dispatch: req.allow_task_dispatch,
                    max_task_budget_tokens: req.max_task_budget_tokens,
                    require_webauthn_t2: req.require_webauthn_t2 != Some(false),
                },
            )
            .await
        }

        pub async fn revoke(&self, device: Option<&str>) -> Result<(), AppError> {
            let _edit = self.edits.lock().await;
            if let Some(live) = self.live() {
                {
                    let mut router = live.router.lock().await;
                    super::revoke_sessions(router.sessions(), device).await?;
                }
                live.sink.flush_closures().await;
            } else {
                super::revoke_offline(&self.db, &self.paths.data_dir, device).await?;
            }
            if let Err(error) = self.reconcile(true).await {
                tracing::warn!(code = ?error.code, "Could not refresh Companion after revocation");
            }
            Ok(())
        }

        pub async fn sessions_list(&self) -> Result<Vec<CompanionSessionInfo>, AppError> {
            Ok(admin::sessions_list(&self.db)
                .await?
                .into_iter()
                .map(|row| CompanionSessionInfo {
                    id: row.id,
                    device_id: row.device_id,
                    path: row.path,
                    created_at: row.created_at,
                    last_request_at: row.last_request_at,
                })
                .collect())
        }

        fn stop_workers(&self) {
            for task in self
                .workers
                .lock()
                .unwrap_or_else(|err| err.into_inner())
                .drain(..)
            {
                task.abort();
            }
        }

        pub fn shutdown(&self) -> impl Future<Output = ()> {
            let live = {
                let mut state = self.state.lock().unwrap_or_else(|err| err.into_inner());
                let live = match &*state {
                    Lifecycle::Live(live) | Lifecycle::Exiting(Some(live)) => Some(live.clone()),
                    _ => None,
                };
                if let Some(live) = &live {
                    live.close_admission();
                }
                *state = Lifecycle::Exiting(live.clone());
                live
            };
            self.stop_workers();
            async move {
                if let Some(live) = live {
                    live.shutdown().await;
                }
            }
        }

        #[doc(hidden)]
        pub fn probe(&self) -> (bool, usize, u64) {
            match &*self.state.lock().unwrap_or_else(|err| err.into_inner()) {
                Lifecycle::Live(live) | Lifecycle::Exiting(Some(live)) => (
                    live.sink.gate_closed(),
                    live.wake.count(),
                    live.sink.route_calls(),
                ),
                _ => (true, 0, 0),
            }
        }

        #[doc(hidden)]
        pub async fn relay_segment_configured(&self) -> bool {
            let Some(live) = self.live() else {
                return false;
            };
            let configured = live.applied.lock().await.mailbox.is_some();
            configured
        }

        #[doc(hidden)]
        pub async fn fixture_listener(
            &self,
            _: arr_kernel_api::TestOnly,
        ) -> Result<std::net::SocketAddr, AppError> {
            let _edit = self.edits.lock().await;
            let live = self.live().ok_or_else(unavailable)?;
            live.apply(Some("ws://127.0.0.1:0/ccp".into()), None)
                .await?;
            live.transport.tailnet_addr().await.ok_or_else(unavailable)
        }
    }

    impl Drop for Host {
        fn drop(&mut self) {
            self.stop_workers();
        }
    }

    #[doc(hidden)]
    pub async fn exercise_cleanup(
        _: arr_kernel_api::TestOnly,
        drain: impl Future<Output = Result<(), AppError>> + Send + 'static,
        release: impl FnOnce() + Send + 'static,
        unregister: impl Future<Output = ()> + Send + 'static,
        wait: impl Future<Output = ()> + Send,
    ) -> usize {
        struct Recorder<F: FnOnce() + Send>(Option<F>);
        impl<F: FnOnce() + Send> KeepAwakeGuard for Recorder<F> {}
        impl<F: FnOnce() + Send> Drop for Recorder<F> {
            fn drop(&mut self) {
                if let Some(release) = self.0.take() {
                    release();
                }
            }
        }
        let wake = Arc::new(Wake::default());
        *wake.held.lock().unwrap_or_else(|err| err.into_inner()) = Some((
            Box::new(Recorder(Some(release))),
            CompanionAwakeReason::Pinned,
        ));
        finish_shutdown(wake.clone(), drain, unregister, wait).await;
        wake.count()
    }
}

pub(crate) async fn revoke_sessions(
    sessions: &mut arr_kernel::companion::session::Sessions,
    device: Option<&str>,
) -> Result<(), crate::error::AppError> {
    use arr_kernel::companion::devices;
    match device {
        Some(id) => devices::revoke(sessions, id).await,
        None => devices::revoke_all(sessions).await,
    }
}

pub(crate) async fn revoke_offline(
    db: &Storage,
    path: &std::path::Path,
    device: Option<&str>,
) -> Result<(), crate::error::AppError> {
    let mut sessions = arr_kernel::companion::session::Sessions::new(
        db.clone(),
        path,
        arr_kernel::companion::system_clock(),
    );
    revoke_sessions(&mut sessions, device).await
}
