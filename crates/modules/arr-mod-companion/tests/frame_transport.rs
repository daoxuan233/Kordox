use std::{
    collections::HashSet,
    fs,
    future::Future,
    io::{self, Write},
    net::{Ipv4Addr, SocketAddr},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex, OnceLock, Weak},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use arr_kernel_api::companion::{
    CompanionTransport, FrameKind, FrameSink, PathTag, PipeId, PushOutcome, PushSender, PushTarget,
    RelayMailbox, TransportConfig, TransportErrorKind, CCP_FRAME_VERSION, CCP_MAX_FRAME_BYTES,
};
use arr_mod_companion::{FrameError, SystemKeepAwake, WebPushSender, WsTransport};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use futures_util::{SinkExt, StreamExt};
use hyper::StatusCode;
use ring::{
    aead, agreement, hkdf, hmac,
    rand::{SecureRandom, SystemRandom},
    signature::{
        EcdsaKeyPair, KeyPair, UnparsedPublicKey, ECDSA_P256_SHA256_FIXED,
        ECDSA_P256_SHA256_FIXED_SIGNING,
    },
};
use rustls::{
    pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName},
    ClientConfig, RootCertStore, ServerConfig,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{mpsc, Notify, Semaphore},
    time,
};
use tokio_rustls::{TlsAcceptor, TlsConnector};
use tokio_tungstenite::{
    accept_hdr_async, client_async, connect_async,
    tungstenite::{
        client::IntoClientRequest,
        handshake::server::{Request, Response},
        http::{header::SEC_WEBSOCKET_PROTOCOL, HeaderValue, Uri},
        protocol::{
            frame::{
                coding::{CloseCode, Data, OpCode},
                Frame,
            },
            CloseFrame,
        },
        Message,
    },
    MaybeTlsStream, WebSocketStream,
};

const REGISTER: &str = "kordox-relay-register";
const SUBPROTOCOL: &str = "kordox-relay.v1";
const WAIT: Duration = Duration::from_secs(12);

#[derive(Debug, PartialEq, Eq)]
enum Event {
    Open(PipeId, PathTag),
    Frame(PipeId, Vec<u8>),
    Close(PipeId),
}

struct RecordingSink {
    tx: mpsc::UnboundedSender<Event>,
    echo: Mutex<Option<Weak<WsTransport>>>,
    frame_gate: Mutex<Option<Arc<Semaphore>>>,
    frame_started: Notify,
}

#[async_trait::async_trait]
impl FrameSink for RecordingSink {
    async fn on_open(
        &self,
        pipe: PipeId,
        path: PathTag,
        local: Option<[u8; 32]>,
        remote: Option<[u8; 32]>,
    ) {
        assert_eq!((local, remote), (None, None));
        let _ = self.tx.send(Event::Open(pipe, path));
    }

    async fn on_frame(&self, pipe: PipeId, frame: Vec<u8>) {
        let gate = self.frame_gate.lock().unwrap().clone();
        if let Some(gate) = gate {
            self.frame_started.notify_one();
            gate.acquire().await.unwrap().forget();
        }
        let echo = self.echo.lock().unwrap().as_ref().and_then(Weak::upgrade);
        if let Some(transport) = echo {
            transport.send(pipe, frame.clone()).await.unwrap();
        }
        let _ = self.tx.send(Event::Frame(pipe, frame));
    }

    async fn on_close(&self, pipe: PipeId) {
        let _ = self.tx.send(Event::Close(pipe));
    }
}

fn harness() -> (
    Arc<WsTransport>,
    Arc<RecordingSink>,
    mpsc::UnboundedReceiver<Event>,
) {
    harness_with(|transport| transport)
}

fn harness_with(
    configure: impl FnOnce(WsTransport) -> WsTransport,
) -> (
    Arc<WsTransport>,
    Arc<RecordingSink>,
    mpsc::UnboundedReceiver<Event>,
) {
    let (tx, rx) = mpsc::unbounded_channel();
    let sink = Arc::new(RecordingSink {
        tx,
        echo: Mutex::new(None),
        frame_gate: Mutex::new(None),
        frame_started: Notify::new(),
    });
    (
        Arc::new(configure(WsTransport::new(sink.clone()))),
        sink,
        rx,
    )
}

async fn within<F: Future>(future: F) -> F::Output {
    time::timeout(WAIT, future)
        .await
        .expect("transport operation timed out")
}

async fn event(rx: &mut mpsc::UnboundedReceiver<Event>) -> Event {
    within(rx.recv()).await.expect("sink disconnected")
}

async fn opened(rx: &mut mpsc::UnboundedReceiver<Event>, path: PathTag) -> PipeId {
    match event(rx).await {
        Event::Open(id, actual) if actual == path => id,
        other => panic!("expected {path:?} open, got {other:?}"),
    }
}

async fn quiet(rx: &mut mpsc::UnboundedReceiver<Event>) {
    assert!(time::timeout(Duration::from_millis(100), rx.recv())
        .await
        .is_err());
}

fn frame(tag: u8) -> Vec<u8> {
    vec![CCP_FRAME_VERSION, FrameKind::NoiseTransport as u8, tag]
}

fn sized_frame(len: usize) -> Vec<u8> {
    let mut bytes = frame(0);
    bytes.resize(len, 0x7e);
    bytes
}

fn config(tailnet_wss: Option<String>, relay: Option<RelayMailbox>) -> TransportConfig {
    TransportConfig {
        listen_port: None,
        ice_lite: false,
        tailnet_wss,
        relay,
    }
}

fn loopback(port: u16) -> SocketAddr {
    (Ipv4Addr::LOCALHOST, port).into()
}

async fn listener() -> Arc<TcpListener> {
    Arc::new(TcpListener::bind(loopback(0)).await.unwrap())
}

fn tailnet_config() -> TransportConfig {
    config(Some(format!("ws://{}/ccp", loopback(0))), None)
}

type ClientSocket = WebSocketStream<MaybeTlsStream<TcpStream>>;
type ServerSocket = WebSocketStream<TcpStream>;

fn loopback_tls() -> (Arc<ServerConfig>, RootCertStore) {
    // Self-signed P-256 test identity (localhost and 127.0.0.1, 2024-2049).
    // This public test key is never used outside loopback fixtures.
    let cert = STANDARD
        .decode(concat!(
            "MIIBQjCB6aADAgECAgEBMAoGCCqGSM49BAMCMBQxEjAQBgNVBAMMCWxvY2FsaG9zdDAeFw0y",
            "NDAxMDEwMDAwMDBaFw00OTAxMDEwMDAwMDBaMBQxEjAQBgNVBAMMCWxvY2FsaG9zdDBZMBMG",
            "ByqGSM49AgEGCCqGSM49AwEHA0IABNvmcw4W9aKQapZUiN+J1TMnohwxtJoTlf2hNWcMqJoB",
            "9F6tUzWE7PU5q/Nhga7FvseLk9ReOeLB/gYZ+KtLKiajLDAqMBoGA1UdEQQTMBGCCWxvY2Fs",
            "aG9zdIcEfwAAATAMBgNVHRMBAf8EAjAAMAoGCCqGSM49BAMCA0gAMEUCIHaY9RgYjEgBcFyC",
            "QVK5QwMT7npukyMmQU6MiIC2+J58AiEAh8IyNGAZoZMqSTANEnte4Mw3tk0IlL7jw1b7kXrpqxo=",
        ))
        .unwrap();
    let key = STANDARD
        .decode(concat!(
            "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgU8CiKtqqZBsQLceSRCGtaVhM",
            "AFl84qDgp9sVgyWWA7yhRANCAATb5nMOFvWikGqWVIjfidUzJ6IcMbSaE5X9oTVnDKiaAfRe",
            "rVM1hOz1OavzYYGuxb7Hi5PUXjniwf4GGfirSyom",
        ))
        .unwrap();
    let cert = CertificateDer::from(cert);
    let mut roots = RootCertStore::empty();
    roots.add(cert.clone()).unwrap();
    let server =
        ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(
                vec![cert],
                PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key)),
            )
            .unwrap();
    (Arc::new(server), roots)
}

