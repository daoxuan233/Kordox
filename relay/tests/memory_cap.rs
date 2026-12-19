#![forbid(unsafe_code)]

// Compile the same relay modules with cfg(test) for the virtual-clock round.
// Only this build can inspect per-mailbox frame counts; the subprocess below
// is the actual CLI binary and exposes only aggregate metrics.
#[path = "../src/limits.rs"]
mod limits;
#[path = "../src/mailbox.rs"]
mod mailbox;
#[path = "../src/probe.rs"]
mod probe;
#[path = "../src/proof.rs"]
pub mod proof;
#[path = "../src/server.rs"]
mod server;
#[path = "../src/stats.rs"]
mod stats;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use futures_util::{SinkExt, StreamExt};
pub use kordox_relay::{frame, Clock, SystemClock};
pub use limits::{Cidr, MemoryBudget};
pub use probe::probe;
use ring::hmac;
pub use server::{Config, Relay};
pub use stats::{Stats, StatsSnapshot};
use std::{
    collections::BTreeMap,
    io::{self, BufRead, BufReader},
    net::SocketAddr,
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpSocket, TcpStream},
    time::{sleep, timeout},
};
use tokio_tungstenite::{
    client_async,
    tungstenite::{client::IntoClientRequest, http::HeaderValue, Bytes, Message},
    WebSocketStream,
};

const FRAME: usize = 65_535;
const GLOBAL: usize = 16 * 16 * FRAME;
const WAIT: Duration = Duration::from_secs(5);
type Client = WebSocketStream<TcpStream>;

#[derive(Clone, Default)]
struct TestClock(Arc<AtomicU64>);
impl Clock for TestClock {
    fn elapsed(&self) -> Duration {
        Duration::from_secs(self.0.load(Ordering::Relaxed))
    }
    fn unix_minute(&self) -> u64 {
        100 + self.elapsed().as_secs() / 60
    }
}

struct Harness {
    addr: SocketAddr,
    clock: TestClock,
    stats: Arc<Stats>,
    state: Arc<server::Shared>,
    task: tokio::task::JoinHandle<io::Result<()>>,
}

impl Harness {
    async fn start(config: Config) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let config = Arc::new(config);
        let clock = TestClock::default();
        let stats = Arc::new(Stats::default());
        let state = server::Shared::new(
            config.clone(),
            config.memory_budget().unwrap(),
            clock.clone(),
            stats.clone(),
        );
        let task = tokio::spawn(Relay::serve_state(listener, config, state.clone()));
        Self {
            addr,
            clock,
            stats,
            state,
            task,
        }
    }

    fn advance(&self, secs: u64) {
        self.clock.0.fetch_add(secs, Ordering::Relaxed);
    }

    async fn until(
        &self,
        wait: Duration,
        condition: impl Fn(StatsSnapshot) -> bool,
    ) -> StatsSnapshot {
        timeout(wait, async {
            loop {
                let snap = self.stats.snapshot();
                if condition(snap) {
                    return snap;
                }
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("timed out: {}", self.stats.snapshot()))
    }

    fn conserved(&self) -> StatsSnapshot {
        let s = self.stats.snapshot();
        assert_eq!(s.enqueued, s.forwarded + s.dropped + s.queued_frames);
        assert!(!self.task.is_finished());
        s
    }
}
impl Drop for Harness {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn connect(addr: SocketAddr, minute: u64, id: u8, role: &str, slow: bool) -> Client {
    let key = [0x51; 32];
    let mut msg = format!("kordox-relay-v1\x1f{role}\x1f").into_bytes();
    msg.extend(minute.to_be_bytes());
    let proof = hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, &key), &msg);
    let mut req = format!(
        "ws://{addr}/v1/mailbox/{}?role={role}&minute={minute}&proof={}",
        B64.encode([id; 16]),
        B64.encode(proof.as_ref())
    )
    .into_client_request()
    .unwrap();
    req.headers_mut().insert(
        "sec-websocket-protocol",
        HeaderValue::from_static("kordox-relay.v1"),
    );
    if role == "gw" {
        req.headers_mut()
            .insert("kordox-relay-register", B64.encode(key).parse().unwrap());
    }
    let socket = TcpSocket::new_v4().unwrap();
    if slow {
        socket.set_recv_buffer_size(4_096).unwrap();
    }
    let tcp = socket.connect(addr).await.unwrap();
    tcp.set_nodelay(true).unwrap();
    let (ws, response) = timeout(WAIT, client_async(req, tcp))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(response.status().as_u16(), 101);
    ws
}

