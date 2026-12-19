//! Loopback fixture assembly; uses the same responder, sessions and outbox as the desktop.
#![forbid(unsafe_code)]

mod dispatch;
use dispatch::methods;
pub mod proxy;
pub mod tls;

use std::{
    net::{IpAddr, SocketAddr},
    path::Path,
    sync::{
        atomic::{AtomicI64, Ordering},
        Arc, OnceLock, Weak,
    },
    time::Duration,
};

use anyhow::{anyhow, bail, ensure, Result};
use arr_kernel::{
    aliases::model::AliasConfig,
    companion::{
        admin::{self, Settings},
        devices, outbox, pairing,
        relay::Relay,
        router::CcpRouter,
        session::RpConfig,
        system_clock, Clock, CompanionSink,
    },
    kernel::InMemoryEventBus,
    orchestrator::OrchestratorEngine,
    paths::AppPaths,
    projects::write_lock::ProjectWriteLock,
    storage::Storage,
};
use arr_kernel_api::companion::{
    CompanionTransport, PipeId, RelayMailbox, TransportConfig, TransportError, TransportErrorKind,
    TransportStatus,
};
use arr_mod_companion::WsTransport;
use rustls::{RootCertStore, ServerConfig};
use tokio::{sync::Mutex, task::JoinHandle};
use url::{Host, Url};

pub const DEFAULT_RP: &str = "pwa-preview.example.com";
pub const DEFAULT_ORIGIN: &str = "https://pwa-preview.example.com";

pub use arr_mod_companion::TailnetMode;

#[derive(Default)]
struct Wire {
    transport: OnceLock<Weak<WsTransport>>,
}

impl Wire {
    fn transport(&self) -> Result<Arc<WsTransport>, TransportError> {
        self.transport
            .get()
            .and_then(Weak::upgrade)
            .ok_or_else(|| TransportError {
                kind: TransportErrorKind::PipeClosed,
                detail: "fixture transport is closed".into(),
            })
    }
}

#[async_trait::async_trait]
impl CompanionTransport for Wire {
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

pub struct Gateway {
    pub db: Storage,
    pub sink: Arc<CompanionSink>,
    pub transport: Arc<WsTransport>,
    pub bus: InMemoryEventBus,
    pub clock: Clock,
    confirm_code: Arc<std::sync::Mutex<Option<ConfirmCode>>>,
    offset: Arc<AtomicI64>,
    pub engine: Arc<OrchestratorEngine>,
    pub aliases_revision: String,
    pub aliases_config: Arc<AliasConfig>,
    pub sandbox: arr_kernel::sandbox::FilesystemSandboxStore,
    pub locks: ProjectWriteLock,
    router: Arc<Mutex<CcpRouter>>,
    relay: Arc<Relay>,
    tailnet: String,
    projector: JoinHandle<()>,
    delivery: JoinHandle<()>,
    refresh: Option<JoinHandle<()>>,
    relay_change: Arc<Mutex<()>>,
}

struct ConfirmCode {
    code: String,
    request: String,
    created: i64,
}

fn adjustable_clock() -> (Clock, Arc<AtomicI64>) {
    let offset = Arc::new(AtomicI64::new(0));
    let delta = offset.clone();
    let clock: Clock = Arc::new(move || {
        arr_kernel::clock::now_utc_ms().saturating_add(delta.load(Ordering::SeqCst))
    });
    (clock, offset)
}

impl Gateway {
    pub async fn start(
        paths: &AppPaths,
        bind: SocketAddr,
        tls: Option<Arc<ServerConfig>>,
        relay_roots: Option<RootCertStore>,
    ) -> Result<Self> {
        Self::start_with_options(
            paths,
            bind,
            tls,
            relay_roots,
            RpConfig {
                rp_id: DEFAULT_RP.into(),
                allowed_origins: vec![DEFAULT_ORIGIN.into()],
            },
        )
        .await
    }