async fn tls_socket(
    addr: SocketAddr,
    roots: RootCertStore,
) -> tokio_rustls::client::TlsStream<TcpStream> {
    let config =
        ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_root_certificates(roots)
            .with_no_client_auth();
    let stream = within(TcpStream::connect(addr)).await.unwrap();
    within(TlsConnector::from(Arc::new(config)).connect(ServerName::from(addr.ip()), stream))
        .await
        .unwrap()
}

async fn tailnet_client(transport: &WsTransport) -> ClientSocket {
    let addr = transport.tailnet_addr().await.unwrap();
    within(connect_async(format!("ws://{addr}/ccp")))
        .await
        .unwrap()
        .0
}

#[tokio::test]
async fn shutdown_preserves_in_flight_writes_but_drops_queued_frames_and_new_peers() {
    let (transport, sink, mut rx) = harness();
    let gate = Arc::new(Semaphore::new(0));
    *sink.frame_gate.lock().unwrap() = Some(gate.clone());
    *sink.echo.lock().unwrap() = Some(Arc::downgrade(&transport));
    transport.apply(tailnet_config()).await.unwrap();
    let addr = transport.tailnet_addr().await.unwrap();
    let mut peer = tailnet_client(&transport).await;
    let id = opened(&mut rx, PathTag::Tailnet).await;
    let pending = TcpStream::connect(addr).await.unwrap();
    peer.send(Message::Binary(frame(1).into())).await.unwrap();
    within(sink.frame_started.notified()).await;
    peer.send(Message::Binary(frame(2).into())).await.unwrap();
    // The Pong proves that the second frame is queued behind the blocked callback.
    peer.send(Message::Ping(vec![1].into())).await.unwrap();
    assert!(matches!(
        within(peer.next()).await,
        Some(Ok(Message::Pong(_)))
    ));
    transport.begin_shutdown();
    transport.begin_shutdown();
    assert!(transport.tailnet_addr().await.is_none());
    assert!(transport.apply(tailnet_config()).await.is_err());
    assert!(within(client_async(format!("ws://{addr}/ccp"), pending))
        .await
        .is_err());
    assert!(within(TcpStream::connect(addr)).await.is_err());
    gate.add_permits(2);
    assert_eq!(event(&mut rx).await, Event::Frame(id, frame(1)));
    assert_eq!(
        within(peer.next()).await.unwrap().unwrap(),
        Message::Binary(frame(1).into())
    );
    quiet(&mut rx).await;
    within(transport.shutdown_wait()).await;
    assert_eq!(event(&mut rx).await, Event::Close(id));
    assert!(transport.send(id, frame(3)).await.is_err());
    within(transport.shutdown_wait()).await;
    quiet(&mut rx).await;
}

#[tokio::test]
async fn shutdown_keeps_relay_until_explicit_close_and_disables_reconnect() {
    let (transport, _, mut rx) = harness();
    let relay = listener().await;
    let cfg = config(None, Some(mailbox(relay.local_addr().unwrap())));
    let mock = mock_connection(relay.clone());
    transport.apply(cfg.clone()).await.unwrap();
    let (mut peer, _) = within(mock).await.unwrap();
    let id = opened(&mut rx, PathTag::Relay).await;
    transport.begin_shutdown();
    peer.send(Message::Binary(frame(1).into())).await.unwrap();
    transport.send(id, frame(2)).await.unwrap();
    assert_eq!(
        within(peer.next()).await.unwrap().unwrap(),
        Message::Binary(frame(2).into())
    );
    assert!(transport.status().await.relay_connected);
    quiet(&mut rx).await;
    transport.close(id).await;
    assert_eq!(event(&mut rx).await, Event::Close(id));
    advance_clock(Duration::from_secs(10)).await;
    assert!(time::timeout(Duration::from_millis(350), relay.accept())
        .await
        .is_err());
    assert!(transport.apply(cfg).await.is_err());
    transport.apply(config(None, None)).await.unwrap();
    within(transport.shutdown_wait()).await;
    assert!(!transport.status().await.relay_connected);
}

#[tokio::test]
async fn shutdown_cancels_staged_relay_admission_without_waiting_for_network_timeout() {
    let (transport, _, mut rx) = harness();
    let relay = listener().await;
    let cfg = config(None, Some(mailbox(relay.local_addr().unwrap())));
    let applying = tokio::spawn({
        let transport = transport.clone();
        async move { transport.apply(cfg).await }
    });
    let (_peer, _) = within(relay.accept()).await.unwrap();
    transport.begin_shutdown();
    time::timeout(Duration::from_secs(1), transport.shutdown_wait())
        .await
        .unwrap();
    assert!(applying.await.unwrap().is_err());
    quiet(&mut rx).await;
}

async fn advance_clock(delta: Duration) {
    // Do real TCP/TLS handshakes with time running; only jump timer deadlines.
    time::pause();
    time::advance(delta).await;
    time::resume();
}

#[tokio::test]
async fn tailnet_wss_round_trip() {
    let (server, roots) = loopback_tls();
    let (transport, _, mut rx) = harness_with(|transport| transport.with_tailnet_tls(server));
    transport
        .apply(config(Some(format!("wss://{}/ccp", loopback(0))), None))
        .await
        .unwrap();
    let addr = transport.tailnet_addr().await.unwrap();
    let stream = tls_socket(addr, roots).await;
    let (mut peer, _) = within(client_async(format!("wss://{addr}/ccp"), stream))
        .await
        .unwrap();
    let pipe = opened(&mut rx, PathTag::Tailnet).await;
    peer.send(Message::Binary(frame(1).into())).await.unwrap();
    assert_eq!(event(&mut rx).await, Event::Frame(pipe, frame(1)));
    within(transport.send(pipe, frame(2))).await.unwrap();
    assert_eq!(
        within(peer.next()).await.unwrap().unwrap(),
        Message::Binary(frame(2).into())
    );
}

#[tokio::test]
async fn silent_tailnet_peers_release_all_32_slots() {
    const SLOTS: usize = 32;
    let (transport, _, mut rx) = harness();
    transport.apply(tailnet_config()).await.unwrap();
    let mut peers = Vec::new();
    let mut occupied = HashSet::new();
    for _ in 0..SLOTS {
        peers.push(tailnet_client(&transport).await);
        assert!(occupied.insert(opened(&mut rx, PathTag::Tailnet).await));
    }
    let addr = transport.tailnet_addr().await.unwrap();
    // Start the handshake now, but only start its completion timeout after the clock jumps.
    let mut waiting = std::pin::pin!(connect_async(format!("ws://{addr}/ccp")));
    assert!(time::timeout(Duration::from_millis(100), &mut waiting)
        .await
        .is_err());

    advance_clock(Duration::from_secs(30)).await;
    for peer in &mut peers {
        // Reading the Ping only queues a Pong. Keep the socket open without polling it again.
        assert!(matches!(
            within(peer.next()).await,
            Some(Ok(Message::Ping(_)))
        ));
    }
    quiet(&mut rx).await;
    advance_clock(Duration::from_secs(5)).await;
    let (mut replacement, _) = within(waiting).await.unwrap();
    let mut replacement_id = None;
    for _ in 0..=SLOTS {
        match event(&mut rx).await {
            Event::Close(id) => assert!(occupied.remove(&id)),
            Event::Open(id, PathTag::Tailnet) => assert!(replacement_id.replace(id).is_none()),
            other => panic!("unexpected slot event: {other:?}"),
        }
    }
    assert!(occupied.is_empty());
    let id = replacement_id.unwrap();
    within(replacement.send(Message::Binary(frame(4).into())))
        .await
        .unwrap();
    assert_eq!(event(&mut rx).await, Event::Frame(id, frame(4)));
    within(transport.send(id, frame(5))).await.unwrap();
    assert_eq!(
        within(replacement.next()).await.unwrap().unwrap(),
        Message::Binary(frame(5).into())
    );

    // Keep the replacements open to verify all slots are reusable at once.
    let mut replacements = vec![replacement];
    for _ in 1..SLOTS {
        replacements.push(tailnet_client(&transport).await);
        opened(&mut rx, PathTag::Tailnet).await;
    }
}