fn full_frame() -> Bytes {
    let mut frame = vec![0x53; FRAME];
    frame[..2].copy_from_slice(&[1, 32]);
    frame.into()
}

async fn send(ws: &mut Client, message: Message) {
    timeout(WAIT, ws.send(message)).await.unwrap().unwrap();
}

async fn read(ws: &mut Client) -> Message {
    timeout(WAIT, ws.next()).await.unwrap().unwrap().unwrap()
}

async fn fence(ws: &mut Client) {
    send(ws, Message::Ping(Bytes::new())).await;
    assert_eq!(read(ws).await, Message::Pong(Bytes::new()));
}

async fn close(ws: &mut Client, expected: u16) {
    let Message::Close(Some(frame)) = read(ws).await else {
        panic!("expected close {expected}");
    };
    assert_eq!(u16::from(frame.code), expected);
}

async fn disconnect(ws: &mut Client) {
    send(ws, Message::Close(None)).await;
    assert!(matches!(read(ws).await, Message::Close(_)));
}

async fn direction(addr: SocketAddr, minute: u64, id: u8) -> Client {
    let mut gw = connect(addr, minute, id, "gw", false).await;
    fence(&mut gw).await;
    if id.is_multiple_of(2) {
        gw
    } else {
        disconnect(&mut gw).await;
        let mut dev = connect(addr, minute, id, "dev", false).await;
        fence(&mut dev).await;
        dev
    }
}

async fn fill(ws: &mut Client, frames: usize) {
    let frame = full_frame();
    for _ in 0..frames {
        send(ws, Message::Binary(frame.clone())).await;
    }
    fence(ws).await;
}

fn capacity_config(m: usize, cap: usize) -> Config {
    Config {
        max_mailboxes: m,
        max_connections: Some(32),
        max_queued_bytes: cap,
        mailbox_frames_per_sec: 4_096,
        mailbox_bytes_per_sec: 64 * 1024 * 1024,
        ..Config::default()
    }
}