    pub async fn start_with_options(
        paths: &AppPaths,
        bind: SocketAddr,
        tls: Option<Arc<ServerConfig>>,
        relay_roots: Option<RootCertStore>,
        rp: RpConfig,
    ) -> Result<Self> {
        ensure!(
            fixture_ip(bind.ip()),
            "listener must use loopback or RFC 5737"
        );
        let db = Storage::init(paths)?;
        // Initialize the protected directory and identity before starting any readers.
        pairing::gateway_key(&paths.data_dir)?;
        // Relay proofs must match the wall-clock minute used by the transport and upstream.
        let relay = Arc::new(Relay::start(db.clone(), &paths.data_dir, system_clock()).await?);
        let (clock, offset) = adjustable_clock();
        let mut router = CcpRouter::new(db.clone(), paths, clock.clone());
        let services = methods(paths, &db)?;
        let sandbox = arr_kernel::sandbox::FilesystemSandboxStore::new(paths)
            .with_exec(services.runners.exec().clone());
        let locks = services.locks.clone();
        let engine = services.engine.clone();
        let aliases_config = services.config.clone();
        let aliases_revision = services.config.revision.clone();
        let confirm_code = Arc::new(std::sync::Mutex::new(None));
        let screen = confirm_code.clone();
        let now = clock.clone();
        router.configure_methods(services, rp, move |request, code| {
            *screen.lock().unwrap_or_else(|e| e.into_inner()) = Some(ConfirmCode {
                code: code.into(),
                request: request.into(),
                created: now(),
            });
        });
        let wire = Arc::new(Wire::default());
        let (sink, router) = CompanionSink::assemble(router, wire.clone());
        let sink = Arc::new(sink);
        let mut transport = WsTransport::new(sink.clone());
        let scheme = if let Some(tls) = tls {
            transport = transport.with_tailnet_tls(tls);
            "wss"
        } else {
            "ws"
        };
        if let Some(roots) = relay_roots {
            transport = transport.with_relay_roots(roots);
        }
        let transport = Arc::new(transport);
        wire.transport
            .set(Arc::downgrade(&transport))
            .map_err(|_| anyhow!("transport already bound"))?;
        let tailnet = format!("{scheme}://{bind}/ccp");
        transport.apply(config(&tailnet, None)).await?;
        let addr = transport
            .tailnet_addr()
            .await
            .ok_or_else(|| anyhow!("listener did not bind"))?;
        let advertised = format!("{scheme}://{addr}/ccp");
        router.lock().await.routes.tailnet_wss = Some(advertised);

        let bus = InMemoryEventBus::default();
        let projector = outbox::spawn_outbox_projector(&bus, db.clone(), clock.clone());
        let delivery = tokio::spawn(deliver(sink.clone()));
        Ok(Self {
            confirm_code,
            engine,
            aliases_revision,
            aliases_config,
            sandbox,
            locks,
            clock,
            offset,
            db,
            sink,
            transport,
            bus,
            router,
            relay,
            tailnet,
            projector,
            delivery,
            refresh: None,
            relay_change: Arc::default(),
        })
    }

    pub fn confirm_code(&self) -> serde_json::Value {
        let screen = self.confirm_code.lock().unwrap_or_else(|e| e.into_inner());
        match screen
            .as_ref()
            .filter(|c| (self.clock)() < c.created.saturating_add(120_000))
        {
            Some(c) => {
                serde_json::json!({"code":c.code,"requestId":c.request,"createdAtMs":c.created})
            }
            None => serde_json::Value::Null,
        }
    }

    pub async fn refresh_device(&self, device: &str) -> Result<()> {
        self.sink.deliver_outbox().await?;
        // The PWA reads the policy snapshot from hello, not from inbox summaries.
        self.router
            .lock()
            .await
            .sessions()
            .rekey_device(device)
            .await?;
        self.sink.flush_closures().await;
        Ok(())
    }

    pub fn advance(&self, delta_ms: i64) -> Result<i64> {
        const MAX: i64 = (1 << 53) - 1;
        ensure!(
            (0..=MAX).contains(&delta_ms),
            "expected a nonnegative safe integer"
        );
        self.offset
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |old| {
                old.checked_add(delta_ms).filter(|offset| *offset <= MAX)
            })
            .map_err(|_| anyhow!("clock offset overflow"))?;
        Ok((self.clock)())
    }

    pub async fn tailnet_mode(&self, mode: TailnetMode) {
        self.transport.tailnet_mode(mode);
    }