async fn fragmented(peer: &mut ClientSocket, frame: &[u8], split: usize) {
    within(peer.send(Message::Frame(Frame::message(
        frame[..split].to_vec(),
        OpCode::Data(Data::Binary),
        false,
    ))))
    .await
    .unwrap();
    within(peer.send(Message::Frame(Frame::message(
        frame[split..].to_vec(),
        OpCode::Data(Data::Continue),
        true,
    ))))
    .await
    .unwrap();
}

#[tokio::test]
async fn websocket_messages_are_ccp_frames() {
    let (transport, sink, mut rx) = harness();
    let mut cfg = tailnet_config();
    cfg.ice_lite = true;
    cfg.listen_port = Some(0);
    let status = transport.apply(cfg).await.unwrap();
    assert_eq!(
        (status.udp_port, status.dtls_fp, status.relay_connected),
        (None, None, false)
    );

    let mut peer = tailnet_client(&transport).await;
    let pipe = opened(&mut rx, PathTag::Tailnet).await;
    *sink.echo.lock().unwrap() = Some(Arc::downgrade(&transport));
    let bytes = frame(9);
    fragmented(&mut peer, &bytes, 1).await;
    assert_eq!(event(&mut rx).await, Event::Frame(pipe, bytes.clone()));
    assert_eq!(
        within(peer.next()).await.unwrap().unwrap(),
        Message::Binary(bytes.into())
    );
    *sink.echo.lock().unwrap() = None;

    for tag in [8, 2, 5] {
        within(peer.send(Message::Binary(frame(tag).into())))
            .await
            .unwrap();
    }
    for tag in [8, 2, 5] {
        assert_eq!(event(&mut rx).await, Event::Frame(pipe, frame(tag)));
    }
    quiet(&mut rx).await;

    let max = sized_frame(CCP_MAX_FRAME_BYTES);
    fragmented(&mut peer, &max, CCP_MAX_FRAME_BYTES / 2).await;
    assert_eq!(event(&mut rx).await, Event::Frame(pipe, max.clone()));
    let oversize = sized_frame(CCP_MAX_FRAME_BYTES + 1);
    let err = transport.send(pipe, oversize.clone()).await.unwrap_err();
    assert_eq!(err.kind, TransportErrorKind::FrameRejected);
    within(transport.send(pipe, max.clone())).await.unwrap();
    assert_eq!(
        within(peer.next()).await.unwrap().unwrap(),
        Message::Binary(max.into())
    );

    fragmented(&mut peer, &oversize, CCP_MAX_FRAME_BYTES / 2).await;
    assert_eq!(event(&mut rx).await, Event::Close(pipe));
    assert_eq!(
        transport.send(pipe, frame(0)).await.unwrap_err().kind,
        TransportErrorKind::PipeClosed
    );
    transport.close(pipe).await;
    transport.close(pipe).await;
    quiet(&mut rx).await;

    for invalid in [
        Message::Text("not a binary frame".into()),
        Message::Binary(oversize.into()),
        Message::Binary(vec![CCP_FRAME_VERSION, 0x11].into()),
    ] {
        let mut peer = tailnet_client(&transport).await;
        let id = opened(&mut rx, PathTag::Tailnet).await;
        assert_ne!(id, pipe);
        within(peer.send(invalid)).await.unwrap();
        assert_eq!(event(&mut rx).await, Event::Close(id));
        quiet(&mut rx).await;
    }

    let _peer = tailnet_client(&transport).await;
    let id = opened(&mut rx, PathTag::Tailnet).await;
    transport.close(id).await;
    transport.close(id).await;
    assert_eq!(event(&mut rx).await, Event::Close(id));
    quiet(&mut rx).await;
}

#[tokio::test]
async fn apply_failure_leaves_existing_listener_and_pipe_live() {
    let (transport, _, mut rx) = harness();
    transport.apply(tailnet_config()).await.unwrap();
    let original = transport.tailnet_addr().await.unwrap();
    let mut peer = tailnet_client(&transport).await;
    let pipe = opened(&mut rx, PathTag::Tailnet).await;

    let occupied = listener().await;
    let err = transport
        .apply(config(
            Some(format!("ws://{}/ccp", occupied.local_addr().unwrap())),
            None,
        ))
        .await
        .unwrap_err();
    assert_eq!(err.kind, TransportErrorKind::Unavailable);

    let reject = listener().await;
    let offered = mailbox(reject.local_addr().unwrap());
    let rejected = tokio::spawn(async move {
        let (mut peer, _) = accept_mock_relay(&reject).await;
        peer.send(Message::Close(Some(CloseFrame {
            code: CloseCode::Library(4403),
            reason: "".into(),
        })))
        .await
        .unwrap();
    });
    let mut replacement = tailnet_config();
    replacement.tailnet_wss = Some("ws://localhost:0/alternate".into());
    replacement.relay = Some(offered);
    let err = transport.apply(replacement).await.unwrap_err();
    assert_eq!(err.kind, TransportErrorKind::Unavailable);
    within(rejected).await.unwrap();
    assert_eq!(transport.tailnet_addr().await, Some(original));
    assert!(!transport.status().await.relay_connected);
    within(peer.send(Message::Binary(frame(3).into())))
        .await
        .unwrap();
    assert_eq!(event(&mut rx).await, Event::Frame(pipe, frame(3)));
    let other = tailnet_client(&transport).await;
    let other_id = opened(&mut rx, PathTag::Tailnet).await;
    assert_ne!(pipe, other_id);
    drop(other);
}

#[tokio::test]
async fn relay_none_leaves_no_connection_or_reconnect() {
    let (transport, _, mut rx) = harness();
    let listener = listener().await;
    let off = config(None, None);
    assert!(!transport.apply(off.clone()).await.unwrap().relay_connected);
    assert!(time::timeout(Duration::from_millis(350), listener.accept())
        .await
        .is_err());

    let credentials = mailbox(listener.local_addr().unwrap());
    let accept = mock_connection(listener.clone());
    assert!(
        transport
            .apply(config(None, Some(credentials)))
            .await
            .unwrap()
            .relay_connected
    );
    let (_peer, _) = within(accept).await.unwrap();
    let pipe = opened(&mut rx, PathTag::Relay).await;
    assert!(!transport.apply(off).await.unwrap().relay_connected);
    assert_eq!(event(&mut rx).await, Event::Close(pipe));
    assert!(time::timeout(Duration::from_millis(800), listener.accept())
        .await
        .is_err());
}

fn random<const N: usize>() -> [u8; N] {
    let mut bytes = [0; N];
    SystemRandom::new().fill(&mut bytes).unwrap();
    bytes
}

fn minute() -> u64 {
    unix_seconds() / 60
}

fn unix_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

async fn apply_minute() -> u64 {
    // Avoid racing a wall-clock rollover between computing the test proof and
    // calling apply. The 4401 test controls that boundary explicitly.
    let left = 60 - unix_seconds() % 60;
    if left <= 5 {
        time::sleep(Duration::from_secs(left)).await;
    }
    minute()
}

fn proof(auth: &[u8; 32], role: &str, minute: u64) -> [u8; 32] {
    let message = [
        b"kordox-relay-v1\x1f".as_slice(),
        role.as_bytes(),
        b"\x1f",
        &minute.to_be_bytes(),
    ]
    .concat();
    hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, auth), &message)
        .as_ref()
        .try_into()
        .unwrap()
}

fn mailbox(addr: SocketAddr) -> RelayMailbox {
    mailbox_at(addr, minute())
}

fn mailbox_at(addr: SocketAddr, minute: u64) -> RelayMailbox {
    let registration = random();
    RelayMailbox {
        url: format!("ws://{addr}"),
        mailbox_id: URL_SAFE_NO_PAD.encode(random::<16>()),
        role_proof: proof(&registration, "gw", minute),
        registration,
    }
}

struct CapturedUpgrade {
    uri: Uri,
    registration: Vec<HeaderValue>,
}

