//! TLS only at the edge. Forward the actual upgrade, masks, control frames and
//! close codes: in particular a locally generated Pong would falsify admission.
use std::{
    collections::{BTreeMap, VecDeque},
    io::Cursor,
    net::SocketAddr,
    sync::Arc,
    time::Duration,
};

use anyhow::{anyhow, ensure, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use ring::{
    digest::{digest, SHA256},
    hmac,
    rand::SystemRandom,
};
use rustls::{pki_types::ServerName, ClientConfig, RootCertStore, ServerConfig};
use serde_json::{json, Value};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    sync::Mutex,
    task::{JoinHandle, JoinSet},
    time::{sleep, timeout},
};
use tokio_rustls::{TlsAcceptor, TlsConnector};
use tokio_tungstenite::tungstenite::{
    handshake::{
        client::Response,
        machine::TryParse,
        server::{create_response, Request},
    },
    protocol::frame::{
        coding::{Data, OpCode},
        FrameHeader,
    },
};
use url::Url;

const GW: usize = 0;
const APP: usize = 1;

#[derive(Default)]
struct Counts {
    connections: u64,
    forwarded: u64,
    pending: VecDeque<[u8; 32]>,
}

pub struct Counters {
    round: u64,
    key: hmac::Key,
    mailboxes: BTreeMap<String, [Counts; 2]>,
}

impl Counters {
    pub fn new(round: u64) -> Result<Self> {
        let key = hmac::Key::generate(hmac::HMAC_SHA256, &SystemRandom::new())
            .map_err(|_| anyhow!("random key unavailable"))?;
        Ok(Self {
            round,
            key,
            mailboxes: BTreeMap::new(),
        })
    }

    pub fn reset(&mut self) -> Result<u64> {
        *self = self.next_round()?;
        Ok(self.round)
    }

    pub fn next_round(&self) -> Result<Self> {
        Self::new(self.round + 1)
    }

    // Connections can outlive a reset. Derive the map key from the raw ID
    // on every event so both the exported tag and row order are round-local.
    fn mailbox_tag(&self, id: &str) -> String {
        hex(hmac::sign(&self.key, id.as_bytes()).as_ref())
    }

    fn upgraded(&mut self, id: &str, role: usize) {
        let tag = self.mailbox_tag(id);
        self.mailboxes.entry(tag).or_default()[role].connections += 1;
    }

    fn sent(&mut self, id: &str, role: usize, frame: [u8; 32]) {
        let tag = self.mailbox_tag(id);
        let pending = &mut self.mailboxes.entry(tag).or_default()[role].pending;
        if pending.len() >= 4096 {
            pending.pop_front();
        }
        pending.push_back(frame);
    }

    fn delivered(&mut self, id: &str, role: usize, frame: [u8; 32]) {
        let tag = self.mailbox_tag(id);
        let Some(roles) = self.mailboxes.get_mut(&tag) else {
            return;
        };
        let counts = &mut roles[role];
        if let Some(index) = counts.pending.iter().position(|fp| fp == &frame) {
            counts.pending.remove(index);
            counts.forwarded += 1;
        }
    }

    pub fn snapshot(&self) -> Value {
        let mut connections = 0;
        let mut frames = 0;
        let mut rows = Vec::new();
        let mut roles = Vec::new();
        for (tag, [gw, app]) in &self.mailboxes {
            let count = gw.connections + app.connections;
            let matched = gw.forwarded + app.forwarded;
            connections += count;
            frames += matched;
            rows.push(json!({"mailboxHash":tag,"connections":count,"forwardedFrames":matched}));
            for (role, stats) in [("gw", gw), ("app", app)] {
                roles.push(json!({"round":self.round,"role":role,"mailboxHash":tag,
                    "connections":stats.connections,"forwardedFrames":stats.forwarded}));
            }
        }
        json!({"round":self.round,"connections":connections,"forwardedFrames":frames,
            "byMailboxHash":rows,"byRole":roles})
    }
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut result = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(result, "{b:02x}");
    }
    result
}

