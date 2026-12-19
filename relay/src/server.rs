use crate::{
    frame::MAX_FRAME_SIZE,
    limits::{forwarded_source, MAX_HANDSHAKE, MAX_WRITE_BUFFER, READ_BUFFER, WRITE_BUFFER},
    mailbox::{Admission, Close, Peer, Session, Table},
    probe::SUBPROTOCOL,
    proof::Role,
    Cidr, Clock, MemoryBudget, Stats,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use futures_util::{SinkExt, StreamExt};
use std::{
    future::Future,
    io,
    net::IpAddr,
    pin::Pin,
    sync::{Arc, Mutex},
    task::{Context, Poll},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf},
    net::{TcpListener, TcpStream},
    task::JoinSet,
    time,
};
use tokio_tungstenite::{
    accept_hdr_async_with_config,
    tungstenite::{
        error::CapacityError,
        handshake::server::{ErrorResponse, Request, Response},
        http::{header::SEC_WEBSOCKET_PROTOCOL, HeaderValue, StatusCode, Uri},
        protocol::{frame::coding::CloseCode, CloseFrame, WebSocketConfig},
        Error, Message,
    },
    WebSocketStream,
};
use tracing::instrument::WithSubscriber;

const REGISTER: &str = "kordox-relay-register";
const IO_TIMEOUT: Duration = Duration::from_secs(10);
type Socket = WebSocketStream<HandshakeStream>;

#[derive(Clone)]
pub struct Config {
    pub max_mailboxes: usize,
    pub max_queued_bytes: usize,
    pub max_connections: Option<usize>,
    pub max_conns_per_ip: usize,
    pub admits_per_ip_per_min: usize,
    pub new_mailboxes_per_ip_per_min: usize,
    pub mailboxes_per_source: usize,
    pub idle_timeout_secs: usize,
    pub mailbox_frames_per_sec: usize,
    pub mailbox_bytes_per_sec: usize,
    pub trusted_proxies: Vec<Cidr>,
    pub max_conns_per_proxy: Option<usize>,
    pub stats_interval_secs: usize,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            max_mailboxes: 1_024,
            max_queued_bytes: 256 * 1024 * 1024,
            max_connections: None,
            max_conns_per_ip: 64,
            admits_per_ip_per_min: 600,
            new_mailboxes_per_ip_per_min: 60,
            mailboxes_per_source: 32,
            idle_timeout_secs: 600,
            mailbox_frames_per_sec: 400,
            mailbox_bytes_per_sec: 8 * 1024 * 1024,
            trusted_proxies: Vec::new(),
            max_conns_per_proxy: None,
            stats_interval_secs: 60,
        }
    }
}

impl Config {
    pub fn memory_budget(&self) -> Option<MemoryBudget> {
        MemoryBudget::calculate(self)
    }

    fn peer(&self, ip: IpAddr) -> Peer {
        let address = ip.into();
        if self
            .trusted_proxies
            .iter()
            .any(|cidr| cidr.contains(ip) || cidr.contains(ip.to_canonical()))
        {
            Peer::Proxy(address)
        } else {
            Peer::Direct(crate::limits::Source::Ip(address))
        }
    }
}

pub struct Relay;

impl Relay {
    pub async fn serve(listener: TcpListener, config: Config, clock: impl Clock) -> io::Result<()> {
        Self::serve_with_stats(listener, config, clock, Arc::new(Stats::default())).await
    }

    pub async fn serve_with_stats(
        listener: TcpListener,
        config: Config,
        clock: impl Clock,
        stats: Arc<Stats>,
    ) -> io::Result<()> {
        let budget = config.memory_budget().ok_or(io::ErrorKind::InvalidInput)?;
        let config = Arc::new(config);
        let state = Shared::new(config.clone(), budget, clock, stats);
        Self::serve_state(listener, config, state).await
    }