impl CapturedUpgrade {
    fn assert_gateway(&self, mailbox: &RelayMailbox, expected_minute: u64) {
        assert_eq!(
            self.uri.path(),
            format!("/v1/mailbox/{}", mailbox.mailbox_id)
        );
        let query = self.uri.query().unwrap();
        let fields: Vec<_> = url::form_urlencoded::parse(query.as_bytes()).collect();
        assert_eq!(fields.len(), 3);
        assert!(fields
            .iter()
            .any(|(key, value)| key == "role" && value == "gw"));
        let sent_minute = fields
            .iter()
            .find_map(|(key, value)| (key == "minute").then(|| value.parse::<u64>().unwrap()));
        assert_eq!(sent_minute, Some(expected_minute));
        let expected_proof = URL_SAFE_NO_PAD.encode(mailbox.role_proof);
        assert!(fields
            .iter()
            .any(|(key, value)| key == "proof" && value == expected_proof.as_str()));
        assert_eq!(self.registration.len(), 1);
        let actual = self.registration[0].as_bytes();
        assert_eq!(actual.len(), 43);
        assert!(actual == URL_SAFE_NO_PAD.encode(mailbox.registration).as_bytes());
    }
}

async fn accept_mock_relay(listener: &TcpListener) -> (ServerSocket, CapturedUpgrade) {
    let (stream, _) = within(listener.accept()).await.unwrap();
    upgrade_mock_relay(stream).await
}

#[allow(clippy::result_large_err)]
async fn upgrade_mock_relay<S: AsyncRead + AsyncWrite + Unpin>(
    stream: S,
) -> (WebSocketStream<S>, CapturedUpgrade) {
    let mut captured = None;
    let peer = within(accept_hdr_async(
        stream,
        |req: &Request, mut response: Response| {
            assert_eq!(
                req.headers().get(SEC_WEBSOCKET_PROTOCOL).unwrap(),
                SUBPROTOCOL
            );
            response.headers_mut().insert(
                SEC_WEBSOCKET_PROTOCOL,
                HeaderValue::from_static(SUBPROTOCOL),
            );
            captured = Some(CapturedUpgrade {
                uri: req.uri().clone(),
                registration: req.headers().get_all(REGISTER).iter().cloned().collect(),
            });
            Ok(response)
        },
    ))
    .await
    .unwrap();
    (peer, captured.unwrap())
}

fn mock_connection(
    listener: Arc<TcpListener>,
) -> tokio::task::JoinHandle<(ServerSocket, CapturedUpgrade)> {
    tokio::spawn(async move {
        let (mut peer, captured) = accept_mock_relay(&listener).await;
        answer_admission(&mut peer).await;
        (peer, captured)
    })
}

async fn answer_admission<S: AsyncRead + AsyncWrite + Unpin>(peer: &mut WebSocketStream<S>) {
    assert!(matches!(
        within(peer.next()).await,
        Some(Ok(Message::Ping(_)))
    ));
    within(peer.flush()).await.unwrap();
}

#[tokio::test]
async fn relay_wss_backpressures_data_that_beats_admission_pong() {
    let (server, roots) = loopback_tls();
    let (transport, sink, mut rx) = harness_with(|transport| transport.with_relay_roots(roots));
    let gate = Arc::new(Semaphore::new(0));
    *sink.frame_gate.lock().unwrap() = Some(gate.clone());
    let listener = listener().await;
    let applied_minute = apply_minute().await;
    let addr = listener.local_addr().unwrap();
    let mut mailbox = mailbox_at(addr, applied_minute);
    mailbox.url = format!("wss://{addr}");
    let mock = tokio::spawn(async move {
        let (stream, _) = within(listener.accept()).await.unwrap();
        let stream = within(TlsAcceptor::from(server).accept(stream))
            .await
            .unwrap();
        let (mut peer, upgrade) = upgrade_mock_relay(stream).await;
        // Like the admitted relay's mailbox drain, data can be written before
        // the server reads the admission Ping. Exceed the 64-frame bound.
        for tag in 0..96 {
            within(peer.send(Message::Binary(frame(tag).into())))
                .await
                .unwrap();
        }
        answer_admission(&mut peer).await;
        (peer, upgrade)
    });

    assert!(
        transport
            .apply(config(None, Some(mailbox.clone())))
            .await
            .unwrap()
            .relay_connected
    );
    let id = opened(&mut rx, PathTag::Relay).await;
    let (mut peer, upgrade) = within(mock).await.unwrap();
    upgrade.assert_gateway(&mailbox, applied_minute);
    quiet(&mut rx).await;
    within(transport.send(id, frame(200))).await.unwrap();
    assert_eq!(
        within(peer.next()).await.unwrap().unwrap(),
        Message::Binary(frame(200).into())
    );
    advance_clock(Duration::from_secs(36)).await;
    gate.add_permits(96);
    for tag in 0..96 {
        assert_eq!(event(&mut rx).await, Event::Frame(id, frame(tag)));
    }
    assert!(transport.status().await.relay_connected);
    // After data establishes admission, malformed traffic follows the normal
    // close path rather than undoing the admitted frames.
    within(peer.send(Message::Text("invalid".into())))
        .await
        .unwrap();
    let Message::Close(Some(close)) = within(peer.next()).await.unwrap().unwrap() else {
        panic!("expected an unsupported-message close");
    };
    assert_eq!(close.code, CloseCode::Unsupported);
    assert_eq!(event(&mut rx).await, Event::Close(id));
}

#[tokio::test]
async fn relay_4401_falls_back_then_apply_refreshes_the_proof() {
    let (transport, _, mut rx) = harness();
    let relay = listener().await;
    let current = apply_minute().await;
    let mut mailbox = mailbox_at(relay.local_addr().unwrap(), current - 1);
    let mock = tokio::spawn({
        let relay = relay.clone();
        let mailbox = mailbox.clone();
        async move {
            let (mut peer, first) = accept_mock_relay(&relay).await;
            first.assert_gateway(&mailbox, current);
            within(peer.send(Message::Close(Some(CloseFrame {
                code: CloseCode::Library(4401),
                reason: "".into(),
            }))))
            .await
            .unwrap();
            let (mut peer, second) = accept_mock_relay(&relay).await;
            second.assert_gateway(&mailbox, current - 1);
            answer_admission(&mut peer).await;
            peer
        }
    });

    assert!(
        transport
            .apply(config(None, Some(mailbox.clone())))
            .await
            .unwrap()
            .relay_connected
    );
    let prior = opened(&mut rx, PathTag::Relay).await;
    drop(within(mock).await.unwrap());
    assert_eq!(event(&mut rx).await, Event::Close(prior));
    assert!(!transport.status().await.relay_connected);

    let refreshed_minute = minute();
    mailbox.role_proof = proof(&mailbox.registration, "gw", refreshed_minute);
    let mock = mock_connection(relay);
    transport
        .apply(config(None, Some(mailbox.clone())))
        .await
        .unwrap();
    let new = opened(&mut rx, PathTag::Relay).await;
    assert_ne!(new, prior);
    let (_peer, upgrade) = within(mock).await.unwrap();
    upgrade.assert_gateway(&mailbox, refreshed_minute);
    assert!(transport.status().await.relay_connected);
}

#[tokio::test]
async fn rejecting_relay_b_does_not_retire_relay_a() {
    let (transport, _, mut rx) = harness();
    let a = listener().await;
    let a_mailbox = mailbox(a.local_addr().unwrap());
    let accepted = mock_connection(a);
    transport
        .apply(config(None, Some(a_mailbox)))
        .await
        .unwrap();
    let pipe = opened(&mut rx, PathTag::Relay).await;
    let (mut old_peer, _) = within(accepted).await.unwrap();

    for (message, expected) in [
        (
            Message::Close(Some(CloseFrame {
                code: CloseCode::Library(4403),
                reason: "".into(),
            })),
            TransportErrorKind::Unavailable,
        ),
        (
            Message::Text("invalid before admission".into()),
            TransportErrorKind::FrameRejected,
        ),
    ] {
        let b = listener().await;
        let b_mailbox = mailbox(b.local_addr().unwrap());
        let rejected = tokio::spawn(async move {
            let (mut peer, _) = accept_mock_relay(&b).await;
            within(peer.send(message)).await.unwrap();
            // Keep B's socket alive until apply has processed the rejection.
            peer
        });
        let err = transport
            .apply(config(None, Some(b_mailbox)))
            .await
            .unwrap_err();
        assert_eq!(err.kind, expected);
        let _rejected_peer = within(rejected).await.unwrap();
        assert!(transport.status().await.relay_connected);
    }
    within(old_peer.send(Message::Binary(frame(1).into())))
        .await
        .unwrap();
    assert_eq!(event(&mut rx).await, Event::Frame(pipe, frame(1)));
    within(transport.send(pipe, frame(2))).await.unwrap();
    assert_eq!(
        within(old_peer.next()).await.unwrap().unwrap(),
        Message::Binary(frame(2).into())
    );
    quiet(&mut rx).await;
}