#[test]
fn surviving_connections_use_current_round_tags_and_discard_old_frames() -> Result<()> {
    let mut counters = Counters::new(1)?;
    let ids = ["AAAAAAAAAAAAAAAAAAAAAA", "BBBBBBBBBBBBBBBBBBBBBA"];
    counters.upgraded(ids[0], GW);
    for _ in 0..2 {
        counters.sent(ids[0], GW, [1; 32]);
        counters.reset()?;
        counters.delivered(ids[0], GW, [1; 32]);
        assert!(counters.mailboxes.is_empty());

        counters.sent(ids[0], GW, [2; 32]);
        counters.delivered(ids[0], GW, [2; 32]);
        counters.upgraded(ids[0], APP);
        counters.upgraded(ids[1], GW);

        let mut tags = ids.map(|id| hex(hmac::sign(&counters.key, id.as_bytes()).as_ref()));
        tags.sort();
        let stats = counters.snapshot();
        assert_eq!(stats["connections"], 2);
        assert_eq!(stats["forwardedFrames"], 1);
        assert_eq!(stats["byMailboxHash"].as_array().unwrap().len(), 2);
        for (i, tag) in tags.iter().enumerate() {
            assert_eq!(stats["byMailboxHash"][i]["mailboxHash"], *tag);
            assert_eq!(stats["byRole"][2 * i]["mailboxHash"], *tag);
            assert_eq!(stats["byRole"][2 * i + 1]["mailboxHash"], *tag);
        }
    }
    Ok(())
}

pub type Stats = Arc<Mutex<Counters>>;

pub struct Proxy {
    pub browser: String,
    pub gateway: String,
    task: JoinHandle<()>,
}

impl Drop for Proxy {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Proxy {
    pub async fn start(
        upstream: &Url,
        server: Arc<ServerConfig>,
        roots: Option<RootCertStore>,
        stats: Stats,
    ) -> Result<Self> {
        let addr = crate::fixture_relay(upstream.as_str())?
            .socket_addrs(|| None)?
            .into_iter()
            .next()
            .ok_or_else(|| anyhow!("missing relay address"))?;
        let client = if upstream.scheme() == "wss" {
            let config = ClientConfig::builder_with_provider(Arc::new(
                rustls::crypto::ring::default_provider(),
            ))
            .with_safe_default_protocol_versions()?
            .with_root_certificates(roots.unwrap_or_else(RootCertStore::empty))
            .with_no_client_auth();
            Some(TlsConnector::from(Arc::new(config)))
        } else {
            None
        };
        let app = TcpListener::bind("127.0.0.1:0").await?;
        let gw = TcpListener::bind("127.0.0.1:0").await?;
        let browser = format!("wss://{}", app.local_addr()?);
        let gateway = format!("ws://{}", gw.local_addr()?);
        let accept = TlsAcceptor::from(server);
        let task = tokio::spawn(async move {
            let mut tasks = JoinSet::new();
            loop {
                let (role, socket) = tokio::select! {
                    _ = tasks.join_next(), if !tasks.is_empty() => continue,
                    result = app.accept(), if tasks.len() < 128 => (APP, result),
                    result = gw.accept(), if tasks.len() < 128 => (GW, result),
                };
                let Ok((stream, _)) = socket else {
                    sleep(Duration::from_millis(30)).await;
                    continue;
                };
                let tls = (role == APP).then(|| accept.clone());
                let client = client.clone();
                let stats = stats.clone();
                tasks.spawn(async move {
                    // Do not log upgrade errors: the request URI contains credentials.
                    let _ = bridge(stream, tls, role, addr, client, stats).await;
                });
            }
        });
        Ok(Self {
            browser,
            gateway,
            task,
        })
    }
}

trait Stream: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Stream for T {}

pub async fn headers<R: AsyncRead + Unpin>(reader: &mut BufReader<R>) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    let mut limited = reader.take(16 * 1024);
    while !bytes.ends_with(b"\r\n\r\n") {
        ensure!(
            limited.read_until(b'\n', &mut bytes).await? > 0,
            "invalid header"
        );
    }
    Ok(bytes)
}