#[tokio::test]
async fn global_and_per_mailbox_caps_expire_and_reclaim() {
    for (m, per) in [(16, 16), (8, 64)] {
        let cap = m * per * FRAME;
        let config = capacity_config(m, cap);
        let budget = config.memory_budget().unwrap();
        let h = Harness::start(config).await;
        let mut senders = Vec::new();
        for id in 0..m {
            let mut sender = direction(h.addr, h.clock.unix_minute(), id as u8).await;
            // Absent destination slots keep the payload queued instead of in
            // kernel TCP buffers. Unread live destinations are tested below.
            fill(&mut sender, per).await;
            senders.push(sender);
            let counts = h.state.update(|t, _| t.mailbox_frame_counts());
            assert_eq!(counts, vec![per; id + 1]);
            assert_eq!(h.conserved().queued_frames, counts.iter().sum());
            if per == 16 {
                assert!(counts.iter().all(|&n| n + 1 < 64));
            }
        }
        let filled = h.conserved();
        assert_eq!(
            (filled.queued_bytes, filled.peak_queued_bytes),
            (cap, budget.queue_cap_bytes)
        );
        assert!(filled.queue_slots_to_gw > 0 && filled.queue_slots_to_dev > 0);
        assert!(
            (filled.peak_slots_to_gw + filled.peak_slots_to_dev) * size_of::<usize>()
                <= budget.queue_slots_cap_bytes
        );

        let rejected = if per == 16 { 1 } else { m };
        for sender in senders.iter_mut().take(rejected) {
            send(sender, Message::Binary(full_frame())).await;
            close(sender, 4429).await;
            let counts = h.state.update(|t, _| t.mailbox_frame_counts());
            assert_eq!(counts, vec![per; m]);
            if per == 16 {
                assert!(counts.iter().all(|&n| n + 1 < 64));
            }
            assert_eq!(h.conserved().queued_bytes, cap);
        }
        let s = h.conserved();
        let expected = if per == 16 {
            (1, 0, 0, 0)
        } else {
            (0, 8, 0, 0)
        };
        assert_eq!(
            (
                s.full_bytes,
                s.full_frames,
                s.full_mailboxes,
                s.rate_limited
            ),
            expected
        );

        for sender in senders.iter_mut().skip(rejected) {
            disconnect(sender).await;
        }
        h.until(WAIT, |s| s.connections == 0).await;
        h.advance(60);
        h.until(WAIT, |s| s.queued_bytes == 0).await;
        assert_eq!(h.conserved().dropped, m * per);
        h.advance(60);
        h.until(WAIT, |s| s.mailboxes == 0).await;
        assert_eq!(
            (
                h.conserved().queue_slots_to_gw,
                h.conserved().queue_slots_to_dev
            ),
            (0, 0)
        );
    }

    let h = Harness::start(capacity_config(8, 8 * 64 * FRAME)).await;
    let mut open = Vec::new();
    for i in 0..8 {
        open.push(direction(h.addr, h.clock.unix_minute(), i).await);
    }
    close(
        &mut connect(h.addr, h.clock.unix_minute(), 8, "gw", false).await,
        4429,
    )
    .await;
    let s = h.conserved();
    assert_eq!(
        (
            s.full_bytes,
            s.full_frames,
            s.full_mailboxes,
            s.rate_limited
        ),
        (0, 0, 1, 0)
    );
}

#[tokio::test]
async fn rate_rejection_is_not_a_full_queue() {
    let h = Harness::start(Config {
        mailbox_bytes_per_sec: FRAME,
        ..capacity_config(16, GLOBAL)
    })
    .await;
    let mut sender = connect(h.addr, h.clock.unix_minute(), 0, "gw", false).await;
    send(&mut sender, Message::Binary(full_frame())).await;
    send(&mut sender, Message::Binary(full_frame())).await;
    close(&mut sender, 4429).await;
    let s = h.conserved();
    assert_eq!(
        (
            s.rate_limited_mailbox,
            s.full_frames,
            s.full_bytes,
            s.full_mailboxes,
            s.queued_bytes
        ),
        (1, 0, 0, 0, FRAME)
    );
}

async fn no_http(mut tcp: TcpStream) {
    match timeout(WAIT, tcp.read_u8()).await.unwrap() {
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::UnexpectedEof | io::ErrorKind::ConnectionReset
            ) => {}
        other => panic!("expected TCP close, got {other:?}"),
    }
}

async fn half(addr: SocketAddr) -> TcpStream {
    let mut tcp = TcpStream::connect(addr).await.unwrap();
    tcp.write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\n")
        .await
        .unwrap();
    tcp
}

async fn build_backpressure(ws: &mut Client, max: usize) -> bool {
    let frame = full_frame();
    for _ in 0..max {
        send(ws, Message::Binary(frame.clone())).await;
        // A queued rejection may arrive before the Ping, or reset its write.
        let _ = timeout(WAIT, ws.send(Message::Ping(Bytes::new())))
            .await
            .unwrap();
        match read(ws).await {
            Message::Pong(_) => (),
            Message::Close(Some(close)) => {
                assert_eq!(u16::from(close.code), 4429);
                return true;
            }
            _ => panic!("expected a fence or backpressure close"),
        }
    }
    false
}

