#![forbid(unsafe_code)]

use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use futures_util::{SinkExt, StreamExt};
use kordox_relay::{
    frame::{validate, FrameError, Kind},
    proof::{verify, Role},
    Clock, Config, Relay, Stats,
};
use ring::hmac;
use std::{
    net::SocketAddr,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio::{
    net::{TcpListener, TcpStream},
    time::timeout,
};
use tokio_tungstenite::{
    client_async,
    tungstenite::{
        client::IntoClientRequest,
        handshake::server::Request,
        http::{header::SEC_WEBSOCKET_PROTOCOL, HeaderValue, StatusCode},
        Error, Message,
    },
    WebSocketStream,
};

const SEED: u64 = 0x7e9d_72bc_3129_0bdf;
const AUTH: [u8; 32] = [27; 32];
const MINUTE: u64 = 77;
type Client = WebSocketStream<TcpStream>;

struct Random(u64);
impl Random {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }

    fn fill(&mut self, bytes: &mut [u8]) {
        for chunk in bytes.chunks_mut(8) {
            chunk.copy_from_slice(&self.next().to_le_bytes()[..chunk.len()]);
        }
    }
}

fn reference(bytes: &[u8]) -> Result<Kind, FrameError> {
    if bytes.len() >= 65_536 {
        return Err(FrameError::TooLarge);
    }
    match bytes {
        [] => Err(FrameError::Empty),
        [_] => Err(FrameError::Short),
        [1, 16, ..] => Ok(Kind::NoiseHandshake),
        [1, 32, ..] => Ok(Kind::NoiseTransport),
        [1, 48, ..] => Ok(Kind::Close),
        [1, ..] => Err(FrameError::UnknownKind),
        _ => Err(FrameError::BadVersion),
    }
}

#[test]
fn exhaustive_headers_and_seeded_byte_strings_agree_with_spec() {
    let mut bytes = vec![0; 65_537];
    for header in 0..=u16::MAX {
        bytes[..2].copy_from_slice(&header.to_be_bytes());
        for len in [0, 1, 2, 3, 65_535, 65_536, 65_537] {
            assert_eq!(
                validate(&bytes[..len]),
                reference(&bytes[..len]),
                "header={header} len={len}"
            );
        }
    }
    let mut rng = Random(SEED);
    for n in 0..100_000 {
        let draw = rng.next() as usize;
        let len = match draw & 31 {
            0 => 0,
            1 => 1,
            2..=4 => 2,
            5 => 3,
            6 => 65_534,
            7 => 65_535,
            8 => 65_536,
            9 => 65_537,
            _ => (draw >> 5) % 1024,
        };
        rng.fill(&mut bytes[..len]);
        assert_eq!(
            validate(&bytes[..len]),
            reference(&bytes[..len]),
            "seed={SEED:#x} case={n}"
        );
    }
}

fn tag(auth: &[u8; 32], role: &str, minute: u64) -> [u8; 32] {
    let mut msg = format!("kordox-relay-v1\x1f{role}\x1f").into_bytes();
    msg.extend(minute.to_be_bytes());
    hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, auth), &msg)
        .as_ref()
        .try_into()
        .unwrap()
}

#[test]
fn proof_is_valid_exactly_inside_the_minute_window_with_the_correct_tag() {
    let mut rng = Random(SEED);
    let mut cases = Vec::new();
    let boundary = [0, 1, u64::MAX - 1, u64::MAX];
    for m in boundary {
        cases.extend(boundary.map(|now| (m, now)));
    }
    for _ in 0..4_096 {
        let m = rng.next();
        cases.extend([
            (m, rng.next()),
            (m, m),
            (m, m.saturating_add(1)),
            (m, m.saturating_sub(2)),
        ]);
    }
    for (i, (m, now)) in cases.into_iter().enumerate() {
        let (role, name, other) = if i % 2 == 0 {
            (Role::Gw, "gw", Role::Dev)
        } else {
            (Role::Dev, "dev", Role::Gw)
        };
        let correct = tag(&AUTH, name, m);
        let inside = i128::from(m) - i128::from(now);
        assert_eq!(
            verify(&AUTH, role, m, now, &correct),
            (-1..=1).contains(&inside),
            "seed={SEED:#x} case={i}"
        );
        let mut flip = correct;
        flip[(i / 8) % 32] ^= 1 << (i % 8);
        assert!(!verify(&AUTH, role, m, m, &flip), "seed={SEED:#x} case={i}");
        assert!(!verify(&AUTH, other, m, m, &correct));
        assert!(!verify(&[28; 32], role, m, m, &correct));
    }
}