    pub(crate) async fn serve_state(
        listener: TcpListener,
        config: Arc<Config>,
        state: Arc<Shared>,
    ) -> io::Result<()> {
        let mut connections = JoinSet::new();
        let mut sweep = time::interval(Duration::from_secs(1));
        sweep.set_missed_tick_behavior(time::MissedTickBehavior::Skip);
        let mut retry = AcceptRetry::default();
        loop {
            while let Some(result) = connections.try_join_next() {
                report_task(result);
            }
            tokio::select! {
                stream = retry.accept(|| listener.accept()) => {
                    match stream {
                        Ok((stream, addr)) => {
                            retry = AcceptRetry::default();
                            let peer = config.peer(addr.ip());
                            if state.update(|table, _| table.begin_socket(peer)) {
                                let lease = Lease::new(state.clone(), peer);
                                connections.spawn(connection(stream, lease).with_current_subscriber());
                            }
                        }
                        Err(_) => {
                            retry.failed(&state);
                        }
                    }
                },
                _ = sweep.tick() => state.update(Table::sweep),
                Some(result) = connections.join_next() => {
                    report_task(result);
                }
            }
        }
    }
}

fn report_task(result: Result<(), tokio::task::JoinError>) {
    if result.is_err_and(|error| !error.is_cancelled()) {
        tracing::error!(failures = 1, "relay connection task failed");
    }
}

#[derive(Default)]
struct AcceptRetry {
    delay_ms: u64,
    next: Option<time::Instant>,
}

impl AcceptRetry {
    async fn accept<F: Future>(&self, accept: impl FnOnce() -> F) -> F::Output {
        if let Some(next) = self.next {
            time::sleep_until(next).await;
        }
        accept().await
    }

    fn failed(&mut self, state: &Shared) {
        state.update(|table, _| table.accept_error());
        self.delay_ms = (2 * self.delay_ms).clamp(10, 1_000);
        self.next = Some(time::Instant::now() + Duration::from_millis(self.delay_ms));
    }
}

pub(crate) struct Shared {
    table: Mutex<Table>,
    clock: Arc<dyn Clock>,
    idle: Duration,
}

impl Shared {
    pub(crate) fn new(
        config: Arc<Config>,
        budget: MemoryBudget,
        clock: impl Clock,
        stats: Arc<Stats>,
    ) -> Arc<Self> {
        Arc::new(Self {
            idle: Duration::from_secs(config.idle_timeout_secs as u64),
            table: Mutex::new(Table::new(config, budget, stats)),
            clock: Arc::new(clock),
        })
    }

    pub(crate) fn update<T>(&self, f: impl FnOnce(&mut Table, Duration) -> T) -> T {
        let mut table = self.table.lock().expect("mailbox table");
        let now = self.clock.elapsed();
        let result = f(&mut table, now);
        table.publish(now);
        result
    }
}

struct Lease {
    state: Arc<Shared>,
    peer: Peer,
    handshaking: bool,
    forwarded: Option<crate::limits::Source>,
    session: Option<Session>,
}

impl Lease {
    fn new(state: Arc<Shared>, peer: Peer) -> Self {
        Self {
            state,
            peer,
            handshaking: true,
            forwarded: None,
            session: None,
        }
    }

    fn end_handshake(&mut self, oversized: bool) {
        self.state.update(|table, _| table.end_handshake(oversized));
        self.handshaking = false;
    }

    fn close_session(&mut self, close: Option<Close>) -> Option<Close> {
        let session = self.session.take().expect("admitted session");
        self.state.update(|table, now| {
            let close = if table.disconnect(&session, now) {
                close
            } else {
                Some(Close::Replaced)
            };
            if let Some(code) = close {
                table.record_close(code);
            }
            close
        })
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        self.state.update(|table, now| {
            if self.handshaking {
                table.end_handshake(false);
            }
            if let Some(session) = &self.session {
                table.disconnect(session, now);
            }
            table.end_socket(self.peer, self.forwarded);
        });
    }
}