#[tokio::test]
async fn slow_receiver_and_half_handshakes_release_resources() {
    let config = Config {
        max_connections: Some(4),
        ..capacity_config(8, 8 * 64 * FRAME)
    };
    let budget = config.memory_budget().unwrap();
    let h = Harness::start(config).await;
    let mut gw = direction(h.addr, h.clock.unix_minute(), 0).await;
    let _slow = connect(h.addr, h.clock.unix_minute(), 0, "dev", true).await;
    fence(&mut gw).await;
    let halves = [half(h.addr).await, half(h.addr).await];
    h.until(WAIT, |s| s.handshakes == 2 && s.connections == 2)
        .await;
    no_http(TcpStream::connect(h.addr).await.unwrap()).await;
    assert_eq!(h.conserved().shed_global, 1);

    assert!(
        build_backpressure(&mut gw, 256).await,
        "failed to induce backpressure"
    );
    let s = h
        .until(WAIT, |s| s.inflight_bytes > 0 && s.connections == 1)
        .await;
    assert!(
        s.queued_bytes <= budget.queue_cap_bytes && s.inflight_bytes <= budget.inflight_cap_bytes
    );
    h.until(WAIT, |s| s.sockets == 3).await;
    let mut oversized = TcpStream::connect(h.addr).await.unwrap();
    let mut header = b"GET / HTTP/1.1\r\nHost: localhost\r\nX-Padding: ".to_vec();
    header.resize(budget.handshake_read_cap_bytes + 1, b'x');
    oversized.write_all(&header).await.unwrap();
    no_http(oversized).await;
    h.until(WAIT, |s| s.shed_handshake == 1).await;
    assert_eq!(h.conserved().shed_handshake, 1);

    // Both the HTTP read deadline and the stalled WebSocket write are real
    // I/O deadlines, independent of the injected mailbox clock.
    h.until(Duration::from_secs(12), |s| {
        s.sockets == 0 && s.handshakes == 0 && s.connections == 0 && s.inflight_bytes == 0
    })
    .await;
    drop(halves);
    h.conserved();
}

struct Process {
    child: Child,
    addr: SocketAddr,
    lines: tokio::sync::mpsc::UnboundedReceiver<String>,
    reader: Option<std::thread::JoinHandle<()>>,
}

impl Process {
    fn start() -> Self {
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = port.local_addr().unwrap();
        drop(port);
        let mut child = Command::new(env!("CARGO_BIN_EXE_kordox-relay"))
            .args([
                "--listen",
                &addr.to_string(),
                "--max-mailboxes",
                "16",
                "--max-connections",
                "32",
                "--max-queued-bytes",
                &GLOBAL.to_string(),
                "--mailbox-frames-per-sec",
                "4096",
                "--mailbox-bytes-per-sec",
                "67108864",
                "--stats-interval-secs",
                "1",
            ])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let stdout = child.stdout.take().unwrap();
        let (tx, lines) = tokio::sync::mpsc::unbounded_channel();
        let reader = std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                if tx.send(line.unwrap()).is_err() {
                    break;
                }
            }
        });
        Self {
            child,
            addr,
            lines,
            reader: Some(reader),
        }
    }

    async fn next(&mut self, marker: &str, predicate: impl Fn(&Fields) -> bool) -> Fields {
        timeout(WAIT, async {
            loop {
                let line = self.lines.recv().await.expect("relay output ended");
                if let Some((_, counts)) = line.split_once(marker) {
                    let fields: Fields = counts
                        .split_whitespace()
                        .map(|field| {
                            let (name, val) = field.split_once('=').unwrap();
                            (name.to_owned(), val.parse().unwrap())
                        })
                        .collect();
                    if predicate(&fields) {
                        return fields;
                    }
                }
            }
        })
        .await
        .expect("relay metrics checkpoint not observed")
    }

    async fn observe(&mut self, predicate: impl Fn(&Fields) -> bool) -> Fields {
        let addr = self.addr;
        let trigger = async move {
            loop {
                sleep(Duration::from_millis(1_050)).await;
                // This is also an event when the TCP budget is full (shed_global).
                let _ = kordox_relay::probe(addr).await;
            }
        };
        tokio::select! {
            s = self.next("relay stats ", predicate) => s,
            () = trigger => unreachable!(),
        }
    }

    fn sample(&self, checkpoint: &str) -> (usize, usize) {
        let (current, peak) = working_set(self.child.id());
        assert!(
            current > 0 && peak >= current,
            "empty or invalid OS memory sample"
        );
        println!(
            "rss checkpoint={checkpoint} working_set_bytes={current} peak_working_set_bytes={peak}"
        );
        (current, peak)
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
    }
}

