#![forbid(unsafe_code)]

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use futures_util::{SinkExt, StreamExt};
use kordox_relay::{Clock, Config, Relay};
use ring::{
    hmac,
    rand::{SecureRandom, SystemRandom},
};
use std::{
    env, fs, io,
    net::SocketAddr,
    path::PathBuf,
    process::Command,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tokio::{
    net::{TcpListener, TcpStream},
    task::JoinHandle,
    time::timeout,
};
use tokio_tungstenite::{
    client_async,
    tungstenite::{
        client::IntoClientRequest,
        handshake::{client::Response, server::Request},
        http::{header::SEC_WEBSOCKET_PROTOCOL, HeaderValue, StatusCode},
        protocol::frame::{
            coding::{Data, OpCode},
            Frame,
        },
        Error, Message,
    },
    WebSocketStream,
};
use tracing::instrument::WithSubscriber;

const SUBPROTOCOL: &str = "kordox-relay.v1";
const REGISTER: &str = "kordox-relay-register";
const MINUTE: u64 = 29_500_000;
const WAIT: Duration = Duration::from_secs(5);
type Client = WebSocketStream<TcpStream>;

#[derive(Clone, Default)]
struct TestClock(Arc<AtomicU64>);

impl Clock for TestClock {
    fn elapsed(&self) -> Duration {
        Duration::from_secs(self.0.load(Ordering::Relaxed))
    }
    fn unix_minute(&self) -> u64 {
        MINUTE + self.elapsed().as_secs() / 60
    }
}

struct Harness {
    addr: SocketAddr,
    clock: TestClock,
    task: JoinHandle<io::Result<()>>,
    id: String,
    auth: [u8; 32],
}

impl Harness {
    async fn new(config: Config) -> Self {
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let clock = TestClock::default();
        let task =
            tokio::spawn(Relay::serve(listener, config, clock.clone()).with_current_subscriber());
        let mut auth = [0; 32];
        SystemRandom::new().fill(&mut auth).unwrap();
        Self {
            addr,
            clock,
            task,
            id: URL_SAFE_NO_PAD.encode([7; 16]),
            auth,
        }
    }

    fn advance(&self, seconds: u64) {
        self.clock.0.fetch_add(seconds, Ordering::Relaxed);
    }

    fn request(
        &self,
        role: &str,
        minute: u64,
        registration: Option<&[u8; 32]>,
        valid: bool,
    ) -> Request {
        let mut input = format!("kordox-relay-v1\x1f{role}\x1f").into_bytes();
        input.extend(minute.to_be_bytes());
        let tag = hmac::sign(
            &hmac::Key::new(hmac::HMAC_SHA256, registration.unwrap_or(&self.auth)),
            &input,
        );
        let mut tag = tag.as_ref().to_vec();
        if !valid {
            tag[0] ^= 1;
        }
        let proof = URL_SAFE_NO_PAD.encode(tag);
        let mut request = format!(
            "ws://{}/v1/mailbox/{}?role={role}&minute={minute}&proof={proof}",
            self.addr, self.id
        )
        .into_client_request()
        .unwrap();
        request.headers_mut().insert(
            SEC_WEBSOCKET_PROTOCOL,
            HeaderValue::from_static(SUBPROTOCOL),
        );
        if let Some(auth) = registration {
            request.headers_mut().insert(
                REGISTER,
                HeaderValue::from_str(&URL_SAFE_NO_PAD.encode(auth)).unwrap(),
            );
        }
        request
    }

    async fn gateway(&self) -> Client {
        online(self.request("gw", self.clock.unix_minute(), Some(&self.auth), true)).await
    }

    async fn device(&self) -> Client {
        online(self.request("dev", self.clock.unix_minute(), None, true)).await
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[allow(clippy::result_large_err)]
async fn connect(request: Request) -> Result<(Client, Response), Error> {
    timeout(WAIT, async {
        let endpoint = request
            .uri()
            .authority()
            .expect("test URI authority")
            .as_str();
        let stream = TcpStream::connect(endpoint).await?;
        client_async(request, stream).await
    })
    .await
    .expect("upgrade timed out")
}

async fn upgrade(request: Request) -> Client {
    let (client, response) = connect(request)
        .await
        .expect("expected HTTP 101 before WebSocket messages");
    assert_eq!(response.status(), StatusCode::SWITCHING_PROTOCOLS);
    assert_eq!(
        response
            .headers()
            .get_all(SEC_WEBSOCKET_PROTOCOL)
            .iter()
            .collect::<Vec<_>>(),
        [SUBPROTOCOL]
    );
    client
}

async fn online(request: Request) -> Client {
    let mut client = upgrade(request).await;
    fence(&mut client).await;
    client
}

async fn send(client: &mut Client, message: Message) {
    timeout(WAIT, client.send(message)).await.unwrap().unwrap();
}

async fn receive(client: &mut Client) -> Message {
    timeout(WAIT, client.next())
        .await
        .expect("message timed out")
        .expect("socket ended")
        .unwrap()
}

async fn fence(client: &mut Client) {
    send(client, Message::Ping(vec![1].into())).await;
    assert_eq!(receive(client).await, Message::Pong(vec![1].into()));
}

fn binary(data: impl Into<Vec<u8>>) -> Message {
    Message::Binary(data.into().into())
}

async fn closed(client: &mut Client, expected: u16) {
    match receive(client).await {
        Message::Close(Some(frame)) => assert_eq!(u16::from(frame.code), expected),
        other => panic!("expected Close({expected}), got {other:?}"),
    }
}

async fn rejected(request: Request, code: u16) {
    closed(&mut upgrade(request).await, code).await;
}

async fn sign_off(client: &mut Client) {
    send(client, Message::Close(None)).await;
    assert!(matches!(receive(client).await, Message::Close(_)));
}

async fn round_trip(gw: &mut Client, dev: &mut Client) {
    let forward = binary([1, 0x10, 0, 0xff]);
    let reverse = binary([1, 0x30, 0xff]); // Close body is opaque to the relay.
    send(gw, forward.clone()).await;
    assert_eq!(receive(dev).await, forward);
    send(dev, reverse.clone()).await;
    assert_eq!(receive(gw).await, reverse);
}

async fn admission_and_replacement() {
    let h = Harness::new(Config {
        max_mailboxes: 1,
        ..Config::default()
    })
    .await;
    rejected(h.request("dev", MINUTE, None, true), 4404).await;
    rejected(h.request("gw", MINUTE, Some(&h.auth), false), 4401).await;
    rejected(h.request("dev", MINUTE, None, true), 4404).await;
    for protocol in [None, Some("kordox-relay.v2"), Some("kordox-relay.v1-extra")] {
        let mut request = h.request("gw", MINUTE, Some(&h.auth), true);
        request.headers_mut().remove(SEC_WEBSOCKET_PROTOCOL);
        if let Some(protocol) = protocol {
            request
                .headers_mut()
                .insert(SEC_WEBSOCKET_PROTOCOL, HeaderValue::from_static(protocol));
        }
        match connect(request).await {
            Err(Error::Http(response)) => {
                assert_eq!(response.status(), StatusCode::BAD_REQUEST);
                assert!(!response.headers().contains_key(SEC_WEBSOCKET_PROTOCOL));
            }
            _ => panic!("expected HTTP 400 before WebSocket upgrade"),
        }
    }
    let mut request = h.request("gw", MINUTE, Some(&h.auth), true);
    request.headers_mut().insert(
        SEC_WEBSOCKET_PROTOCOL,
        HeaderValue::from_static("kordox-relay.v2,  kordox-relay.v1"),
    );
    request.headers_mut().append(
        SEC_WEBSOCKET_PROTOCOL,
        HeaderValue::from_static("kordox-relay.v3, kordox-relay.v1"),
    );
    let mut gw = online(request).await;
    let mut dev = h.device().await;
    round_trip(&mut gw, &mut dev).await;

    for delta in [-2, 2] {
        rejected(
            h.request("gw", MINUTE.checked_add_signed(delta).unwrap(), None, true),
            4401,
        )
        .await;
    }
    rejected(h.request("gw", MINUTE, None, false), 4401).await;
    let mut different = h.auth;
    different[0] ^= 1;
    rejected(h.request("gw", MINUTE, Some(&different), true), 4403).await;
    rejected(h.request("dev", MINUTE, Some(&h.auth), true), 4400).await;
    for suffix in ["=", "&minute=0"] {
        let mut malformed = h.request("gw", MINUTE, None, true);
        *malformed.uri_mut() = format!("{}{suffix}", malformed.uri()).parse().unwrap();
        rejected(malformed, 4400).await;
    }
    for (valid, invalid) in [("role=gw", "role=demo"), ("minute=29500000", "minute=+1")] {
        let mut malformed = h.request("gw", MINUTE, None, true);
        *malformed.uri_mut() = malformed
            .uri()
            .to_string()
            .replace(valid, invalid)
            .parse()
            .unwrap();
        rejected(malformed, 4400).await;
    }
    let mut malformed = h.request("gw", MINUTE, None, true);
    malformed.headers_mut().insert(
        REGISTER,
        HeaderValue::from_str(&format!("{}=", URL_SAFE_NO_PAD.encode(h.auth))).unwrap(),
    );
    rejected(malformed, 4400).await;
    for path in ["/malformed", "/v1/mailbox/invalid"] {
        let mut malformed = h.request("gw", MINUTE, None, true);
        *malformed.uri_mut() =
            format!("ws://{}{path}?{}", h.addr, malformed.uri().query().unwrap())
                .parse()
                .unwrap();
        rejected(malformed, 4400).await;
    }
    let mut new_box = h.request("gw", MINUTE, Some(&h.auth), true);
    let second_id = URL_SAFE_NO_PAD.encode([9; 16]);
    *new_box.uri_mut() = new_box
        .uri()
        .to_string()
        .replace(&h.id, &second_id)
        .parse()
        .unwrap();
    rejected(new_box, 4429).await;
    let mut missing = h.request("dev", MINUTE, None, true);
    *missing.uri_mut() = missing
        .uri()
        .to_string()
        .replace(&h.id, &second_id)
        .parse()
        .unwrap();
    rejected(missing, 4404).await;
    round_trip(&mut gw, &mut dev).await;
    for delta in [-1, 1] {
        let mut next =
            online(h.request("gw", MINUTE.checked_add_signed(delta).unwrap(), None, true)).await;
        closed(&mut gw, 4409).await;
        round_trip(&mut next, &mut dev).await;
        gw = next;
    }
}

async fn limits_expiry_and_reclaim() {
    let h = Harness::new(Config::default()).await;
    let mut gw = h.gateway().await;
    for value in 0..64 {
        send(&mut gw, binary([1, 0x20, value])).await;
    }
    fence(&mut gw).await;
    send(&mut gw, binary([1, 0x20, 64])).await;
    closed(&mut gw, 4429).await;
    h.advance(59);
    let mut gw = h.gateway().await;
    h.advance(1);
    for value in [65, 66] {
        send(&mut gw, binary([1, 0x20, value])).await;
    }
    fence(&mut gw).await;
    let mut dev = upgrade(h.request("dev", h.clock.unix_minute(), None, true)).await;
    for value in [65, 66] {
        assert_eq!(receive(&mut dev).await, binary([1, 0x20, value]));
    }
    fence(&mut dev).await;
    sign_off(&mut dev).await;
    sign_off(&mut gw).await;
    h.advance(59);
    let mut dev = h.device().await;
    sign_off(&mut dev).await;
    h.advance(60);
    rejected(h.request("dev", h.clock.unix_minute(), None, true), 4404).await;

    let h = Harness::new(Config {
        max_queued_bytes: 3,
        ..Config::default()
    })
    .await;
    let mut gw = h.gateway().await;
    send(&mut gw, binary([1, 0x20, 1])).await;
    fence(&mut gw).await;
    let mut second = h.request("gw", MINUTE, Some(&h.auth), true);
    *second.uri_mut() = second
        .uri()
        .to_string()
        .replace(&h.id, &URL_SAFE_NO_PAD.encode([9; 16]))
        .parse()
        .unwrap();
    let mut second = online(second).await;
    send(&mut second, binary([1, 0x20, 2])).await;
    closed(&mut second, 4429).await;
    sign_off(&mut gw).await;
    h.advance(119);
    let mut gw = online(h.request("gw", h.clock.unix_minute(), None, true)).await;
    sign_off(&mut gw).await;
    h.advance(60);
    rejected(h.request("dev", h.clock.unix_minute(), None, true), 4404).await;
}

async fn frame_limits_and_eviction() {
    let h = Harness::new(Config::default()).await;
    let mut gw = h.gateway().await;
    let mut dev = h.device().await;
    let mut max = vec![4; 65_535];
    max[..2].copy_from_slice(&[1, 0x20]);
    send(&mut gw, binary(max.clone())).await;
    assert_eq!(receive(&mut dev).await, binary(max.clone()));
    max.push(4);
    send(&mut gw, binary(max)).await;
    closed(&mut gw, 4413).await;

    let mut gw = h.gateway().await;
    for (opcode, final_frame) in [(Data::Binary, false), (Data::Continue, true)] {
        send(
            &mut gw,
            Message::Frame(Frame::message(
                vec![1; 40_000],
                OpCode::Data(opcode),
                final_frame,
            )),
        )
        .await;
    }
    closed(&mut gw, 4413).await;
    for bytes in [[2, 0x20], [1, 0x11]] {
        let mut gw = h.gateway().await;
        send(&mut gw, binary(bytes)).await;
        closed(&mut gw, 4415).await;
    }

    let mut gw = h.gateway().await;
    round_trip(&mut gw, &mut dev).await;
    send(&mut dev, Message::Text("demo-web opaque marker".into())).await;
    closed(&mut dev, 4400).await;
    for value in [9, 8, 7] {
        send(&mut gw, binary([1, 0x20, value])).await;
    }
    fence(&mut gw).await;
    let mut dev = upgrade(h.request("dev", MINUTE, None, true)).await;
    for value in [9, 8, 7] {
        assert_eq!(receive(&mut dev).await, binary([1, 0x20, value]));
    }
    round_trip(&mut gw, &mut dev).await;
}

struct TempDir(PathBuf);

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir(&self.0);
    }
}

#[derive(Clone, Default)]
struct Logs(Arc<Mutex<Vec<u8>>>);

impl io::Write for Logs {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[tokio::test]
async fn mailbox_cases() {
    const CHILD: &str = "KORDOX_RELAY_TEST_CHILD";
    if env::var_os(CHILD).is_none() {
        let mut suffix = [0; 16];
        SystemRandom::new().fill(&mut suffix).unwrap();
        let dir = TempDir(
            env::temp_dir().join(format!("kordox-relay-{}", URL_SAFE_NO_PAD.encode(suffix))),
        );
        fs::create_dir(&dir.0).unwrap();
        let result = Command::new(env::current_exe().unwrap())
            .args(["--exact", "mailbox_cases", "--nocapture"])
            .env(CHILD, "1")
            .current_dir(&dir.0)
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&result.stdout),
            String::from_utf8_lossy(&result.stderr)
        );
        assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 0);
        return;
    }
    let logs = Logs::default();
    let writer = logs.clone();
    let subscriber = tracing_subscriber::fmt()
        .without_time()
        .with_ansi(false)
        .with_writer(move || writer.clone())
        .finish();
    async {
        admission_and_replacement().await;
        limits_expiry_and_reclaim().await;
        frame_limits_and_eviction().await;
    }
    .with_subscriber(subscriber)
    .await;
    let bytes = logs.0.lock().unwrap();
    let text = std::str::from_utf8(&bytes).unwrap();
    assert!(
        text.contains("connections=") && text.contains("forwarded=") && text.contains("dropped=")
    );
    for private in [
        URL_SAFE_NO_PAD.encode([7; 16]),
        "127.0.0.1".into(),
        "demo-web opaque marker".into(),
    ] {
        assert!(!text.contains(&private));
    }
}