struct HandshakeStream {
    tcp: TcpStream,
    remaining: Option<usize>,
    oversized: Arc<std::sync::atomic::AtomicBool>,
}

impl AsyncRead for HandshakeStream {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        out: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        let Some(remaining) = this.remaining else {
            return Pin::new(&mut this.tcp).poll_read(cx, out);
        };
        if remaining == 0 {
            this.oversized
                .store(true, std::sync::atomic::Ordering::Relaxed);
            return Poll::Ready(Err(io::ErrorKind::InvalidData.into()));
        }
        let mut scratch = [0; 4096];
        let len = scratch.len().min(remaining).min(out.remaining());
        let mut bounded = ReadBuf::new(&mut scratch[..len]);
        std::task::ready!(Pin::new(&mut this.tcp).poll_read(cx, &mut bounded))?;
        out.put_slice(bounded.filled());
        this.remaining = Some(remaining - bounded.filled().len());
        Poll::Ready(Ok(()))
    }
}

impl AsyncWrite for HandshakeStream {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bytes: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.get_mut().tcp).poll_write(cx, bytes)
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().tcp).poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().tcp).poll_shutdown(cx)
    }
}

struct Upgrade {
    uri: Uri,
    registration: Vec<HeaderValue>,
    source: crate::limits::Source,
}

fn decode<const N: usize>(encoded: &str) -> Result<[u8; N], Close> {
    if encoded.len() != (N * 8).div_ceil(6) {
        return Err(Close::Malformed);
    }
    let mut output = [0; N];
    match URL_SAFE_NO_PAD.decode_slice(encoded, &mut output) {
        Ok(len) if len == N => Ok(output),
        _ => Err(Close::Malformed),
    }
}

impl Upgrade {
    fn admission(self) -> Result<Admission, Close> {
        let id = self
            .uri
            .path()
            .strip_prefix("/v1/mailbox/")
            .ok_or(Close::Malformed)?;
        let id = decode(id)?;
        let mut role = None;
        let mut minute = None;
        let mut proof = None;
        for pair in self.uri.query().ok_or(Close::Malformed)?.split('&') {
            let (name, value) = pair.split_once('=').ok_or(Close::Malformed)?;
            match name {
                "role" if role.is_none() => {
                    role = Some(match value {
                        "gw" => Role::Gw,
                        "dev" => Role::Dev,
                        _ => return Err(Close::Malformed),
                    })
                }
                "minute" if minute.is_none() && value.bytes().all(|byte| byte.is_ascii_digit()) => {
                    minute = Some(value.parse().map_err(|_| Close::Malformed)?);
                }
                "proof" if proof.is_none() => proof = Some(decode(value)?),
                _ => return Err(Close::Malformed),
            }
        }
        let role = role.ok_or(Close::Malformed)?;
        let registration = match self.registration.as_slice() {
            [] => None,
            [value] if role == Role::Gw => {
                Some(decode(value.to_str().map_err(|_| Close::Malformed)?)?)
            }
            _ => return Err(Close::Malformed),
        };
        Ok(Admission {
            id,
            role,
            registration,
            minute: minute.ok_or(Close::Malformed)?,
            proof: proof.ok_or(Close::Malformed)?,
        })
    }
}