type Fields = BTreeMap<String, usize>;

#[cfg(windows)]
fn working_set(pid: u32) -> (usize, usize) {
    let command = format!("$ErrorActionPreference='Stop'; $p=Get-Process -Id {pid}; Write-Output $p.WorkingSet64; Write-Output $p.PeakWorkingSet64");
    let result = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", &command])
        .output()
        .unwrap();
    assert!(result.status.success(), "Windows working-set query failed");
    let fields: Vec<usize> = std::str::from_utf8(&result.stdout)
        .unwrap()
        .split_whitespace()
        .map(|v| v.parse().unwrap())
        .collect();
    assert_eq!(fields.len(), 2);
    (fields[0], fields[1])
}

#[cfg(target_os = "linux")]
fn working_set(pid: u32) -> (usize, usize) {
    let status = std::fs::read_to_string(format!("/proc/{pid}/status")).unwrap();
    let field = |name| {
        status
            .lines()
            .find_map(|line| line.strip_prefix(name))
            .unwrap()
            .split_whitespace()
            .next()
            .unwrap()
            .parse::<usize>()
            .unwrap()
            * 1_024
    };
    (field("VmRSS:"), field("VmHWM:"))
}

#[cfg(not(any(windows, target_os = "linux")))]
fn working_set(_pid: u32) -> (usize, usize) {
    panic!("an OS peak RSS measurement is required on this host");
}

fn check_budget(fields: &Fields, s: &Fields, idle: usize, sample: (usize, usize)) {
    let base = fields["runtime_base_cap_bytes"];
    let cap = fields["memory_budget_bytes"];
    let (rss, peak) = sample;
    assert!(idle <= base && rss <= peak && peak <= cap);
    assert!(peak.saturating_sub(idle) <= cap - base);
    assert!(s["peak_queued_bytes"] <= fields["queue_cap_bytes"]);
    assert!(s["peak_inflight_bytes"] <= fields["inflight_cap_bytes"]);
    assert!(s["peak_sockets"] <= fields["max_connections"]);
    assert!(s["peak_connections"] <= s["peak_sockets"]);
    assert!(s["peak_handshakes"] <= s["peak_sockets"]);
    assert!(
        (s["peak_slots_to_gw"] + s["peak_slots_to_dev"]) * size_of::<usize>()
            <= fields["queue_slots_cap_bytes"]
    );
    assert_eq!(
        s["enqueued"],
        s["forwarded"] + s["dropped"] + s["queued_frames"]
    );
    println!("rss_counts connections={} sockets={} handshakes={} queued_bytes={} inflight_bytes={} peak_slots_to_gw={} peak_slots_to_dev={} peak_delta_bytes={}",
        s["connections"], s["sockets"], s["handshakes"], s["queued_bytes"], s["inflight_bytes"],
        s["peak_slots_to_gw"], s["peak_slots_to_dev"], peak.saturating_sub(idle));
}