    pub async fn revoke(&self, device: Option<&str>) -> Result<()> {
        // Do not retire the relay before the encrypted revocation has been sent.
        let _change = self.relay_change.lock().await;
        let mut router = self.router.lock().await;
        match device {
            Some(id) => devices::revoke(router.sessions(), id).await?,
            None => devices::revoke_all(router.sessions()).await?,
        }
        drop(router);
        self.sink.flush_closures().await;
        Ok(())
    }

    pub async fn apply_relay(
        &mut self,
        configure: impl Fn(&str) -> Result<String> + Send + Sync + 'static,
    ) -> Result<()> {
        if let Some(task) = self.refresh.take() {
            task.abort();
            let _ = task.await;
        }
        let snapshot = admin::status_snapshot(&self.db).await?;
        let mailbox = if snapshot.relay_enabled {
            let mut mailboxes = self.relay.reconnect().await?;
            ensure!(mailboxes.len() <= 1, "fixture supports one relay mailbox");
            mailboxes.pop_first().map(|(_, mailbox)| mailbox)
        } else {
            None
        };
        let mailbox = map_url(mailbox, &configure)?;
        let status = self
            .transport
            .apply(config(&self.tailnet, mailbox.clone()))
            .await?;
        self.router.lock().await.routes.status = status;
        if mailbox.is_some() {
            let relay_change = self.relay_change.clone();
            let transport = self.transport.clone();
            let router = self.router.clone();
            let tailnet = self.tailnet.clone();
            let relay = self.relay.clone();
            let changes = router.lock().await.sessions().changes();
            let (updates, mut refreshed) = tokio::sync::watch::channel::<
                arr_kernel::companion::relay::Mailboxes,
            >(Default::default());
            self.refresh = Some(tokio::spawn(async move {
                let apply = async {
                    while refreshed.changed().await.is_ok() {
                        let _change = relay_change.lock().await;
                        let mailbox = refreshed.borrow_and_update().values().next().cloned();
                        let Ok(mailbox) = map_url(mailbox, &configure) else {
                            continue;
                        };
                        if let Ok(status) = transport.apply(config(&tailnet, mailbox)).await {
                            router.lock().await.routes.status = status;
                        }
                    }
                };
                tokio::join!(relay.refresh(changes, updates), apply);
            }));
        }
        Ok(())
    }

    pub async fn configure_relay(&self, url: String) -> Result<()> {
        self.set_relay(Some(url)).await
    }

    pub async fn set_relay(&self, url: Option<String>) -> Result<()> {
        admin::settings_set(
            &self.db,
            Settings {
                tailnet_wss_enabled: true,
                keep_awake_pinned: false,
                listen_port: None,
                relay_enabled: url.is_some(),
                relay_kind: url.as_ref().map(|_| "self_hosted".into()),
                relay_consent: url.is_some(),
                relay_url: url,
            },
            (self.clock)(),
        )
        .await?;
        Ok(())
    }

    pub async fn stop(mut self) -> Result<()> {
        self.sink.close_gate();
        self.transport.begin_shutdown();
        self.stop_tasks();
        let _ = (&mut self.delivery).await;
        let _ = (&mut self.projector).await;
        if let Some(task) = self.refresh.take() {
            let _ = task.await;
        }
        let result = self.sink.drain_and_close_app_exit().await;
        self.transport.shutdown_wait().await;
        self.engine.stop().await;
        result?;
        Ok(())
    }

    fn stop_tasks(&self) {
        self.delivery.abort();
        self.projector.abort();
        if let Some(task) = &self.refresh {
            task.abort();
        }
    }
}

impl Drop for Gateway {
    fn drop(&mut self) {
        self.stop_tasks();
        self.sink.close_gate();
        self.transport.begin_shutdown();
    }
}

fn config(tailnet: &str, relay: Option<RelayMailbox>) -> TransportConfig {
    TransportConfig {
        listen_port: None,
        ice_lite: false,
        tailnet_wss: Some(tailnet.into()),
        relay,
    }
}

fn map_url(
    mailbox: Option<RelayMailbox>,
    configure: impl FnOnce(&str) -> Result<String>,
) -> Result<Option<RelayMailbox>> {
    mailbox
        .map(|mut mailbox| {
            mailbox.url = configure(&mailbox.url)?;
            Ok(mailbox)
        })
        .transpose()
}