// The callback error is the HTTP rejection required by tungstenite's API.
#[allow(clippy::result_large_err)]
async fn upgrade(stream: HandshakeStream, peer: Peer) -> Option<(Socket, Upgrade)> {
    let mut upgrade = None;
    let callback = |request: &Request, mut response: Response| {
        let matches = request
            .headers()
            .get_all(SEC_WEBSOCKET_PROTOCOL)
            .iter()
            .any(|value| {
                value
                    .as_bytes()
                    .split(|&byte| byte == b',')
                    .any(|part| part.trim_ascii() == SUBPROTOCOL.as_bytes())
            });
        if !matches {
            let mut rejection = ErrorResponse::new(None);
            *rejection.status_mut() = StatusCode::BAD_REQUEST;
            return Err(rejection);
        }
        response.headers_mut().insert(
            SEC_WEBSOCKET_PROTOCOL,
            HeaderValue::from_static(SUBPROTOCOL),
        );
        upgrade = Some(Upgrade {
            source: match peer {
                Peer::Direct(source) => source,
                Peer::Proxy(proxy) => forwarded_source(request.headers(), proxy),
            },
            uri: request.uri().clone(),
            registration: request
                .headers()
                .get_all(REGISTER)
                .iter()
                .cloned()
                .collect(),
        });
        Ok(response)
    };
    let config = WebSocketConfig::default()
        .read_buffer_size(READ_BUFFER)
        .write_buffer_size(WRITE_BUFFER)
        .max_write_buffer_size(MAX_WRITE_BUFFER)
        .max_message_size(Some(MAX_FRAME_SIZE))
        .max_frame_size(Some(MAX_FRAME_SIZE));
    let mut socket = time::timeout(
        IO_TIMEOUT,
        accept_hdr_async_with_config(stream, callback, Some(config)),
    )
    .await
    .ok()?
    .ok()?;
    socket.get_mut().remaining = None;
    Some((socket, upgrade?))
}

async fn connection(stream: TcpStream, mut lease: Lease) {
    let _ = stream.set_nodelay(true);
    let oversized = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let stream = HandshakeStream {
        tcp: stream,
        remaining: Some(MAX_HANDSHAKE),
        oversized: oversized.clone(),
    };
    let result = upgrade(stream, lease.peer).await;
    lease.end_handshake(oversized.load(std::sync::atomic::Ordering::Relaxed));
    let Some((mut socket, upgrade)) = result else {
        return;
    };
    let source = upgrade.source;
    let admitted = lease.state.update(|table, now| {
        let result = (|| {
            table.check_ledger()?;
            if matches!(lease.peer, Peer::Proxy(_)) {
                if !table.reserve_source(source) {
                    table.check_ledger()?;
                    return Err(Close::Conns);
                }
                lease.forwarded = Some(source);
            }
            table.admit(
                upgrade.admission()?,
                source,
                now,
                lease.state.clock.unix_minute(),
            )
        })();
        if let Err(code) = result {
            table.record_close(code);
        }
        result
    });
    match admitted {
        Ok(session) => {
            lease.session = Some(session);
            let result = pump(&mut socket, lease.session.as_ref().unwrap(), &lease.state).await;
            let code = lease.close_session(result.err());
            if code.is_some() || result == Ok(true) {
                finish(&mut socket, code).await;
            }
        }
        Err(code) => finish(&mut socket, Some(code)).await,
    }
}

async fn pump(socket: &mut Socket, session: &Session, state: &Shared) -> Result<bool, Close> {
    let mut active = state.clock.elapsed();
    loop {
        tokio::select! {
            _ = wait_idle(state, active) => return Err(Close::Idle),
            incoming = socket.next() => match incoming {
                Some(Ok(Message::Binary(bytes))) => {
                    active = check_activity(state, active)?;
                    state.update(|table, now| table.binary(session, bytes, now))?;
                }
                Some(Err(Error::Capacity(CapacityError::MessageTooLong { .. }))) => {
                    state.update(|table, _| table.check_ledger())?;
                    return Err(Close::TooLarge);
                }
                Some(Ok(Message::Text(_)) | Err(Error::Utf8(_) | Error::Protocol(_))) => {
                    state.update(|table, _| table.check_ledger())?;
                    return Err(Close::Malformed);
                }
                Some(Ok(Message::Ping(bytes) | Message::Pong(bytes))) => {
                    active = check_activity(state, active)?;
                    state.update(|table, now| table.traffic(session, bytes.len(), now))?;
                    if !write_with_deadline(state, active, socket.flush()).await? {
                        return Ok(false);
                    }
                }
                Some(Ok(Message::Close(_))) => return Ok(true),
                _ => return Ok(false),
            },
            _ = session.wake.notified() => {
                let pending = state.update(|table, now| {
                    let Some(frame) = table.pending(session, now)? else { return Ok(None); };
                    let len = frame.bytes.len();
                    // Even if accounting failed, each connection can hold only one send.
                    // Drain existing frames without debiting a failed charge on drop.
                    let inflight = table.begin_send(len).then(|| Inflight { state, len });
                    Ok(Some((frame, inflight)))
                })?;
                if let Some((frame, inflight)) = pending {
                    if !write_with_deadline(state, active, socket.send(Message::Binary(frame.bytes.clone()))).await? {
                        return Ok(false);
                    }
                    state.update(|table, _| table.delivered(session, &frame));
                    drop(frame);
                    drop(inflight);
                }
            }
        }
    }
}