struct StatsHarness {
    wire: Harness,
    stats: Arc<kordox_relay::Stats>,
}

impl StatsHarness {
    async fn new(config: Config, bind: &str) -> Self {
        let listener = TcpListener::bind(bind).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let stats = Arc::new(kordox_relay::Stats::default());
        let clock = TestClock::default();
        let task = tokio::spawn(
            Relay::serve_with_stats(listener, config, clock.clone(), stats.clone())
                .with_current_subscriber(),
        );
        let mut auth = [0; 32];
        let mut id = [0; 16];
        let rng = SystemRandom::new();
        rng.fill(&mut auth).unwrap();
        rng.fill(&mut id).unwrap();
        Self {
            wire: Harness {
                addr,
                clock,
                task,
                id: URL_SAFE_NO_PAD.encode(id),
                auth,
            },
            stats,
        }
    }

    fn conserved(&self) -> kordox_relay::StatsSnapshot {
        let snap = self.stats.snapshot();
        assert_eq!(
            snap.enqueued,
            snap.forwarded + snap.dropped + snap.queued_frames
        );
        snap
    }
}

#[tokio::test]
async fn proof_window_and_same_minute_reconnections() {
    let h = StatsHarness::new(Config::default(), "127.0.0.1:0").await;
    let w = &h.wire;
    let mut gw = w.gateway().await;
    for minute in [MINUTE - 1, MINUTE, MINUTE + 1] {
        let mut dev = online(w.request("dev", minute, None, true)).await;
        round_trip(&mut gw, &mut dev).await;
        sign_off(&mut dev).await;
    }
    let repeated = w.request("dev", MINUTE, None, true);
    let mut dev = online(repeated.clone()).await;
    for minute in [MINUTE - 2, MINUTE + 2] {
        rejected(w.request("dev", minute, None, true), 4401).await;
        rejected(w.request("gw", minute, Some(&w.auth), true), 4401).await;
    }
    w.advance(60);
    rejected(w.request("dev", MINUTE - 1, None, true), 4401).await;
    round_trip(&mut gw, &mut dev).await;
    let mut replacement = online(repeated.clone()).await;
    closed(&mut dev, 4409).await;
    round_trip(&mut gw, &mut replacement).await;
    sign_off(&mut replacement).await;
    for n in 0..3 {
        send(&mut gw, binary([1, 0x20, n])).await;
    }
    fence(&mut gw).await;
    let mut reconnected = upgrade(repeated).await;
    for n in 0..3 {
        assert_eq!(receive(&mut reconnected).await, binary([1, 0x20, n]));
    }
    sign_off(&mut gw).await;
    sign_off(&mut reconnected).await;
    w.advance(61);
    rejected(w.request("dev", w.clock.unix_minute(), None, true), 4404).await;
    let _rebuilt = w.gateway().await;
    let snap = h.conserved();
    assert_eq!(
        (snap.rejected_4401, snap.rejected_4409, snap.reclaimed),
        (5, 1, 1)
    );
}

