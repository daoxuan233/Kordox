mod pipe;
mod relay;
mod tailnet;

use std::{
    fmt,
    future::Future,
    net::SocketAddr,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Weak,
    },
};

use arr_kernel_api::companion::{
    CompanionTransport, FrameSink, PipeId, TransportConfig, TransportError, TransportErrorKind::*,
    TransportStatus,
};
use rustls::{ClientConfig, RootCertStore, ServerConfig};
use tokio::{
    net::TcpListener,
    sync::{watch, Mutex},
};
use tokio_util::sync::{CancellationToken, DropGuard};

use crate::{error, net, validate_frame};
use pipe::Pipes;
use relay::RelayPlan;
use tailnet::TailnetPlan;

#[cfg(feature = "test-hooks")]
#[derive(Clone, Copy, Default, PartialEq)]
pub enum TailnetMode {
    #[default]
    Normal,
    Blackhole,
    Close,
}

/// An A-prime transport. Only Tailnet WebSocket and relay paths are available.
///
/// L2 must apply a fresh relay `role_proof` on a cadence shorter than 60 seconds.
/// An expired proof does not tear down an admitted pipe. If disconnected, a
/// relay with an expired proof waits for the next credential update to reconnect.
pub struct WsTransport {
    pipes: Arc<Pipes>,
    state: Mutex<State>,
    server_tls: Option<Arc<ServerConfig>>,
    relay_tls: Arc<ClientConfig>,
}

impl fmt::Debug for WsTransport {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WsTransport").finish_non_exhaustive()
    }
}

impl WsTransport {
    #[cfg(feature = "test-hooks")]
    pub fn tailnet_mode(&self, mode: TailnetMode) {
        self.pipes.tailnet_mode(mode);
    }

    /// Construct a transport with no listeners or relay connections.
    pub fn new(sink: Arc<dyn FrameSink>) -> Self {
        Self {
            pipes: Arc::new(Pipes::new(sink)),
            state: Mutex::new(State::default()),
            server_tls: None,
            relay_tls: net::client_tls(net::default_roots()),
        }
    }

    /// Inject the host's WSS identity before calling apply. Plain WS is loopback-only.
    pub fn with_tailnet_tls(mut self, tls: Arc<ServerConfig>) -> Self {
        self.server_tls = Some(tls);
        self
    }

    /// Use explicitly provisioned roots instead of the bundled public roots.
    pub fn with_relay_roots(mut self, roots: RootCertStore) -> Self {
        self.relay_tls = net::client_tls(roots);
        self
    }

    /// Report the currently bound address, including the OS-selected port for port 0.
    pub async fn tailnet_addr(&self) -> Option<SocketAddr> {
        if self.pipes.draining.is_cancelled() {
            return None;
        }
        self.state
            .lock()
            .await
            .tailnet
            .as_ref()
            .and_then(|tailnet| tailnet.listener.upgrade()?.local_addr().ok())
    }

    /// Snapshot reachability without reapplying configuration.
    pub async fn status(&self) -> TransportStatus {
        self.state.lock().await.status()
    }

    /// Permanently stop admission, without cancelling an established pipe's writer.
    pub fn begin_shutdown(&self) {
        self.pipes.draining.cancel();
    }

    /// After L2 has drained, stop the pumps and join all services and close callbacks.
    pub async fn shutdown_wait(&self) {
        self.begin_shutdown();
        let retiring = {
            let mut state = self.state.lock().await;
            state.retire(true, true);
            state.retiring.clone()
        };
        for done in retiring {
            done.cancelled().await;
        }
    }
}

#[async_trait::async_trait]
impl CompanionTransport for WsTransport {
    async fn send(&self, pipe: PipeId, frame: Vec<u8>) -> Result<(), TransportError> {
        validate_frame(&frame).map_err(|err| error(FrameRejected, err.detail()))?;
        self.pipes.send(pipe, frame).await
    }

    async fn close(&self, pipe: PipeId) {
        self.pipes.close(pipe);
    }