async fn deliver(sink: Arc<CompanionSink>) {
    let mut interval = tokio::time::interval(Duration::from_millis(10));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        interval.tick().await;
        if sink.gate_closed() {
            break;
        }
        let _ = sink.deliver_outbox().await;
        sink.flush_closures().await;
    }
}

pub fn paths(data: &Path) -> AppPaths {
    AppPaths {
        data_dir: data.into(),
        db_path: data.join("test.sqlite3"),
        log_dir: data.join("logs"),
        config_dir: data.join("config"),
        aliases_path: data.join("aliases.json"),
        temp_dir: data.join("tmp"),
        sandbox_work_dir: data.join("sandbox"),
    }
}

pub fn fixture_ip(ip: IpAddr) -> bool {
    ip.is_loopback()
        || matches!(ip, IpAddr::V4(v4) if matches!(v4.octets(), [192, 0, 2, _] | [198, 51, 100, _] | [203, 0, 113, _]))
}

pub fn fixture_relay(url: &str) -> Result<Url> {
    let parsed = Url::parse(url).map_err(|_| anyhow!("invalid fixture relay URL"))?;
    let ip = match parsed.host() {
        Some(Host::Ipv4(ip)) => IpAddr::V4(ip),
        Some(Host::Ipv6(ip)) => IpAddr::V6(ip),
        _ => bail!("fixture relay URL must use an IP literal"),
    };
    ensure!(
        (parsed.scheme() == "wss" && fixture_ip(ip) || parsed.scheme() == "ws" && ip.is_loopback())
            && parsed.port_or_known_default() != Some(0)
            && parsed.username().is_empty()
            && parsed.password().is_none()
            && parsed.query().is_none()
            && parsed.fragment().is_none(),
        "fixture relay URL must use WSS on an allowed address, or loopback WS"
    );
    Ok(parsed)
}