#[tokio::test]
async fn proof_window_residual_reuse_and_admission_burst() {
    let h = StatsHarness::new(
        Config {
            admits_per_ip_per_min: 3,
            ..Config::default()
        },
        "127.0.0.1:0",
    )
    .await;
    let w = &h.wire;
    let mut gw = w.gateway().await;
    let captured = w.request("dev", MINUTE, None, true);
    let mut dev = online(captured.clone()).await;
    let mut other = online(captured.clone()).await;
    closed(&mut dev, 4409).await;
    rejected(captured.clone(), 4429).await;
    assert_eq!(h.conserved().rate_limited_admit, 1);
    w.advance(120);
    rejected(captured, 4401).await;
    round_trip(&mut gw, &mut other).await;
    let snap = h.conserved();
    assert_eq!(
        (
            snap.rejected_4401,
            snap.rejected_4409,
            snap.rate_limited_admit
        ),
        (1, 1, 1)
    );
}

#[tokio::test]
async fn default_loopback_sixty_virtual_seconds_without_throttling() {
    let h = StatsHarness::new(Config::default(), "127.0.0.1:0").await;
    let w = &h.wire;
    let mut gw = w.gateway().await;
    let repeated = w.request("dev", MINUTE, None, true);
    let mut dev = online(repeated.clone()).await;
    let mut replacement = online(repeated.clone()).await;
    closed(&mut dev, 4409).await;
    sign_off(&mut replacement).await;
    let mut dev = online(repeated).await;
    for _ in 0..60 {
        for _ in 0..20 {
            round_trip(&mut gw, &mut dev).await;
        }
        w.advance(1);
    }
    fence(&mut gw).await;
    fence(&mut dev).await;
    let snap = h.conserved();
    assert_eq!((snap.admitted, snap.forwarded), (4, 2_400));
    assert_eq!((snap.rate_limited, snap.shed, snap.idle_closed), (0, 0, 0));
    println!("{snap}");
}