async fn bridge(
    stream: TcpStream,
    tls: Option<TlsAcceptor>,
    role: usize,
    addr: SocketAddr,
    client: Option<TlsConnector>,
    stats: Stats,
) -> Result<()> {
    let (front, back, id) = timeout(Duration::from_secs(5), async {
        stream.set_nodelay(true)?;
        let stream: Box<dyn Stream> = match tls {
            Some(tls) => Box::new(tls.accept(stream).await?),
            None => Box::new(stream),
        };
        let mut front = BufReader::new(stream);
        let raw = headers(&mut front).await?;
        let (_, req) = Request::try_parse(&raw)?.ok_or_else(|| anyhow!("invalid upgrade"))?;
        let _ = create_response(&req)?;
        let id = req
            .uri()
            .path()
            .strip_prefix("/v1/mailbox/")
            .ok_or_else(|| anyhow!("invalid path"))?;
        ensure!(
            id.len() == 22 && URL_SAFE_NO_PAD.decode(id)?.len() == 16,
            "invalid mailbox"
        );
        let mut roles =
            url::form_urlencoded::parse(req.uri().query().unwrap_or_default().as_bytes())
                .filter(|(key, _)| key == "role")
                .map(|(_, v)| v);
        let expected = if role == GW { "gw" } else { "dev" };
        ensure!(
            roles.next().as_deref() == Some(expected) && roles.next().is_none(),
            "invalid role"
        );
        ensure!(
            role == GW || !req.headers().contains_key("kordox-relay-register"),
            "invalid registration"
        );
        let tcp = TcpStream::connect(addr).await?;
        tcp.set_nodelay(true)?;
        let upstream: Box<dyn Stream> = match client {
            Some(client) => Box::new(client.connect(ServerName::from(addr.ip()), tcp).await?),
            None => Box::new(tcp),
        };
        let mut back = BufReader::new(upstream);
        back.write_all(&raw).await?;
        back.flush().await?;
        let response = headers(&mut back).await?;
        let (_, reply) =
            Response::try_parse(&response)?.ok_or_else(|| anyhow!("invalid response"))?;
        front.write_all(&response).await?;
        front.flush().await?;
        ensure!(reply.status() == 101, "upgrade rejected");
        let id = id.to_owned();
        stats.lock().await.upgraded(&id, role);
        Ok::<_, anyhow::Error>((front, back, id))
    })
    .await??;
    let (from_peer, to_peer) = tokio::io::split(front);
    let (from_relay, to_relay) = tokio::io::split(back);
    tokio::try_join!(
        pump(from_peer, to_relay, role, true, &id, &stats),
        pump(from_relay, to_peer, 1 - role, false, &id, &stats)
    )?;
    Ok(())
}

// Hash complete binary messages, not TCP chunks or ping/close traffic. Only
// credit a direction once the other connection really received the same bytes.
async fn pump(
    mut reader: impl AsyncRead + Unpin,
    mut writer: impl AsyncWrite + Unpin,
    sender: usize,
    ingress: bool,
    id: &str,
    stats: &Stats,
) -> Result<()> {
    let mut message = None;
    loop {
        let mut bytes = Vec::with_capacity(14);
        let (header, length) = loop {
            ensure!(bytes.len() < 14, "invalid frame header");
            bytes.push(reader.read_u8().await?);
            if let Some(parsed) = FrameHeader::parse(&mut Cursor::new(&bytes))? {
                break parsed;
            }
        };
        ensure!(
            length <= 65535 && header.mask.is_some() == ingress,
            "invalid relay frame"
        );
        let start = bytes.len();
        bytes.resize(start + length as usize, 0);
        reader.read_exact(&mut bytes[start..]).await?;
        let mut complete = None;
        if let OpCode::Data(op) = header.opcode {
            if op == Data::Binary {
                message = Some(Vec::new());
            }
            if let Some(data) = &mut message {
                let payload = &bytes[start..];
                ensure!(
                    data.len() + payload.len() <= 65535,
                    "oversize relay message"
                );
                let mask = header.mask.unwrap_or_default();
                data.extend(payload.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
                if header.is_final {
                    complete = Some(digest(&SHA256, data).as_ref().try_into()?);
                    message = None;
                }
            }
        }
        // Register before forwarding: the other pump can run on a different
        // worker and deliver before this write future resumes.
        if let (true, Some(fp)) = (ingress, complete) {
            stats.lock().await.sent(id, sender, fp);
        }
        writer.write_all(&bytes).await?;
        writer.flush().await?;
        if let (false, Some(fp)) = (ingress, complete) {
            stats.lock().await.delivered(id, sender, fp);
        }
    }
}