#[tokio::test]
async fn relay_disconnects_without_a_heartbeat_pong() {
    let (transport, _, mut rx) = harness();
    let relay = listener().await;
    let mailbox = mailbox(relay.local_addr().unwrap());
    let mock = mock_connection(relay);
    transport.apply(config(None, Some(mailbox))).await.unwrap();
    let id = opened(&mut rx, PathTag::Relay).await;
    let (mut peer, _) = within(mock).await.unwrap();

    advance_clock(Duration::from_secs(30)).await;
    assert!(matches!(
        within(peer.next()).await,
        Some(Ok(Message::Ping(_)))
    ));
    within(peer.flush()).await.unwrap();
    // Put a data frame behind the Pong so the callback proves it was read.
    within(peer.send(Message::Binary(frame(3).into())))
        .await
        .unwrap();
    assert_eq!(event(&mut rx).await, Event::Frame(id, frame(3)));
    advance_clock(Duration::from_secs(30)).await;
    assert!(matches!(
        within(peer.next()).await,
        Some(Ok(Message::Ping(_)))
    ));
    advance_clock(Duration::from_secs(5)).await;
    assert_eq!(event(&mut rx).await, Event::Close(id));
    assert!(!transport.status().await.relay_connected);
}

#[tokio::test]
async fn short_relay_admissions_do_not_reset_backoff() {
    let (transport, _, mut rx) = harness();
    let relay = listener().await;
    let mailbox = mailbox(relay.local_addr().unwrap());
    let first = mock_connection(relay.clone());
    transport.apply(config(None, Some(mailbox))).await.unwrap();
    let first_id = opened(&mut rx, PathTag::Relay).await;
    let (first_peer, _) = within(first).await.unwrap();

    let second = mock_connection(relay.clone());
    drop(first_peer);
    assert_eq!(event(&mut rx).await, Event::Close(first_id));
    let second_id = opened(&mut rx, PathTag::Relay).await;
    let (second_peer, _) = within(second).await.unwrap();

    let third = mock_connection(relay);
    let started = time::Instant::now();
    drop(second_peer);
    assert_eq!(event(&mut rx).await, Event::Close(second_id));
    opened(&mut rx, PathTag::Relay).await;
    let (_third_peer, _) = within(third).await.unwrap();
    assert!(started.elapsed() >= Duration::from_millis(500));
}

#[derive(Clone, Default)]
struct LogCapture(Arc<Mutex<Vec<u8>>>);

impl Write for LogCapture {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn assert_redacted(output: &[u8], value: &[u8]) {
    for needle in [
        value.to_vec(),
        format!("{value:?}").into_bytes(),
        hex::encode(value).into_bytes(),
        hex::encode_upper(value).into_bytes(),
        URL_SAFE_NO_PAD.encode(value).into_bytes(),
    ] {
        assert!(
            !output.windows(needle.len()).any(|window| window == needle),
            "credential leaked"
        );
    }
}

#[tokio::test]
async fn relay_upgrade_registration_path_order_and_redaction() {
    let logs = LogCapture::default();
    tracing_subscriber::fmt()
        .with_max_level(tracing::Level::TRACE)
        .without_time()
        .with_ansi(false)
        .with_writer({
            let logs = logs.clone();
            move || logs.clone()
        })
        .try_init()
        .expect("install TRACE capture for transport and dependency logs");

    let (transport, _, mut rx) = harness();
    transport.apply(tailnet_config()).await.unwrap();
    let _tailnet = tailnet_client(&transport).await;
    let tailnet_pipe = opened(&mut rx, PathTag::Tailnet).await;

    let relay = listener().await;
    let first_minute = apply_minute().await;
    let first = mailbox_at(relay.local_addr().unwrap(), first_minute);
    let accept = mock_connection(relay.clone());
    let status = transport
        .apply(config(None, Some(first.clone())))
        .await
        .unwrap();
    assert!(status.relay_connected);
    assert_eq!(event(&mut rx).await, Event::Close(tailnet_pipe));
    let first_pipe = opened(&mut rx, PathTag::Relay).await;
    assert_ne!(tailnet_pipe, first_pipe);
    let (peer, upgrade) = within(accept).await.unwrap();
    upgrade.assert_gateway(&first, first_minute);

    let accept = mock_connection(relay.clone());
    drop(peer);
    assert_eq!(event(&mut rx).await, Event::Close(first_pipe));
    let reconnected = opened(&mut rx, PathTag::Relay).await;
    assert_ne!(first_pipe, reconnected);
    let (_peer, upgrade) = within(accept).await.unwrap();
    upgrade.assert_gateway(&first, first_minute);

    let second_minute = apply_minute().await;
    let second = mailbox_at(relay.local_addr().unwrap(), second_minute);
    let accept = mock_connection(relay);
    let status = transport
        .apply(config(None, Some(second.clone())))
        .await
        .unwrap();
    assert_eq!(event(&mut rx).await, Event::Close(reconnected));
    let second_pipe = opened(&mut rx, PathTag::Relay).await;
    assert_ne!(reconnected, second_pipe);
    let (_peer, upgrade) = within(accept).await.unwrap();
    upgrade.assert_gateway(&second, second_minute);

    let moved = listener().await;
    let mut third = second.clone();
    third.url = format!("ws://{}", moved.local_addr().unwrap());
    let third_minute = apply_minute().await;
    third.role_proof = proof(&third.registration, "gw", third_minute);
    let accept = mock_connection(moved);
    transport
        .apply(config(None, Some(third.clone())))
        .await
        .unwrap();
    assert_eq!(event(&mut rx).await, Event::Close(second_pipe));
    let third_pipe = opened(&mut rx, PathTag::Relay).await;
    assert_ne!(second_pipe, third_pipe);
    let (_peer, upgrade) = within(accept).await.unwrap();
    upgrade.assert_gateway(&third, third_minute);

    let mut invalid = third.clone();
    invalid.url.push_str(&format!(
        "?proof={}",
        URL_SAFE_NO_PAD.encode(invalid.role_proof)
    ));
    let err = transport
        .apply(config(None, Some(invalid)))
        .await
        .unwrap_err();
    assert_eq!(err.kind, TransportErrorKind::ConfigInvalid);
    assert!(transport.status().await.relay_connected);

    let vapid =
        EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &SystemRandom::new())
            .unwrap();
    let push = WebPushSender::new(vapid.as_ref(), "mailto:notice@example.com").unwrap();
    let push_error = push
        .deliver(
            PushTarget {
                endpoint: "http://push.example.com".into(),
                auth: String::new(),
                p256dh: String::new(),
            },
            vec![],
            30,
        )
        .await
        .unwrap_err();
    assert_eq!(push_error.kind, TransportErrorKind::ConfigInvalid);
    let wake = SystemKeepAwake::default();
    let frame_error = FrameError::TooLarge;
    let debug = format!("{transport:?} {status:?} {first:?} {second:?} {third:?} {err:?} {err} {push:?} {wake:?} {frame_error:?}");
    assert_redacted(debug.as_bytes(), vapid.as_ref());
    let log_bytes = logs.0.lock().unwrap().clone();
    assert!(String::from_utf8_lossy(&log_bytes).contains("relay mailbox connected"));
    for mailbox in [&first, &second, &third] {
        for output in [
            debug.as_bytes(),
            log_bytes.as_slice(),
            err.detail.as_bytes(),
        ] {
            assert_redacted(output, &mailbox.registration);
            assert_redacted(output, &mailbox.role_proof);
        }
    }
    assert_redacted(&log_bytes, vapid.as_ref());
}