struct Inflight<'a> {
    state: &'a Shared,
    len: usize,
}

impl Drop for Inflight<'_> {
    fn drop(&mut self) {
        self.state.update(|table, _| table.end_send(self.len));
    }
}

async fn wait_idle(state: &Shared, active: Duration) {
    loop {
        let remaining = state
            .idle
            .saturating_sub(state.clock.elapsed().saturating_sub(active));
        if remaining.is_zero() {
            return;
        }
        time::sleep(remaining.min(Duration::from_millis(250))).await;
    }
}

async fn write_with_deadline(
    state: &Shared,
    active: Duration,
    write: impl Future<Output = Result<(), Error>>,
) -> Result<bool, Close> {
    tokio::select! {
        _ = wait_idle(state, active) => Err(Close::Idle),
        written = time::timeout(IO_TIMEOUT, write) => Ok(matches!(written, Ok(Ok(())))),
    }
}

fn check_activity(state: &Shared, last: Duration) -> Result<Duration, Close> {
    let now = state.clock.elapsed();
    if now.saturating_sub(last) >= state.idle {
        Err(Close::Idle)
    } else {
        Ok(now)
    }
}

async fn finish(socket: &mut Socket, code: Option<Close>) {
    let _ = time::timeout(IO_TIMEOUT, async {
        if let Some(code) = code {
            let _ = socket
                .send(Message::Close(Some(CloseFrame {
                    code: CloseCode::from(code.code()),
                    reason: "".into(),
                })))
                .await;
        }
        let _ = socket.flush().await;
    })
    .await;
    if code.is_some() {
        // Discard a bounded amount of unread TCP data after sending FIN, so an
        // oversized frame still in flight does not reset away the close frame.
        let stream = socket.get_mut();
        let _ = time::timeout(Duration::from_millis(250), async {
            stream.shutdown().await?;
            let mut chunk = [0; 4096];
            let mut unread = stream.take(2 * MAX_FRAME_SIZE as u64);
            while unread.read(&mut chunk).await? != 0 {}
            Ok::<(), io::Error>(())
        })
        .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn accept_error_counts_and_retries_without_ending_the_loop() {
        let config = Arc::new(Config::default());
        let stats = Arc::new(Stats::default());
        let state = Shared::new(
            config.clone(),
            config.memory_budget().unwrap(),
            crate::SystemClock::default(),
            stats.clone(),
        );
        let mut retry = AcceptRetry::default();
        let result = retry
            .accept(|| {
                std::future::ready(io::Result::<u8>::Err(
                    io::ErrorKind::ConnectionAborted.into(),
                ))
            })
            .await;
        assert!(result.is_err());
        retry.failed(&state);
        let success = retry
            .accept(|| std::future::ready(Ok::<_, io::Error>(7)))
            .await
            .unwrap();
        assert_eq!(success, 7);
        for _ in 0..16 {
            retry.failed(&state);
        }
        assert_eq!(retry.delay_ms, 1_000);
        let s = stats.snapshot();
        assert_eq!((s.accept_errors, s.sockets, s.admitted), (17, 0, 0));
    }
}