#[derive(Clone, Default)]
struct TestClock(Arc<AtomicU64>);
impl Clock for TestClock {
    fn elapsed(&self) -> Duration {
        Duration::from_secs(self.0.load(Ordering::Relaxed))
    }
    fn unix_minute(&self) -> u64 {
        MINUTE
    }
}

struct Server {
    addr: SocketAddr,
    clock: TestClock,
    stats: Arc<Stats>,
    task: tokio::task::JoinHandle<std::io::Result<()>>,
}
impl Server {
    async fn new(max_mailboxes: usize) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let clock = TestClock::default();
        let stats = Arc::new(Stats::default());
        let config = Config {
            max_mailboxes,
            admits_per_ip_per_min: 60_000,
            mailbox_frames_per_sec: 4_000,
            mailbox_bytes_per_sec: 64 * 1024 * 1024,
            ..Config::default()
        };
        let task = tokio::spawn(Relay::serve_with_stats(
            listener,
            config,
            clock.clone(),
            stats.clone(),
        ));
        Self {
            addr,
            clock,
            stats,
            task,
        }
    }

    fn request(&self, id: u8, role: &str) -> Request {
        let query = format!(
            "role={role}&minute={MINUTE}&proof={}",
            B64.encode(tag(&AUTH, role, MINUTE))
        );
        let path = format!("/v1/mailbox/{}?{query}", B64.encode([id; 16]));
        self.upgrade_request(&path, true, (role == "gw").then(|| B64.encode(AUTH)))
    }

    fn upgrade_request(&self, path: &str, protocol: bool, registration: Option<String>) -> Request {
        let mut req = format!("ws://{}{path}", self.addr)
            .into_client_request()
            .unwrap();
        if protocol {
            req.headers_mut().insert(
                SEC_WEBSOCKET_PROTOCOL,
                HeaderValue::from_static("kordox-relay.v1"),
            );
        }
        if let Some(reg) = registration {
            req.headers_mut()
                .insert("kordox-relay-register", reg.parse().unwrap());
        }
        req
    }

    fn step(&self) {
        self.clock.0.fetch_add(1, Ordering::Relaxed);
    }

    fn conserved(&self) {
        assert!(!self.task.is_finished());
        let s = self.stats.snapshot();
        assert_eq!(s.enqueued, s.forwarded + s.dropped + s.queued_frames);
    }
}
impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[allow(clippy::result_large_err)]
async fn connect(addr: SocketAddr, req: Request) -> Result<Client, Error> {
    timeout(Duration::from_secs(5), async {
        let tcp = TcpStream::connect(addr).await?;
        tcp.set_nodelay(true)?;
        client_async(req, tcp).await.map(|(ws, _)| ws)
    })
    .await
    .unwrap()
}

