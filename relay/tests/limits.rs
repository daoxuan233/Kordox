#![forbid(unsafe_code)]

use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use futures_util::{SinkExt, StreamExt};
use kordox_relay::{Clock, Config, Relay, Stats, StatsSnapshot};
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
    io::AsyncReadExt,
    net::{TcpListener, TcpStream},
    time::{sleep, timeout},
};
use tokio_tungstenite::{
    client_async,
    tungstenite::{client::IntoClientRequest, http::HeaderValue, Message},
    WebSocketStream,
};

const WAIT: Duration = Duration::from_secs(5);
const KEY: [u8; 32] = [0x51; 32];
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
    task: tokio::task::JoinHandle<std::io::Result<()>>,
}
impl Harness {
    async fn new(config: Config) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let clock = TestClock::default();
        let stats = Arc::new(Stats::default());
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

    async fn ws(&self, box_: u8, role: &str, hops: &[&str]) -> Client {
        self.ws_tag(box_, role, hops, &KEY).await
    }

    async fn ws_tag(&self, box_: u8, role: &str, hops: &[&str], proof_key: &[u8; 32]) -> Client {
        let id = B64.encode([box_; 16]);
        let minute = self.clock.unix_minute();
        let mut msg = format!("kordox-relay-v1\x1f{role}\x1f").into_bytes();
        msg.extend(minute.to_be_bytes());
        let proof = hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, proof_key), &msg);
        let mut req = format!(
            "ws://{}/v1/mailbox/{id}?role={role}&minute={minute}&proof={}",
            self.addr,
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
                .insert("kordox-relay-register", B64.encode(KEY).parse().unwrap());
        }
        for hop in hops {
            req.headers_mut()
                .append("x-forwarded-for", hop.parse().unwrap());
        }
        let tcp = TcpStream::connect(self.addr).await.unwrap();
        let (ws, response) = timeout(WAIT, client_async(req, tcp))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(response.status().as_u16(), 101);
        ws
    }

    async fn online(&self, box_: u8, role: &str, hops: &[&str]) -> Client {
        let mut ws = self.ws(box_, role, hops).await;
        ping(&mut ws).await;
        ws
    }

    fn advance(&self, secs: u64) {
        self.clock.0.fetch_add(secs, Ordering::Relaxed);
    }

    async fn wait(&self, condition: impl Fn(StatsSnapshot) -> bool) {
        timeout(WAIT, async {
            while !condition(self.stats.snapshot()) {
                sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
    }

    fn snap(&self) -> StatsSnapshot {
        let snap = self.stats.snapshot();
        assert_eq!(
            snap.enqueued,
            snap.forwarded + snap.dropped + snap.queued_frames
        );
        assert!(!self.task.is_finished());
        snap
    }

    async fn shed(&self) {
        let mut tcp = TcpStream::connect(self.addr).await.unwrap();
        let mut data = [0; 1];
        match timeout(WAIT, tcp.read(&mut data)).await.unwrap() {
            Ok(0) => {}
            Err(err) if err.kind() == std::io::ErrorKind::ConnectionReset => {}
            _ => panic!("a pre-HTTP rejection must not send an HTTP response"),
        }
    }
}
impl Drop for Harness {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn next(ws: &mut Client) -> Message {
    timeout(WAIT, ws.next()).await.unwrap().unwrap().unwrap()
}
async fn close(ws: &mut Client, expected: u16) {
    let Message::Close(Some(frame)) = next(ws).await else {
        panic!("expected close");
    };
    assert_eq!(u16::from(frame.code), expected);
}
async fn ping(ws: &mut Client) {
    ws.send(Message::Ping(vec![1].into())).await.unwrap();
    assert_eq!(next(ws).await, Message::Pong(vec![1].into()));
}
async fn disconnect(ws: &mut Client) {
    ws.send(Message::Close(None)).await.unwrap();
    assert!(matches!(next(ws).await, Message::Close(_)));
}
async fn round_trip(gw: &mut Client, dev: &mut Client) {
    let msg = Message::Binary(vec![1, 32, 1].into());
    gw.send(msg.clone()).await.unwrap();
    assert_eq!(next(dev).await, msg);
    dev.send(msg.clone()).await.unwrap();
    assert_eq!(next(gw).await, msg);
}

fn proxy_config() -> Config {
    Config {
        trusted_proxies: vec!["127.0.0.1/32".parse().unwrap()],
        ..Config::default()
    }
}

#[tokio::test]
async fn quota_is_owned_until_reclaimed_and_ip_groups_are_independent() {
    let h = Harness::new(Config {
        mailboxes_per_source: 1,
        ..proxy_config()
    })
    .await;
    let mut gw = h
        .online(1, "gw", &["192.0.2.20", "192.0.2.20, 192.0.2.10"])
        .await;
    close(&mut h.ws(2, "gw", &["192.0.2.10"]).await, 4429).await;
    let mut dev = h.online(1, "dev", &["192.0.2.10"]).await;
    round_trip(&mut gw, &mut dev).await;
    let _other = h.online(3, "gw", &["192.0.2.20"]).await;
    let _v6 = h.online(4, "gw", &["2001:db8:0:1::1"]).await;
    close(&mut h.ws(5, "gw", &["2001:db8:0:1::2"]).await, 4429).await;
    let _different = h.online(6, "gw", &["2001:db8:0:2::1"]).await;
    disconnect(&mut gw).await;
    disconnect(&mut dev).await;
    h.advance(59);
    close(&mut h.ws(2, "gw", &["192.0.2.10"]).await, 4429).await;
    h.advance(1);
    let _reused = h.online(2, "gw", &["192.0.2.10"]).await;
    assert_eq!(
        (
            h.snap().quota_mailboxes,
            h.snap().reclaimed,
            h.snap().full_mailboxes
        ),
        (3, 1, 0)
    );
}

#[tokio::test]
async fn untrusted_headers_are_ignored_and_bad_hops_share_fallback() {
    let h = Harness::new(Config {
        mailboxes_per_source: 1,
        trusted_proxies: vec!["192.0.2.0/24".parse().unwrap()],
        ..Config::default()
    })
    .await;
    let _gw = h.online(1, "gw", &["192.0.2.10"]).await;
    close(&mut h.ws(2, "gw", &["192.0.2.20"]).await, 4429).await;
    assert_eq!(h.snap().quota_mailboxes, 1);

    let h = Harness::new(Config {
        mailboxes_per_source: 1,
        ..proxy_config()
    })
    .await;
    let _fallback = h.online(1, "gw", &[]).await;
    for malformed in [
        "",
        "192.0.2.20,",
        "192.0.2.20:9000",
        "[2001:db8::20]:9000",
        "unknown",
    ] {
        close(&mut h.ws(2, "gw", &["192.0.2.20", malformed]).await, 4429).await;
    }
    let _forwarded = h.online(2, "gw", &["unknown, 192.0.2.20"]).await;
    let _explicit_proxy = h.online(3, "gw", &["127.0.0.1"]).await;
    assert_eq!(h.snap().quota_mailboxes, 5);
}

#[tokio::test]
async fn tcp_global_direct_and_proxy_budgets_reject_before_http() {
    for (config, expected) in [
        (
            Config {
                max_connections: Some(2),
                max_conns_per_ip: 5,
                ..Config::default()
            },
            (1, 0, 0),
        ),
        (
            Config {
                max_connections: Some(5),
                max_conns_per_ip: 2,
                ..Config::default()
            },
            (0, 1, 0),
        ),
        (
            Config {
                max_connections: Some(5),
                max_conns_per_ip: 1,
                max_conns_per_proxy: Some(2),
                ..proxy_config()
            },
            (0, 0, 1),
        ),
    ] {
        let h = Harness::new(config).await;
        let tcp = TcpStream::connect(h.addr).await.unwrap();
        let _second = TcpStream::connect(h.addr).await.unwrap();
        h.wait(|s| s.handshakes == 2).await;
        h.shed().await;
        let s = h.snap();
        assert_eq!((s.shed_global, s.shed_source, s.shed_proxy), expected);
        assert_eq!(s.sockets, 2);
        drop(tcp);
        h.wait(|s| s.handshakes == 1).await;
        let _again = TcpStream::connect(h.addr).await.unwrap();
        h.wait(|s| s.handshakes == 2).await;
    }
    let h = Harness::new(Config {
        max_connections: Some(5),
        max_conns_per_proxy: Some(4),
        max_conns_per_ip: 1,
        ..proxy_config()
    })
    .await;
    let _first = h.online(1, "gw", &["192.0.2.10"]).await;
    let _different = h.online(2, "gw", &["192.0.2.20"]).await;
    close(&mut h.ws(3, "gw", &["192.0.2.10"]).await, 4429).await;
    assert_eq!((h.snap().rate_limited_conns, h.snap().shed), (1, 0));
}

#[tokio::test]
async fn admission_is_limited_before_proof_and_creation_refills_separately() {
    let h = Harness::new(Config {
        admits_per_ip_per_min: 2,
        ..Config::default()
    })
    .await;
    let _gw = h.online(1, "gw", &[]).await;
    close(&mut h.ws_tag(1, "dev", &[], &[0; 32]).await, 4401).await;
    close(&mut h.ws_tag(1, "dev", &[], &[0; 32]).await, 4429).await;
    h.advance(30);
    let _dev = h.online(1, "dev", &[]).await;
    assert_eq!(
        (h.snap().rate_limited_admit, h.snap().rejected_4401),
        (1, 1)
    );

    let h = Harness::new(Config {
        new_mailboxes_per_ip_per_min: 1,
        ..Config::default()
    })
    .await;
    let _first = h.online(1, "gw", &[]).await;
    close(&mut h.ws(2, "gw", &[]).await, 4429).await;
    let _dev = h.online(1, "dev", &[]).await;
    h.advance(60);
    let _second = h.online(2, "gw", &[]).await;
    assert_eq!(
        (h.snap().rate_limited_new_mailbox, h.snap().mailboxes),
        (1, 2)
    );
}

#[tokio::test]
async fn idle_slot_is_released_but_ping_keeps_peer_alive() {
    let h = Harness::new(Config {
        idle_timeout_secs: 4,
        mailboxes_per_source: 1,
        ..proxy_config()
    })
    .await;
    let mut idle = h.online(1, "gw", &["192.0.2.10"]).await;
    let mut active = h.online(2, "gw", &["192.0.2.20"]).await;
    h.advance(3);
    ping(&mut active).await;
    h.advance(1);
    close(&mut idle, 1001).await;
    ping(&mut active).await;
    close(&mut h.ws(3, "gw", &["192.0.2.10"]).await, 4429).await;
    assert_eq!((h.snap().connections, h.snap().idle_closed), (1, 1));
    disconnect(&mut active).await;
    h.advance(60);
    let _after = h.online(3, "gw", &["192.0.2.10"]).await;
    assert_eq!((h.snap().reclaimed, h.snap().quota_mailboxes), (2, 1));
}

#[tokio::test]
async fn mailbox_byte_and_control_frame_bursts_are_enforced_independently() {
    let h = Harness::new(Config {
        mailbox_frames_per_sec: 2,
        ..Config::default()
    })
    .await;
    let mut sender = h.ws(1, "gw", &[]).await;
    ping(&mut sender).await;
    ping(&mut sender).await;
    sender.send(Message::Pong(vec![3].into())).await.unwrap();
    close(&mut sender, 4429).await;
    assert_eq!(
        (h.snap().rate_limited_mailbox, h.snap().queued_frames),
        (1, 0)
    );

    let h = Harness::new(Config {
        mailbox_bytes_per_sec: 4,
        ..Config::default()
    })
    .await;
    let mut sender = h.ws(1, "gw", &[]).await;
    sender
        .send(Message::Binary(vec![1, 32, 7, 8].into()))
        .await
        .unwrap();
    sender
        .send(Message::Binary(vec![1, 32].into()))
        .await
        .unwrap();
    close(&mut sender, 4429).await;
    let snap = h.snap();
    assert_eq!(
        (
            snap.rate_limited_mailbox,
            snap.queued_bytes,
            snap.full_bytes,
            snap.full_frames
        ),
        (1, 4, 0, 0)
    );
}