#[tokio::test]
async fn isolated_relay_working_set_stays_inside_published_budget() {
    let started = Instant::now();
    {
        let mut slow = Process::start();
        let fields = slow.next("relay budget ", |_| true).await;
        let (idle, _) = slow.sample("slow_round_ready_idle");
        let minute = SystemClock::default().unix_minute();
        let mut gw = direction(slow.addr, minute, 0).await;
        let _unread = connect(slow.addr, minute, 0, "dev", true).await;
        assert!(build_backpressure(&mut gw, 256).await);
        let s = slow
            .observe(|s| s["inflight_bytes"] > 0 && s["full_frames"] == 1)
            .await;
        assert_eq!(
            (
                s["queued_frames"],
                s["mailboxes"],
                s["full_bytes"],
                s["rate_limited"]
            ),
            (64, 1, 0, 0)
        );
        check_budget(&fields, &s, idle, slow.sample("unread_receiver_only"));
    }

    let mut p = Process::start();
    let fields = p.next("relay budget ", |_| true).await;
    assert_eq!(fields["queue_cap_bytes"], GLOBAL);
    assert_eq!(fields["max_connections"], 32);
    assert_eq!(fields["inflight_cap_bytes"], 32 * FRAME);
    assert_eq!(
        fields["connections_cap_bytes"],
        32 * fields["per_conn_bytes"]
    );
    assert_eq!(
        fields["memory_budget_bytes"],
        [
            "runtime_base_cap_bytes",
            "queue_cap_bytes",
            "inflight_cap_bytes",
            "frame_alloc_cap_bytes",
            "queue_slots_cap_bytes",
            "connections_cap_bytes",
            "handshake_cap_bytes",
            "table_cap_bytes",
            "limiter_cap_bytes",
            "allocator_reserve_bytes",
        ]
        .into_iter()
        .map(|key| fields[key])
        .sum()
    );
    println!("rss_budget {fields:?}");
    let (idle, _) = p.sample("ready_idle");
    assert!(idle <= fields["runtime_base_cap_bytes"]);
    let mut halves = Vec::new();
    for _ in 0..32 {
        halves.push(half(p.addr).await);
    }
    let s = p.observe(|s| s["handshakes"] == 32).await;
    check_budget(&fields, &s, idle, p.sample("half_handshakes_only"));
    drop(halves);
    p.observe(|s| s["handshakes"] <= 1 && s["sockets"] <= 1)
        .await;

    let mut writers = Vec::new();
    for i in 0..16 {
        let mut writer = direction(p.addr, SystemClock::default().unix_minute(), i).await;
        fill(&mut writer, 16).await;
        writers.push(writer);
    }
    send(&mut writers[0], Message::Binary(full_frame())).await;
    close(&mut writers[0], 4429).await;
    let s = p
        .observe(|s| s["queued_bytes"] == GLOBAL && s["full_bytes"] == 1)
        .await;
    assert_eq!(
        (s["queued_frames"], s["full_frames"], s["rate_limited"]),
        (256, 0, 0)
    );
    assert_eq!((s["peak_slots_to_gw"], s["peak_slots_to_dev"]), (128, 128));
    check_budget(&fields, &s, idle, p.sample("global_full_queue"));

    let minute = SystemClock::default().unix_minute();
    let mut gw = connect(p.addr, minute, 0, "gw", false).await;
    fence(&mut gw).await;
    let _slow = connect(p.addr, minute, 0, "dev", true).await;
    assert!(
        build_backpressure(&mut gw, 256).await,
        "relay did not exhaust its byte budget"
    );
    let s = p
        .observe(|s| s["inflight_bytes"] > 0 && s["queued_frames"] >= 240)
        .await;
    check_budget(&fields, &s, idle, p.sample("unread_receiver"));
    let mut halves = Vec::new();
    for _ in 0..(32 - s["connections"]) {
        halves.push(half(p.addr).await);
    }
    let s = p
        .observe(|s| {
            s["sockets"] == 32
                && s["handshakes"] >= 16
                && s["inflight_bytes"] > 0
                && s["queued_frames"] >= 240
        })
        .await;
    check_budget(&fields, &s, idle, p.sample("combined_pressure"));
    assert!(s["peak_inflight_bytes"] >= FRAME && s["peak_handshakes"] == 32);
    println!("rss_round_elapsed_ms={}", started.elapsed().as_millis());
    assert!(started.elapsed() < Duration::from_secs(60));
}