async fn read(ws: &mut Client) -> Message {
    timeout(Duration::from_secs(5), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap()
}

async fn open(server: &Server, id: u8, role: &str) -> Client {
    let mut ws = connect(server.addr, server.request(id, role))
        .await
        .unwrap();
    ws.send(Message::Ping(Vec::new().into())).await.unwrap();
    assert_eq!(read(&mut ws).await, Message::Pong(Vec::new().into()));
    ws
}

#[tokio::test]
async fn seeded_socket_frames_preserve_a_separate_mailbox() {
    let server = Server::new(16).await;
    let mut rng = Random(SEED);
    let mut sender = open(&server, 1, "gw").await;
    let mut receiver = open(&server, 1, "dev").await;
    let mut separate_send = open(&server, 2, "gw").await;
    let mut separate_receive = open(&server, 2, "dev").await;
    for i in 0..256 {
        server.step();
        let draw = rng.next() as usize;
        let len = [0, 1, 2, 3, 65_535, 65_536, draw % 4096, 12][i % 8];
        let mut bytes = vec![0; len];
        rng.fill(&mut bytes);
        if len >= 2 && i % 3 == 0 {
            bytes[..2].copy_from_slice(&[1, [16, 32, 48][draw % 3]]);
        }
        let expected = reference(&bytes);
        let message = Message::Binary(bytes.into());
        sender.send(message.clone()).await.unwrap();
        match expected {
            Ok(_) => assert_eq!(
                read(&mut receiver).await,
                message,
                "seed={SEED:#x} case={i}"
            ),
            Err(reason) => {
                let expected = match reason {
                    FrameError::TooLarge => 4413,
                    FrameError::Empty | FrameError::Short => 4400,
                    _ => 4415,
                };
                let Message::Close(Some(close)) = read(&mut sender).await else {
                    panic!("seed={SEED:#x} case={i}");
                };
                assert_eq!(u16::from(close.code), expected, "seed={SEED:#x} case={i}");
                sender = open(&server, 1, "gw").await;
            }
        }
        let unrelated = Message::Binary(vec![1, 32, i as u8].into());
        separate_send.send(unrelated.clone()).await.unwrap();
        assert_eq!(read(&mut separate_receive).await, unrelated);
    }
    server.conserved();
}

#[tokio::test]
async fn seeded_admission_requests_have_only_expected_outcomes() {
    let server = Server::new(1).await;
    let mut keeper = open(&server, 1, "gw").await;
    let mut rng = Random(SEED);
    for i in 0..2_000 {
        server.step();
        if i % 100 == 0 {
            keeper.send(Message::Ping(Vec::new().into())).await.unwrap();
            assert_eq!(read(&mut keeper).await, Message::Pong(Vec::new().into()));
        }
        let draw = rng.next();
        let text = B64.encode(draw.to_be_bytes());
        let generated = format!("/v1/mailbox/{text}?{text}={draw}&role=dev");
        let request = match i % 10 {
            0 => server.upgrade_request(&generated, false, None),
            1 => server.upgrade_request(&format!("/{text}"), true, None),
            2 => server.upgrade_request(&generated, true, Some(text)),
            3 => server.upgrade_request(
                &format!(
                    "/v1/mailbox/{}?role=dev&minute={draw}&proof={text}",
                    B64.encode([1; 16])
                ),
                true,
                None,
            ),
            4 => server.request(2, "dev"),
            5 => server.request(2, "gw"),
            6 | 7 => {
                let mut req = server.request(1, "gw");
                let registration = if i % 10 == 6 {
                    B64.encode([draw as u8 ^ 128; 32])
                } else {
                    text
                };
                req.headers_mut()
                    .insert("kordox-relay-register", registration.parse().unwrap());
                if i % 10 == 6 && req.headers()["kordox-relay-register"] == B64.encode(AUTH) {
                    req.headers_mut().insert(
                        "kordox-relay-register",
                        B64.encode([0; 32]).parse().unwrap(),
                    );
                }
                req
            }
            8 => server.upgrade_request(
                &format!(
                    "/v1/mailbox/{}?role=dev&minute={MINUTE}&proof={}",
                    B64.encode([1; 16]),
                    B64.encode(tag(&AUTH, "dev", draw | (1 << 63)))
                ),
                true,
                None,
            ),
            _ => server.upgrade_request(
                &format!(
                    "/v1/mailbox/{}?role=dev&minute={draw}&role=gw&proof={text}",
                    B64.encode([1; 16])
                ),
                true,
                None,
            ),
        };
        match connect(server.addr, request).await {
            Err(Error::Http(response)) => assert_eq!(
                response.status(),
                StatusCode::BAD_REQUEST,
                "seed={SEED:#x} case={i}"
            ),
            Ok(mut ws) => {
                let Message::Close(Some(close)) = read(&mut ws).await else {
                    panic!("seed={SEED:#x} case={i}");
                };
                let expected = [400, 4400, 4400, 4400, 4404, 4429, 4403, 4400, 4401, 4400][i % 10];
                assert_eq!(u16::from(close.code), expected, "seed={SEED:#x} case={i}");
            }
            Err(_) => panic!("unexpected transport outcome: seed={SEED:#x} case={i}"),
        }
    }
    let s = server.stats.snapshot();
    assert_eq!(s.admitted, 1);
    assert_eq!(
        s.rejected_4400 + s.rejected_4401 + s.rejected_4403 + s.rejected_4404 + s.full_mailboxes,
        1_800
    );
    server.conserved();
}