async fn capture_push(
    listener: &TcpListener,
    tls: Arc<ServerConfig>,
    status: StatusCode,
) -> (hyper::http::request::Parts, Vec<u8>) {
    let (stream, _) = within(listener.accept()).await.unwrap();
    let mut stream = within(TlsAcceptor::from(tls).accept(stream)).await.unwrap();
    within(async {
        // A single fixed-length request is sufficient for the capture fixture.
        // Do not enable Hyper's server feature just for the test.
        let mut raw_head = Vec::new();
        while !raw_head.ends_with(b"\r\n\r\n") {
            assert!(raw_head.len() < 4096);
            raw_head.push(stream.read_u8().await.unwrap());
        }
        let text = str::from_utf8(&raw_head)
            .unwrap()
            .strip_suffix("\r\n\r\n")
            .unwrap();
        let (line, fields) = text.split_once("\r\n").unwrap();
        let (method, uri) = line
            .strip_suffix(" HTTP/1.1")
            .unwrap()
            .split_once(' ')
            .unwrap();
        let mut request = hyper::Request::builder().method(method).uri(uri);
        for line in fields.split("\r\n") {
            let (name, value) = line.split_once(':').unwrap();
            request = request.header(name, value.trim());
        }
        let (head, ()) = request.body(()).unwrap().into_parts();
        let len: usize = head.headers["content-length"]
            .to_str()
            .unwrap()
            .parse()
            .unwrap();
        assert!(len <= 4096);
        let mut body = vec![0; len];
        stream.read_exact(&mut body).await.unwrap();
        let length = if status == StatusCode::NO_CONTENT {
            ""
        } else {
            "Content-Length: 0\r\n"
        };
        let response = format!(
            "HTTP/1.1 {} {}\r\n{length}Connection: close\r\n\r\n",
            status.as_u16(),
            status.canonical_reason().unwrap()
        );
        stream.write_all(response.as_bytes()).await.unwrap();
        stream.shutdown().await.unwrap();
        (head, body)
    })
    .await
}

fn push_subscription(
    endpoint: &str,
    auth: &[u8; 16],
) -> (PushTarget, agreement::EphemeralPrivateKey) {
    let receiver =
        agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &SystemRandom::new())
            .unwrap();
    let public = receiver.compute_public_key().unwrap();
    let target = PushTarget {
        endpoint: endpoint.into(),
        p256dh: URL_SAFE_NO_PAD.encode(public.as_ref()),
        auth: URL_SAFE_NO_PAD.encode(auth),
    };
    (target, receiver)
}

fn decrypt_push(body: &[u8], receiver: agreement::EphemeralPrivateKey, auth: &[u8; 16]) -> Vec<u8> {
    struct KeyLength(usize);
    impl hkdf::KeyType for KeyLength {
        fn len(&self) -> usize {
            self.0
        }
    }
    fn derive<const N: usize>(prk: &hkdf::Prk, info: &[u8]) -> [u8; N] {
        let mut bytes = [0; N];
        prk.expand(&[info], KeyLength(N))
            .unwrap()
            .fill(&mut bytes)
            .unwrap();
        bytes
    }

    assert_eq!(u32::from_be_bytes(body[16..20].try_into().unwrap()), 4096);
    assert_eq!(body[20], 65);
    let (sender, record) = body[21..].split_at(65);
    assert_eq!(sender[0], 4);
    let ua_public = receiver.compute_public_key().unwrap();
    let key_info = [b"WebPush: info\0".as_slice(), ua_public.as_ref(), sender].concat();
    let peer = agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, sender);
    let ikm: [u8; 32] = agreement::agree_ephemeral(receiver, &peer, |secret| {
        derive(
            &hkdf::Salt::new(hkdf::HKDF_SHA256, auth).extract(secret),
            &key_info,
        )
    })
    .unwrap();
    let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, &body[..16]).extract(&ikm);
    let key: [u8; 16] = derive(&prk, b"Content-Encoding: aes128gcm\0");
    let nonce = aead::Nonce::assume_unique_for_key(derive(&prk, b"Content-Encoding: nonce\0"));
    let key = aead::LessSafeKey::new(aead::UnboundKey::new(&aead::AES_128_GCM, &key).unwrap());
    let mut record = record.to_vec();
    let plaintext = key
        .open_in_place(nonce, aead::Aad::empty(), &mut record)
        .unwrap();
    let (delimiter, payload) = plaintext.split_last().unwrap();
    assert_eq!(*delimiter, 0x02);
    payload.to_vec()
}

fn assert_vapid(
    authorization: &str,
    endpoint: &url::Url,
    subject: &str,
    public: &[u8],
    started: u64,
) {
    let (jwt, sent_public) = authorization
        .strip_prefix("vapid t=")
        .unwrap()
        .split_once(", k=")
        .unwrap();
    let sent_public = URL_SAFE_NO_PAD.decode(sent_public).unwrap();
    assert_eq!(sent_public, public);
    let (signed, signature) = jwt.rsplit_once('.').unwrap();
    let signature = URL_SAFE_NO_PAD.decode(signature).unwrap();
    UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, sent_public)
        .verify(signed.as_bytes(), &signature)
        .unwrap();
    let (header, claims) = signed.split_once('.').unwrap();
    let json = |part| {
        serde_json::from_slice::<serde_json::Value>(&URL_SAFE_NO_PAD.decode(part).unwrap()).unwrap()
    };
    assert_eq!(json(header)["alg"], "ES256");
    let claims = json(claims);
    assert_eq!(claims["aud"], endpoint.origin().ascii_serialization());
    assert_eq!(claims["sub"], subject);
    let expiry = claims["exp"].as_u64().unwrap();
    assert!(expiry > unix_seconds());
    assert!(expiry <= started + 24 * 60 * 60);
}

#[tokio::test]
async fn web_push_round_trip_vapid_and_statuses() {
    use PushOutcome::{Delivered, Gone, Retry};

    const SUBJECT: &str = "mailto:notice@example.com";
    let rng = SystemRandom::new();
    let vapid = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
    let signing =
        EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, vapid.as_ref(), &rng).unwrap();
    let (tls, roots) = loopback_tls();
    let push = WebPushSender::new(vapid.as_ref(), SUBJECT)
        .unwrap()
        .with_roots(roots);
    let listener = listener().await;
    let endpoint = url::Url::parse(&format!(
        "https://{}/push/device?channel=local",
        listener.local_addr().unwrap()
    ))
    .unwrap();
    let payload: Vec<u8> = (0..64).collect();

    for (code, expected) in [
        (201, Ok(Delivered)),
        (204, Ok(Delivered)),
        (404, Ok(Gone)),
        (410, Ok(Gone)),
        (408, Ok(Retry)),
        (429, Ok(Retry)),
        (500, Ok(Retry)),
        (400, Err(TransportErrorKind::Unavailable)),
        (403, Err(TransportErrorKind::Unavailable)),
    ] {
        let status = StatusCode::from_u16(code).unwrap();
        let mock = tokio::spawn({
            let listener = listener.clone();
            let tls = tls.clone();
            async move { capture_push(&listener, tls, status).await }
        });
        let auth = random();
        let (target, receiver) = push_subscription(endpoint.as_str(), &auth);
        let started = unix_seconds();
        let outcome = push
            .deliver(target, payload.clone(), 30)
            .await
            .map_err(|err| err.kind);
        assert_eq!(outcome, expected, "push service status {code}");
        let (head, body) = within(mock).await.unwrap();
        assert_eq!(head.method, hyper::Method::POST);
        assert_eq!(
            head.uri.path_and_query().unwrap().as_str(),
            "/push/device?channel=local"
        );
        assert_eq!(head.headers["ttl"], "30");
        assert_eq!(head.headers["content-encoding"], "aes128gcm");
        assert_eq!(head.headers["content-type"], "application/octet-stream");
        assert_eq!(body.len(), 86 + payload.len() + 1 + 16);
        assert_eq!(decrypt_push(&body, receiver, &auth), payload);
        assert_vapid(
            head.headers["authorization"].to_str().unwrap(),
            &endpoint,
            SUBJECT,
            signing.public_key().as_ref(),
            started,
        );
    }
}