#[tokio::test]
async fn real_values_are_absent_from_logs_and_snapshots() {
    use std::io::BufRead;
    // Isolate tracing's process-wide callsite cache from concurrent relay tests.
    const CHILD: &str = "KORDOX_RELAY_LOG_TEST_CHILD";
    if env::var_os(CHILD).is_none() {
        let result = Command::new(env::current_exe().unwrap())
            .args(["--exact", "real_values_are_absent_from_logs_and_snapshots"])
            .env(CHILD, "1")
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&result.stdout),
            String::from_utf8_lossy(&result.stderr)
        );
        return;
    }
    let logs = Logs::default();
    let writer = logs.clone();
    let subscriber = tracing_subscriber::fmt()
        .without_time()
        .with_target(false)
        .with_ansi(false)
        .with_writer(move || writer.clone())
        .finish();
    let (private, snap) = async {
        let h = StatsHarness::new(
            Config {
                trusted_proxies: vec!["127.0.0.1/32".parse().unwrap(), "::1/128".parse().unwrap()],
                stats_interval_secs: 60,
                ..Config::default()
            },
            "127.0.0.1:0",
        )
        .await;
        let v6 = StatsHarness::new(Config::default(), "[::1]:0").await;
        let w = &h.wire;
        let mut private: Vec<String> = [
            "role=",
            "minute=",
            "proof=",
            "/v1/mailbox/",
            "127.0.0.1",
            "::1",
            "192.0.2.10",
            "2001:db8::10",
            "demo-web opaque marker",
        ]
        .into_iter()
        .map(str::to_owned)
        .collect();
        for w in [w, &v6.wire] {
            for raw in [URL_SAFE_NO_PAD.decode(&w.id).unwrap(), w.auth.to_vec()] {
                private.push(URL_SAFE_NO_PAD.encode(&raw));
                private.push(
                    raw.iter()
                        .map(|b| format!("{b:02x}"))
                        .collect::<Vec<_>>()
                        .concat(),
                );
            }
        }
        let mut remember = |mut request: Request, source: &'static str| {
            let query = request.uri().query().unwrap();
            private.push(query.to_owned());
            private.push(query.split("proof=").nth(1).unwrap().to_owned());
            request
                .headers_mut()
                .insert("x-forwarded-for", HeaderValue::from_static(source));
            request
        };
        let gateway = remember(w.request("gw", MINUTE, Some(&w.auth), true), "192.0.2.10");
        let device = remember(w.request("dev", MINUTE, None, true), "2001:db8::10");
        let bad = remember(w.request("dev", MINUTE, None, false), "2001:db8::10");
        let ipv6 = remember(
            v6.wire.request("gw", MINUTE, Some(&v6.wire.auth), true),
            "192.0.2.10",
        );
        let _ipv6 = online(ipv6).await;
        let mut gw = online(gateway).await;
        let mut dev = online(device.clone()).await;
        let marker = binary([b"\x01\x20".as_slice(), b"demo-web opaque marker"].concat());
        send(&mut gw, marker.clone()).await;
        assert_eq!(receive(&mut dev).await, marker);
        let mut replacement = online(device).await;
        closed(&mut dev, 4409).await;
        rejected(bad, 4401).await;
        sign_off(&mut replacement).await;
        for _ in 0..64 {
            send(&mut gw, marker.clone()).await;
        }
        send(&mut gw, marker).await;
        closed(&mut gw, 4429).await;
        w.advance(60);
        let _next = online(remember(
            w.request("gw", MINUTE + 1, Some(&w.auth), true),
            "192.0.2.10",
        ))
        .await;
        let snap = h.conserved();
        assert_eq!((snap.admitted, snap.forwarded, snap.dropped), (4, 1, 64));
        assert_eq!(
            (snap.rejected_4409, snap.rejected_4401, snap.full_frames),
            (1, 1, 1)
        );
        v6.conserved();
        (private, snap)
    }
    .with_subscriber(subscriber)
    .await;

    let output_log = String::from_utf8(logs.0.lock().unwrap().clone()).unwrap();
    let lines: Vec<_> = output_log
        .lines()
        .filter_map(|line| line.split_once("relay stats "))
        .collect();
    assert_eq!(lines.len(), 3); // One per service at tick zero, then one at tick 60.
    for (_, counts) in lines {
        assert_eq!(
            counts.split_whitespace().count(),
            snap.to_string().split_whitespace().count() - 2
        );
        for field in counts.split_whitespace() {
            let (name, value) = field.split_once('=').unwrap();
            assert!(name.bytes().all(|b| b == b'_' || b.is_ascii_alphanumeric()));
            value.parse::<usize>().unwrap();
        }
    }
    let exe = env!("CARGO_BIN_EXE_kordox-relay");
    let help = Command::new(exe).arg("--help").output().unwrap();
    assert!(help.status.success());
    let mut child = Command::new(exe)
        .args(["--listen", "127.0.0.1:0"])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let mut budget = String::new();
    let read = io::BufReader::new(child.stdout.take().unwrap()).read_line(&mut budget);
    child.kill().unwrap();
    let ended = child.wait_with_output().unwrap();
    assert!(read.unwrap() > 0 && budget.starts_with("relay budget "));
    let haystack = format!(
        "{output_log}\n{snap:?}\n{snap}\n{budget}{}{}{}",
        String::from_utf8_lossy(&help.stdout),
        String::from_utf8_lossy(&help.stderr),
        String::from_utf8_lossy(&ended.stderr)
    );
    for value in private {
        assert!(
            !haystack.contains(&value),
            "unexpected private value in output"
        );
    }
}