    async fn apply(&self, cfg: TransportConfig) -> Result<TransportStatus, TransportError> {
        let mut state = self.state.lock().await;
        let draining = &self.pipes.draining;
        let stopped = || error(Unavailable, "transport is shutting down");
        if draining.is_cancelled() {
            if cfg.tailnet_wss.is_some()
                || cfg.relay.is_some()
                || cfg.ice_lite
                || cfg.listen_port.is_some()
            {
                return Err(stopped());
            }
            drop(state);
            self.shutdown_wait().await;
            return Ok(self.status().await);
        }
        let tailnet = cfg
            .tailnet_wss
            .as_deref()
            .map(|url| TailnetPlan::parse(url, self.server_tls.as_ref()))
            .transpose()?;
        let relay = cfg.relay.map(RelayPlan::new).transpose()?;
        let same_tailnet = match (&state.tailnet, &tailnet) {
            (Some(old), Some(new)) => old.plan.url == new.url && !old.service.done.is_cancelled(),
            (None, None) => true,
            _ => false,
        };
        let same_relay = match (&state.relay, &relay) {
            (Some(old), Some(new)) => {
                old.credentials.borrow().same_mailbox(new) && !old.credentials.is_closed()
            }
            (None, None) => true,
            _ => false,
        };

        // Stage every fallible operation before retiring either active service.
        let listener = match &tailnet {
            Some(plan) if !same_tailnet => {
                let listener = match &state.tailnet {
                    Some(old) if old.plan.same_bind(plan) => {
                        old.listener.upgrade().ok_or_else(stopped)?
                    }
                    _ => tokio::select! {
                        biased;
                        _ = draining.cancelled() => return Err(stopped()),
                        listener = plan.bind() => Arc::new(listener?),
                    },
                };
                Some(listener)
            }
            _ => None,
        };
        let prepared_relay = match &relay {
            Some(plan) if !same_relay => tokio::select! {
                biased;
                _ = draining.cancelled() => return Err(stopped()),
                prepared = plan.connect(&self.relay_tls) => Some(prepared?),
            },
            _ => None,
        };

        if draining.is_cancelled() {
            return Err(stopped());
        }
        state.retire(!same_tailnet, !same_relay);

        if let (Some(plan), Some(listener)) = (tailnet, listener) {
            let service = Service::start(state.retiring.clone(), draining.clone(), {
                let plan = plan.clone();
                let listener = listener.clone();
                let pipes = self.pipes.clone();
                move |stop| tailnet::serve(plan, listener, pipes, stop)
            });
            state.tailnet = Some(TailnetService {
                plan,
                listener: Arc::downgrade(&listener),
                service,
            });
        }

        if let Some(plan) = relay {
            if let Some(prepared) = prepared_relay {
                let (credentials, updates) = watch::channel(plan);
                let connected = Arc::new(AtomicBool::new(true));
                let service = Service::start(state.retiring.clone(), draining.clone(), {
                    let pipes = self.pipes.clone();
                    let tls = self.relay_tls.clone();
                    let connected = connected.clone();
                    move |stop| relay::serve(prepared, updates, tls, connected, pipes, stop)
                });
                state.relay = Some(RelayService {
                    credentials,
                    connected,
                    service,
                });
            } else if let Some(old) = &state.relay {
                old.credentials
                    .send_if_modified(|previous| previous.refresh(plan));
            }
        }

        // The existing status contract represents an unavailable LAN path with None.
        if cfg.ice_lite || cfg.listen_port.is_some() {
            tracing::debug!(kind = ?Unavailable, "LAN transport is not available");
        }
        Ok(state.status())
    }
}

#[derive(Default)]
struct State {
    tailnet: Option<TailnetService>,
    relay: Option<RelayService>,
    retiring: Vec<CancellationToken>,
}

impl State {
    fn retire(&mut self, tailnet: bool, relay: bool) {
        self.retiring.retain(|done| !done.is_cancelled());
        if tailnet {
            if let Some(old) = self.tailnet.take() {
                self.retiring.push(old.service.done.clone());
            }
        }
        if relay {
            if let Some(old) = self.relay.take() {
                self.retiring.push(old.service.done.clone());
            }
        }
    }

    fn status(&self) -> TransportStatus {
        TransportStatus {
            udp_port: None,
            dtls_fp: None,
            relay_connected: self.relay.as_ref().is_some_and(|relay| {
                relay.connected.load(Ordering::Acquire) && !relay.service.done.is_cancelled()
            }),
        }
    }
}

struct TailnetService {
    plan: TailnetPlan,
    // The accept loop owns the socket, so draining can unbind before peers finish.
    listener: Weak<TcpListener>,
    service: Service,
}

struct RelayService {
    credentials: watch::Sender<RelayPlan>,
    connected: Arc<AtomicBool>,
    service: Service,
}

struct Service {
    _stop: DropGuard,
    done: CancellationToken,
}

impl Service {
    fn start<F>(
        retiring: Vec<CancellationToken>,
        draining: CancellationToken,
        serve: impl FnOnce(CancellationToken) -> F + Send + 'static,
    ) -> Self
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let stop = CancellationToken::new();
        let done = CancellationToken::new();
        let stopped = stop.clone();
        let notify_done = done.clone().drop_guard();
        tokio::spawn(async move {
            let _notify_done = notify_done;
            // Wait for old on_close callbacks without blocking apply or callback-driven send.
            tokio::select! {
                biased;
                _ = stopped.cancelled() => return,
                _ = draining.cancelled() => return,
                _ = async {
                    for old in retiring {
                        old.cancelled().await;
                    }
                } => {}
            }
            serve(stopped).await;
        });
        Self {
            _stop: stop.drop_guard(),
            done,
        }
    }
}