#[tokio::test]
async fn web_push_rejects_payload_and_subscription_boundaries_before_io() {
    let key = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &SystemRandom::new())
        .unwrap();
    let push = WebPushSender::new(key.as_ref(), "mailto:notice@example.com").unwrap();
    let listener = listener().await;
    let addr = listener.local_addr().unwrap();
    let (target, receiver) = push_subscription(&format!("https://{addr}/push"), &random());
    let uncompressed = receiver.compute_public_key().unwrap();
    let mut compressed = vec![2 | (uncompressed.as_ref()[64] & 1)];
    compressed.extend_from_slice(&uncompressed.as_ref()[1..33]);
    let mut bad_tag = uncompressed.as_ref().to_vec();
    bad_tag[0] = 0x03;

    assert_eq!(
        push.deliver(target.clone(), vec![0; 65], 30)
            .await
            .unwrap_err()
            .kind,
        TransportErrorKind::FrameRejected
    );
    for invalid in [
        PushTarget {
            endpoint: format!("http://{addr}/push"),
            ..target.clone()
        },
        PushTarget {
            p256dh: URL_SAFE_NO_PAD.encode(compressed),
            ..target.clone()
        },
        PushTarget {
            p256dh: URL_SAFE_NO_PAD.encode(bad_tag),
            ..target.clone()
        },
        PushTarget {
            auth: URL_SAFE_NO_PAD.encode([0; 15]),
            ..target.clone()
        },
        PushTarget {
            auth: URL_SAFE_NO_PAD.encode([0; 17]),
            ..target
        },
    ] {
        assert_eq!(
            push.deliver(invalid, vec![0; 64], 30)
                .await
                .unwrap_err()
                .kind,
            TransportErrorKind::ConfigInvalid
        );
    }
    assert!(time::timeout(Duration::from_millis(100), listener.accept())
        .await
        .is_err());
}

#[tokio::test]
async fn web_push_distinguishes_untrusted_tls_from_a_network_timeout() {
    let key = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &SystemRandom::new())
        .unwrap();
    let (tls, roots) = loopback_tls();
    let listener = listener().await;
    let addr = listener.local_addr().unwrap();
    let (target, _) = push_subscription(&format!("https://{addr}/push"), &random());
    let untrusted = WebPushSender::new(key.as_ref(), "mailto:notice@example.com")
        .unwrap()
        .with_roots(RootCertStore::empty());
    let mock = tokio::spawn({
        let listener = listener.clone();
        async move {
            let (stream, _) = within(listener.accept()).await.unwrap();
            assert!(within(TlsAcceptor::from(tls).accept(stream)).await.is_err());
        }
    });
    assert_eq!(
        untrusted
            .deliver(target.clone(), vec![], 30)
            .await
            .unwrap_err()
            .kind,
        TransportErrorKind::ConfigInvalid
    );
    within(mock).await.unwrap();

    let trusted = WebPushSender::new(key.as_ref(), "mailto:notice@example.com")
        .unwrap()
        .with_roots(roots);
    let delivery = tokio::spawn(async move { trusted.deliver(target, vec![], 30).await });
    let (_stalled_stream, _) = within(listener.accept()).await.unwrap();
    advance_clock(Duration::from_secs(5)).await;
    assert_eq!(within(delivery).await.unwrap().unwrap(), PushOutcome::Retry);
}

fn repo_root() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(3)
        .unwrap()
}

fn relay_binary() -> &'static Path {
    static BINARY: OnceLock<PathBuf> = OnceLock::new();
    BINARY.get_or_init(|| {
        let root = repo_root();
        let target = root.join("target/m2-b02-relay");
        let status = Command::new(env!("CARGO"))
            .arg("build")
            .arg("--manifest-path")
            .arg(root.join("relay/Cargo.toml"))
            .arg("--locked")
            .arg("--bin")
            .arg("kordox-relay")
            .arg("--target-dir")
            .arg(&target)
            .status()
            .expect("launch Cargo to build kordox-relay");
        assert!(
            status.success(),
            "the independent locked relay build must succeed"
        );
        let binary = target
            .join("debug")
            .join(format!("kordox-relay{}", std::env::consts::EXE_SUFFIX));
        assert!(
            binary.is_file(),
            "relay binary missing: {}",
            binary.display()
        );
        binary
    })
}

struct RelayProcess(Child);

impl RelayProcess {
    async fn start(addr: SocketAddr) -> Self {
        let mut child = Self(
            Command::new(relay_binary())
                .arg("--listen")
                .arg(addr.to_string())
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .expect("start kordox-relay"),
        );
        within(async {
            loop {
                assert!(
                    child.0.try_wait().unwrap().is_none(),
                    "relay exited before listening"
                );
                if TcpStream::connect(addr).await.is_ok() {
                    break;
                }
                time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await;
        child
    }
}

impl Drop for RelayProcess {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

// This independent client never uses the adapter and never adds the register header.
async fn raw_mailbox_client(mailbox: &RelayMailbox, role: &str) -> ClientSocket {
    let now = minute();
    let mut url = url::Url::parse(&format!(
        "{}/v1/mailbox/{}",
        mailbox.url, mailbox.mailbox_id
    ))
    .unwrap();
    url.query_pairs_mut()
        .append_pair("role", role)
        .append_pair("minute", &now.to_string())
        .append_pair(
            "proof",
            &URL_SAFE_NO_PAD.encode(proof(&mailbox.registration, role, now)),
        );
    let mut request = url
        .as_str()
        .into_client_request()
        .expect("construct raw WebSocket request");
    request.headers_mut().insert(
        SEC_WEBSOCKET_PROTOCOL,
        HeaderValue::from_static(SUBPROTOCOL),
    );
    assert!(!request.headers().contains_key(REGISTER));
    // Even this test-only client must not let tungstenite trace the raw request.
    use tracing::instrument::WithSubscriber;
    within(connect_async(request).with_subscriber(tracing::subscriber::NoSubscriber::new()))
        .await
        .unwrap_or_else(|_| panic!("raw relay upgrade failed"))
        .0
}

async fn relay_roundtrip(
    transport: &WsTransport,
    rx: &mut mpsc::UnboundedReceiver<Event>,
    mailbox: &RelayMailbox,
    pipe: PipeId,
    tag: u8,
) {
    let mut phone = raw_mailbox_client(mailbox, "dev").await;
    within(phone.send(Message::Binary(frame(tag).into())))
        .await
        .unwrap();
    assert_eq!(event(rx).await, Event::Frame(pipe, frame(tag)));
    within(transport.send(pipe, frame(tag + 1))).await.unwrap();
    assert_eq!(
        within(phone.next()).await.unwrap().unwrap(),
        Message::Binary(frame(tag + 1).into())
    );
}

#[tokio::test]
async fn real_relay_admits_gateway_again_after_process_restart() {
    let address = std::net::TcpListener::bind(loopback(0))
        .unwrap()
        .local_addr()
        .unwrap();
    let relay = RelayProcess::start(address).await;
    let (transport, _, mut rx) = harness();
    let credentials = mailbox(address);

    let mut control = raw_mailbox_client(&credentials, "gw").await;
    match within(control.next()).await {
        Some(Ok(Message::Close(Some(close)))) => assert_eq!(u16::from(close.code), 4404),
        _ => panic!("an unregistered gateway must receive close 4404"),
    }
    drop(control);

    let status = transport
        .apply(config(None, Some(credentials.clone())))
        .await
        .unwrap();
    assert!(status.relay_connected);
    let old_pipe = opened(&mut rx, PathTag::Relay).await;
    relay_roundtrip(&transport, &mut rx, &credentials, old_pipe, 1).await;

    drop(relay);
    assert_eq!(event(&mut rx).await, Event::Close(old_pipe));
    assert!(!transport.status().await.relay_connected);
    let _relay = RelayProcess::start(address).await;
    let new_pipe = opened(&mut rx, PathTag::Relay).await;
    assert_ne!(old_pipe, new_pipe);
    assert!(transport.status().await.relay_connected);
    relay_roundtrip(&transport, &mut rx, &credentials, new_pipe, 6).await;
}

#[derive(Clone, Copy)]
struct Token<'a> {
    text: &'a str,
    line: usize,
}

fn block_comment_len(input: &str) -> usize {
    let bytes = input.as_bytes();
    let mut depth = 0;
    let mut offset = 0;
    while offset + 1 < bytes.len() {
        match &bytes[offset..offset + 2] {
            b"/*" => {
                depth += 1;
                offset += 2;
            }
            b"*/" => {
                depth -= 1;
                offset += 2;
                if depth == 0 {
                    return offset;
                }
            }
            _ => offset += 1,
        }
    }
    input.len()
}

fn raw_string_len(input: &str) -> Option<usize> {
    let suffix = input
        .strip_prefix("br")
        .or_else(|| input.strip_prefix("cr"))
        .or_else(|| input.strip_prefix('r'))?;
    let hashes = suffix.bytes().take_while(|&b| b == b'#').count();
    let content = suffix.get(hashes..)?.strip_prefix('"')?;
    let marker = &suffix.as_bytes()[..hashes];
    let start = input.len() - content.len();
    for (offset, _) in content.match_indices('"') {
        let after = &content.as_bytes()[offset + 1..];
        if after.starts_with(marker) {
            return Some(start + offset + 1 + hashes);
        }
    }
    Some(input.len())
}

fn quoted_len(input: &str, quote: char) -> usize {
    let mut escaped = false;
    for (offset, ch) in input.char_indices().skip(1) {
        if !escaped && ch == quote {
            return offset + 1;
        }
        escaped = !escaped && ch == '\\';
    }
    input.len()
}

fn ident(ch: char) -> bool {
    ch == '_' || ch.is_alphanumeric()
}

fn tokens(mut source: &str) -> Vec<Token<'_>> {
    let mut line = 1;
    let mut tokens = Vec::new();
    while let Some(ch) = source.chars().next() {
        let mut emit = false;
        let len = if source.starts_with("//") {
            source.find('\n').unwrap_or(source.len())
        } else if source.starts_with("/*") {
            block_comment_len(source)
        } else if let Some(len) = raw_string_len(source) {
            len
        } else if ch == '"' {
            quoted_len(source, '"')
        } else if ch == '\'' && (source.starts_with("'\\") || source.chars().nth(2) == Some('\'')) {
            quoted_len(source, '\'')
        } else if ch.is_whitespace() {
            ch.len_utf8()
        } else {
            emit = true;
            let raw = source.strip_prefix("r#").filter(|s| s.starts_with(ident));
            if ident(ch) {
                let name = raw.unwrap_or(source);
                let len = name.find(|c| !ident(c)).unwrap_or(name.len());
                source.len() - name.len() + len
            } else if source.starts_with("::") || source.starts_with("->") {
                2
            } else {
                ch.len_utf8()
            }
        };
        let (part, rest) = source.split_at(len);
        if emit {
            tokens.push(Token {
                text: part.strip_prefix("r#").unwrap_or(part),
                line,
            });
        }
        line += part.bytes().filter(|&b| b == b'\n').count();
        source = rest;
    }
    tokens
}

fn at<'a>(tokens: &[Token<'a>], pos: usize) -> &'a str {
    tokens.get(pos).map_or("", |token| token.text)
}