#[cfg(test)]
#[allow(dead_code)]
#[path = "../../../crates/arr-kernel/src/companion/test_support.rs"]
mod support;

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::{SinkExt, StreamExt};
    use tokio::time::timeout;
    use tokio_tungstenite::{connect_async, tungstenite::Message};

    #[tokio::test]
    async fn dispatch_switch_preserves_other_policy_and_refreshes_hello() -> support::Result {
        let mut lab = support::Lab::new()?;
        lab.seed()?;
        let id = lab.open().await?;
        lab.sql.execute(
            "UPDATE companion_devices SET allow_task_dispatch=1, grants_json='[]',
             tier_max='t1', max_task_budget_tokens=123 WHERE id=?1",
            [support::PHONE],
        )?;
        devices::set_task_dispatch(&lab.db, support::PHONE, false, (lab.clock)()).await?;
        lab.router.sessions().rekey_device(support::PHONE).await?;
        assert!(!lab.router.sessions().contains(id));
        let fresh = lab.open().await?;
        let hello = lab
            .call(
                fresh,
                "companion.hello",
                serde_json::json!({"clientVersion":"1","features":[],"afterSeq":0}),
            )
            .await?;
        let policy = &hello["result"]["device"];
        assert_eq!(policy["allowTaskDispatch"], false);
        assert_eq!(policy["maxTaskBudgetTokens"], 123);
        assert_eq!(policy["tierMax"], "t1");
        assert_eq!(policy["requireWebauthnT2"], true);
        assert!(lab.sql.query_row(
            "SELECT EXISTS(SELECT 1 FROM companion_outbox WHERE kind='device.updated'
             AND project_id='p1' AND json_extract(summary_json,'$.allowTaskDispatch')=0)",
            [],
            |r| r.get::<_, bool>(0)
        )?);
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dispatch_with_gateway_services() -> support::Result {
        use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine as _};
        use ring::{
            rand::SystemRandom,
            signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING},
        };
        use serde_json::json;
        let mut lab = support::Lab::new()?;
        lab.seed()?;
        let rng = SystemRandom::new();
        let alg = &ECDSA_P256_SHA256_FIXED_SIGNING;
        let bytes = EcdsaKeyPair::generate_pkcs8(alg, &rng).map_err(|_| "key")?;
        let signing = EcdsaKeyPair::from_pkcs8(alg, bytes.as_ref(), &rng).map_err(|_| "signer")?;
        let mut spki = hex::decode("3059301306072a8648ce3d020106082a8648ce3d030107034200")?;
        spki.extend_from_slice(signing.public_key().as_ref());
        lab.sql.execute(
            "UPDATE companion_devices SET sign_pub_spki=?1, allow_task_dispatch=1 WHERE id=?2",
            rusqlite::params![B64.encode(spki), support::PHONE],
        )?;
        let services = methods(&lab.paths, &lab.db)?;
        let engine = services.engine.clone();
        lab.router.configure_methods(
            services,
            RpConfig {
                rp_id: DEFAULT_RP.into(),
                allowed_origins: vec![DEFAULT_ORIGIN.into()],
            },
            |_, _| {},
        );
        let id = lab.open().await?;
        let session: [u8; 16] = hex::decode(id.hex())?.try_into().unwrap();
        for (method, action, mut params) in [
            (
                "run.start",
                "run.start",
                json!({"projectId":"p1","prompt":"demo raw ask","refs":[]}),
            ),
            (
                "orch.start",
                "run.dispatch",
                json!({"mode":"plan_only","projectId":"p1","sessionId":null,"templateId":null,"prompt":"demo raw plan","refs":[],"maxBudgetTokens":100_000}),
            ),
        ] {
            let rid = arr_kernel::ids::new_id();
            let ts = (lab.clock)();
            let msg = arr_ccp::digest::request_message(
                method,
                &params,
                &rid,
                &session,
                support::PHONE,
                ts,
            )
            .map_err(|_| "request")?;
            let sig = signing.sign(&rng, &msg).map_err(|_| "sign")?;
            params["auth"] = json!({"requestId":rid,"ts":ts,"sig":B64.encode(sig.as_ref())});
            let result = lab.call(id, method, params).await?;
            assert!(result["result"]["runId"].is_string(), "{method}: {result}");
            assert_eq!(lab.sql.query_row("SELECT count(*) FROM approval_audit WHERE request_id=?1 AND action=?2 AND outcome='succeeded' AND webauthn_used=0",
                rusqlite::params![rid,action],|r|r.get::<_,i64>(0))?,1);
        }
        engine.stop().await;
        Ok(())
    }

    #[tokio::test]
    async fn unpaired_tailnet_swallows_frames_only_in_blackhole_mode() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let paths = paths(dir.path());
        let db = Storage::init(&paths)?;
        let (clock, offset) = adjustable_clock();
        let services = methods(&paths, &db)?;
        let mut router = CcpRouter::new(db, &paths, clock.clone());
        router.configure_methods(
            services,
            RpConfig {
                rp_id: DEFAULT_RP.into(),
                allowed_origins: vec![DEFAULT_ORIGIN.into()],
            },
            |_, _| {},
        );
        let wire = Arc::new(Wire::default());
        let (sink, _) = CompanionSink::assemble(router, wire.clone());
        let transport = Arc::new(WsTransport::new(Arc::new(sink)));
        wire.transport.set(Arc::downgrade(&transport)).unwrap();
        transport
            .apply(config("ws://127.0.0.1:0/ccp", None))
            .await?;
        let url = format!("ws://{}/ccp", transport.tailnet_addr().await.unwrap());
        let (mut peer, _) = connect_async(&url).await?;
        let before = clock();
        offset.fetch_add(120_001, Ordering::SeqCst);
        assert!(clock() >= before + 120_001);
        transport.tailnet_mode(TailnetMode::Blackhole);
        // A valid CCP close on an unopened session would normally tear down the pipe.
        let close = Message::Binary(vec![1, 0x30].into());
        peer.send(close.clone()).await?;
        assert!(timeout(Duration::from_millis(150), peer.next())
            .await
            .is_err());
        transport.tailnet_mode(TailnetMode::Normal);
        peer.send(close).await?;
        assert!(matches!(
            timeout(Duration::from_secs(2), peer.next()).await?,
            Some(Ok(Message::Close(_)))
        ));
        let (mut peer, _) = connect_async(&url).await?;
        transport.tailnet_mode(TailnetMode::Close);
        assert!(matches!(
            timeout(Duration::from_secs(2), peer.next()).await?,
            Some(Ok(Message::Close(_)))
        ));
        transport.shutdown_wait().await;
        Ok(())
    }
}