fn after_angles(tokens: &[Token<'_>], pos: usize) -> Option<usize> {
    if at(tokens, pos) != "<" {
        return Some(pos);
    }
    let mut depth = 0;
    let mut groups = Vec::new();
    for (index, token) in tokens.iter().enumerate().skip(pos) {
        match token.text {
            "(" => groups.push(")"),
            "[" => groups.push("]"),
            "{" => groups.push("}"),
            part if groups.last() == Some(&part) => {
                groups.pop();
            }
            "<" if groups.is_empty() => depth += 1,
            ">" if groups.is_empty() => {
                depth -= 1;
                if depth == 0 {
                    return Some(index + 1);
                }
            }
            _ => {}
        }
    }
    None
}

fn implemented_trait<'a>(tokens: &[Token<'a>], pos: usize) -> Option<&'a str> {
    let mut pos = after_angles(tokens, pos)?;
    if at(tokens, pos) == "!" {
        pos += 1;
    }
    if at(tokens, pos) == "::" {
        pos += 1;
    }
    loop {
        let terminal = at(tokens, pos);
        if !terminal.starts_with(ident) {
            return None;
        }
        pos += 1;
        if at(tokens, pos) == "::" && at(tokens, pos + 1) == "<" {
            pos += 1;
        }
        pos = after_angles(tokens, pos)?;
        match at(tokens, pos) {
            "::" => pos += 1,
            "for" => return Some(terminal),
            _ => return None,
        }
    }
}

fn scan_sources(sources: &[(PathBuf, String)]) -> Vec<(&Path, usize)> {
    let lexed: Vec<_> = sources.iter().map(|(_, text)| tokens(text)).collect();
    let mut imports = Vec::new();
    for tokens in &lexed {
        for (index, _) in tokens
            .iter()
            .enumerate()
            .filter(|(_, token)| token.text == "use")
        {
            let tail = &tokens[index + 1..];
            let end = tail
                .iter()
                .position(|token| token.text == ";")
                .unwrap_or(tail.len());
            for item in tail[..end].windows(3) {
                if item[1].text == "as" {
                    imports.push((item[0].text, item[2].text));
                }
            }
        }
    }
    // Resolve renames to a fixed point, including grouped and qualified
    // re-exports. Treat ambiguous terminal names conservatively across files.
    let mut aliases = std::collections::BTreeSet::from(["FrameSink"]);
    loop {
        let before = aliases.len();
        for &(original, alias) in &imports {
            if aliases.contains(original) {
                aliases.insert(alias);
            }
        }
        if aliases.len() == before {
            break;
        }
    }

    let mut hits = Vec::new();
    for ((path, _), tokens) in sources.iter().zip(&lexed) {
        for (index, token) in tokens.iter().enumerate() {
            if token.text == "impl"
                && implemented_trait(tokens, index + 1).is_some_and(|name| aliases.contains(name))
            {
                hits.push((path.as_path(), token.line));
            }
        }
    }
    hits
}

fn rust_sources(dir: &Path, sources: &mut Vec<(PathBuf, String)>) {
    for entry in fs::read_dir(dir).unwrap() {
        let entry = entry.unwrap();
        let ty = entry.file_type().unwrap();
        let path = entry.path();
        if ty.is_dir() {
            rust_sources(&path, sources);
        } else if ty.is_file() && path.extension().is_some_and(|ext| ext == "rs") {
            let text = fs::read_to_string(&path).unwrap();
            sources.push((path, text));
        }
    }
}

#[test]
fn framesink_layer_scan() {
    let illegal = PathBuf::from("modules/example/src/lib.rs");
    for source in [
        "impl<T: Fn() -> u8>\n ::arr_kernel_api::companion::FrameSink\n for Forbidden<T> {}",
        "use arr_kernel_api::companion::FrameSink as Alias;\nimpl Alias for Forbidden {}",
        "pub use arr_kernel_api::{companion::{FrameSink as First}};\n\
         use crate::First as Second;\nimpl\n crate::Second\n for Forbidden {}",
    ] {
        let input = [(illegal.clone(), source.into())];
        assert_eq!(
            scan_sources(&input),
            [(
                illegal.as_path(),
                source
                    .lines()
                    .position(|line| line.starts_with("impl"))
                    .unwrap()
                    + 1
            )]
        );
    }
    let benign = r###"
        use arr_kernel_api::companion::FrameSink as Alias;
        /* nested /* impl Alias for OnlyComment {} */ comment */
        const TEXT: &str = r#"impl Alias for OnlyText {}"#;
        const CHAR: char = '}';
        fn borrow<'a>(sink: &'a dyn Alias) {}
        impl<T: Alias> SomeOtherTrait for T {}
    "###;
    assert!(scan_sources(&[(illegal, benign.into())]).is_empty());

    let mut sources = Vec::new();
    rust_sources(&repo_root().join("crates/modules"), &mut sources);
    let allowed = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/frame_transport.rs");
    let hits = scan_sources(&sources);
    let violations: Vec<_> = hits
        .iter()
        .filter(|(path, _)| *path != allowed.as_path())
        .collect();
    assert!(
        violations.is_empty(),
        "L3 FrameSink implementations: {violations:?}"
    );
    assert_eq!(
        hits.len(),
        1,
        "the only L3 implementation must be the integration test stub"
    );
}
