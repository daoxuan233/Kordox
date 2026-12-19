#![allow(
    dead_code,
    reason = "Independent integration targets share this fixture"
)]

mod tls;

use std::{
    collections::VecDeque,
    net::SocketAddr,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

use anyhow::{anyhow, ensure, Result};
use arr_ccp::{
    frame::{self, FrameKind},
    kdf::{self, Role},
    noise::{self, PairingDevicePayload, PathTag, SessionDevicePayload},
    wire::{CompanionHelloResult, ServerNotification},
};
use arr_kernel::{
    clock::now_utc_ms,
    companion::{admin, devices, pairing},
    paths::AppPaths,
};
use arr_kernel_api::{ActorContext, Envelope, EventBus, KernelEvent};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine as _};
use companion_test_gateway::{paths, Gateway};
use futures_util::{SinkExt, StreamExt};
use ring::{
    rand::SystemRandom,
    signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING},
};
use rusqlite::{params, Connection};
use rustls::{RootCertStore, ServerConfig};
use serde_json::{json, Value};
use tokio::{
    net::{TcpListener, TcpStream},
    task::{JoinHandle, JoinSet},
    time::{sleep, timeout},
};
use tokio_rustls::TlsAcceptor;
use tokio_tungstenite::{
    client_async, connect_async,
    tungstenite::{client::IntoClientRequest, protocol::frame::coding::CloseCode, Message},
    WebSocketStream,
};

pub const IO: Duration = Duration::from_secs(4);
const PROJECT: &str = "demo-project";
const RUN: &str = "demo-run";
const PROTOCOL: &str = "kordox-relay.v1";

pub fn loopback(port: u16) -> SocketAddr {
    SocketAddr::from(([127, 0, 0, 1], port))
}

pub struct RelayProcess {
    child: Child,
    pub addr: SocketAddr,
}

impl RelayProcess {
    pub async fn start(addr: Option<SocketAddr>) -> Result<Self> {
        let bin = PathBuf::from(
            std::env::var_os("KORDOX_RELAY_BIN")
                .ok_or_else(|| anyhow!("set KORDOX_RELAY_BIN to the prebuilt relay"))?,
        );
        ensure!(
            bin.is_absolute() && bin.is_file(),
            "KORDOX_RELAY_BIN must name an absolute binary file"
        );
        let addr = match addr {
            Some(addr) => addr,
            None => std::net::TcpListener::bind(loopback(0))?.local_addr()?,
        };
        let mut command = Command::new(bin);
        command
            .args(["--listen", &addr.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        let mut relay = Self {
            child: command.spawn()?,
            addr,
        };
        timeout(IO, async {
            loop {
                ensure!(
                    relay.child.try_wait()?.is_none(),
                    "relay exited before binding"
                );
                if TcpStream::connect(addr).await.is_ok() {
                    return Ok::<_, anyhow::Error>(());
                }
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await??;
        Ok(relay)
    }
}

impl Drop for RelayProcess {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub struct Proxy {
    pub addr: SocketAddr,
    pub accepted: Arc<AtomicUsize>,
    task: JoinHandle<()>,
}

impl Proxy {
    pub async fn start(upstream: SocketAddr, tls: Option<Arc<ServerConfig>>) -> Result<Self> {
        let listener = TcpListener::bind(loopback(0)).await?;
        let addr = listener.local_addr()?;
        let accepted = Arc::new(AtomicUsize::new(0));
        let count = accepted.clone();
        let task = tokio::spawn(async move {
            let mut connections = JoinSet::new();
            loop {
                tokio::select! {
                    _ = connections.join_next(), if !connections.is_empty() => {}
                    accept = listener.accept() => {
                        let Ok((mut inbound, _)) = accept else { break };
                        count.fetch_add(1, Ordering::Relaxed);
                        let tls = tls.clone();
                        connections.spawn(async move {
                            let mut outbound = TcpStream::connect(upstream).await?;
                            inbound.set_nodelay(true)?;
                            outbound.set_nodelay(true)?;
                            if let Some(tls) = tls {
                                let mut inbound = TlsAcceptor::from(tls).accept(inbound).await?;
                                tokio::io::copy_bidirectional(&mut inbound, &mut outbound).await
                            } else {
                                tokio::io::copy_bidirectional(&mut inbound, &mut outbound).await
                            }
                        });
                    }
                }
            }
        });
        Ok(Self {
            addr,
            accepted,
            task,
        })
    }

    pub fn cut(&self) -> Instant {
        let cut = Instant::now();
        self.task.abort();
        cut
    }

    pub fn relay_url(&self) -> String {
        format!("wss://{}", self.addr)
    }
}

impl Drop for Proxy {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub struct Lab {
    pub gateway: Gateway,
    pub paths: AppPaths,
    pub server: Arc<ServerConfig>,
    pub roots: RootCertStore,
    pub _temp: tempfile::TempDir,
}

impl Lab {
    pub async fn start() -> Result<Self> {
        let temp = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR"))?;
        let paths = paths(temp.path());
        let (server, roots) = tls::identity()?;
        let gateway = start(&paths, server.clone(), roots.clone()).await?;
        seed(&paths)?;
        Ok(Self {
            gateway,
            paths,
            server,
            roots,
            _temp: temp,
        })
    }

    pub async fn phone(&self) -> Result<Phone> {
        let addr = self
            .gateway
            .transport
            .tailnet_addr()
            .await
            .ok_or_else(|| anyhow!("listener unavailable"))?;
        let socket = socket(addr, self.roots.clone(), "/ccp", false).await?;
        let pending = pairing::begin(
            self.gateway.db.clone(),
            &self.paths.data_dir,
            self.gateway.clock.clone(),
        )
        .await?;
        let id = pending.id().to_owned();
        let psk = *pending.qr_psk();
        self.gateway.sink.register_pairing(pending).await?;
        let phone = pair(socket, id.clone(), &psk, async |code| {
            let sas = timeout(IO, async {
                loop {
                    if let Some(sas) = self.gateway.sink.pairing_sas(&id).await {
                        return sas;
                    }
                    sleep(Duration::from_millis(5)).await;
                }
            })
            .await?;

            assert_eq!(sas, code);
            let confirmed = self.gateway.sink.confirm_pairing(&id, true).await?;
            Ok(Some(confirmed.device_id))
        })
        .await?;
        devices::update(
            &self.gateway.db,
            &phone.device_id,
            devices::Policy {
                scopes: vec![PROJECT.into()],
                tier_max: arr_ccp::wire::DeviceTier::T1,
                grants: vec![],
                allow_task_dispatch: false,
                max_task_budget_tokens: 200_000,
                require_webauthn_t2: true,
            },
        )
        .await?;

        Ok(phone)
    }
}

pub async fn pair(
    mut socket: Socket,
    id: String,
    psk: &[u8; 32],
    confirm: impl AsyncFnOnce(String) -> Result<Option<String>>,
) -> Result<Phone> {
    let builder = snow::Builder::new(noise::PAIRING_SUITE.parse()?);
    let device = builder.generate_keypair()?;
    let mut noise = builder
        .local_private_key(&device.private)?
        .psk(3, psk)?
        .build_initiator()?;
    let mut buf = vec![0; 65_535];
    flight(&mut socket, &mut noise, &[], &mut buf).await?;
    reply(&mut socket, &mut noise, &mut buf).await?;
    let rng = SystemRandom::new();
    let algorithm = &ECDSA_P256_SHA256_FIXED_SIGNING;
    let signing = EcdsaKeyPair::generate_pkcs8(algorithm, &rng)
        .map_err(|_| anyhow!("fixture signing key generation failed"))?;
    let signing = EcdsaKeyPair::from_pkcs8(algorithm, signing.as_ref(), &rng)
        .map_err(|_| anyhow!("fixture signing key rejected"))?;
    let prefix = b"\x30\x59\x30\x13\x06\x07\x2a\x86\x48\xce\x3d\x02\x01\x06\x08\x2a\x86\x48\xce\x3d\x03\x01\x07\x03\x42\x00";
    let spki = [prefix.as_slice(), signing.public_key().as_ref()].concat();
    let payload = PairingDevicePayload {
        device_name: "demo-phone-1".into(),
        sign_pub_spki: B64.encode(spki),
    };
    flight(
        &mut socket,
        &mut noise,
        &serde_json::to_vec(&payload)?,
        &mut buf,
    )
    .await?;
    let hash: [u8; 32] = noise.get_handshake_hash().try_into()?;
    let gateway = noise
        .get_remote_static()
        .ok_or_else(|| anyhow!("missing paired gateway identity"))?
        .try_into()?;

    let expected = confirm(kdf::sas_code(&hash)).await?;
    let mut noise = noise.into_transport_mode()?;
    let receipt = read(&mut socket, FrameKind::NoiseTransport).await?;
    let len = noise.read_message(&receipt, &mut buf)?;
    let value: Value = serde_json::from_slice(&buf[..len])?;
    let device_id = value["deviceId"]
        .as_str()
        .ok_or_else(|| anyhow!("missing device id"))?
        .to_owned();
    if let Some(expected) = expected {
        assert_eq!(value, json!({"deviceId":expected}));
    }
    let closed = timeout(IO, socket.next()).await?;
    assert!(matches!(closed, Some(Ok(Message::Close(_)))));
    Ok(Phone {
        device_id,
        signing,
        mailbox: id,
        registration: kdf::mailbox_auth_key(&hash),
        private: device.private,
        gateway,
    })
}

pub async fn start(
    paths: &AppPaths,
    server: Arc<ServerConfig>,
    roots: RootCertStore,
) -> Result<Gateway> {
    Gateway::start(paths, loopback(0), Some(server), Some(roots)).await
}

fn seed(paths: &AppPaths) -> Result<()> {
    let sql = Connection::open(&paths.db_path)?;
    let root = paths.data_dir.join("project");
    std::fs::create_dir(&root)?;
    sql.execute_batch("PRAGMA foreign_keys=ON")?;
    sql.execute(
        "INSERT INTO projects(id,name,root_path,created_at) VALUES(?1,?1,?2,0)",
        params![PROJECT, root.to_string_lossy()],
    )?;
    sql.execute(
        "INSERT INTO sessions(id,project_id,title,status,created_at,updated_at)
        VALUES('demo-session',?1,'Demo','idle',0,0)",
        [PROJECT],
    )?;
    sql.execute("INSERT INTO turns(id,session_id,seq,user_prompt,created_at) VALUES('demo-turn','demo-session',1,'Demo',0)", [])?;
    sql.execute(
        "INSERT INTO orchestration_runs(id,project_id,session_id,turn_id,state,route_mode,
        execution_mode,review_json,aliases_revision,created_at,updated_at,ended_at)
        VALUES(?1,?2,'demo-session','demo-turn','completed','auto','sandbox',?3,'test',0,0,1)",
        params![
            RUN,
            PROJECT,
            serde_json::to_string(&arr_kernel::ipc::dto::ReviewConfig::default())?
        ],
    )?;
    Ok(())
}

pub async fn produce(gateway: &Gateway, count: u64) -> Result<()> {
    let mut ticks = tokio::time::interval(Duration::from_millis(50));
    ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    for _ in 0..count {
        ticks.tick().await;
        gateway
            .bus
            .publish(Envelope {
                topic: "kernel.run.started".into(),
                schema: 1,
                run_id: Some(RUN.into()),
                seq: None,
                idempotency_key: None,
                actor: ActorContext::desktop(),
                occurred_at: now_utc_ms(),
                payload: KernelEvent::RunStarted { run_id: RUN.into() },
            })
            .await?;
    }
    Ok(())
}

pub async fn assert_path(gateway: &Gateway, session: &str, path: &str) -> Result<()> {
    let sessions = admin::sessions_list(&gateway.db).await?;
    let live = sessions
        .iter()
        .find(|row| row.id == session)
        .ok_or_else(|| anyhow!("session is not open"))?;
    assert_eq!(live.path, path);
    Ok(())
}

pub struct Phone {
    pub device_id: String,
    signing: EcdsaKeyPair,
    mailbox: String,
    registration: [u8; 32],
    private: Vec<u8>,
    gateway: [u8; 32],
}

impl Phone {
    pub fn signed(
        &self,
        hello: &CompanionHelloResult,
        method: &str,
        mut params: Value,
        rid: &str,
        ts: i64,
    ) -> Result<Value> {
        let mut session = [0; 16];
        for (i, byte) in session.iter_mut().enumerate() {
            *byte = u8::from_str_radix(&hello.session_id[i * 2..i * 2 + 2], 16)?;
        }
        let msg =
            arr_ccp::digest::request_message(method, &params, rid, &session, &self.device_id, ts)
                .map_err(|_| anyhow!("invalid request"))?;
        let sig = self
            .signing
            .sign(&SystemRandom::new(), &msg)
            .map_err(|_| anyhow!("signing failed"))?;
        params["auth"] = json!({"requestId":rid,"ts":ts,"sig":B64.encode(sig.as_ref())});
        Ok(params)
    }

    pub async fn direct(
        &self,
        addr: SocketAddr,
        roots: RootCertStore,
        after: u64,
    ) -> Result<Client> {
        self.connect(
            socket(addr, roots, "/ccp", false).await?,
            PathTag::Tailnet,
            after,
        )
        .await
    }

    pub async fn relay(&self, front: &Proxy, roots: RootCertStore, after: u64) -> Result<Client> {
        self.relay_at(front.addr, roots, after).await
    }

    pub async fn relay_at(
        &self,
        addr: SocketAddr,
        roots: RootCertStore,
        after: u64,
    ) -> Result<Client> {
        let minute = (now_utc_ms() / 60_000) as u64;
        let proof = B64.encode(kdf::role_proof(&self.registration, Role::Device, minute));
        let resource = format!(
            "/v1/mailbox/{}?role=dev&minute={minute}&proof={proof}",
            self.mailbox
        );
        self.connect(
            socket(addr, roots, &resource, true).await?,
            PathTag::Relay,
            after,
        )
        .await
    }

    async fn connect(&self, mut socket: Socket, path: PathTag, after: u64) -> Result<Client> {
        let prologue = noise::ik_prologue(&self.device_id, path, &[0; 32], &[0; 32])
            .map_err(|_| anyhow!("invalid fixture Noise prologue"))?;
        let mut noise = snow::Builder::new(noise::SESSION_SUITE.parse()?)
            .local_private_key(&self.private)?
            .remote_public_key(&self.gateway)?
            .prologue(&prologue)?
            .build_initiator()?;
        let mut buf = vec![0; 65_535];
        let payload = SessionDevicePayload {
            device_id: self.device_id.clone(),
            after_seq: after,
            client_nonce: B64.encode([0; 16]),
        };
        flight(
            &mut socket,
            &mut noise,
            &serde_json::to_vec(&payload)?,
            &mut buf,
        )
        .await?;
        reply(&mut socket, &mut noise, &mut buf).await?;
        Ok(Client {
            socket,
            noise: noise.into_transport_mode()?,
            buf,
            events: VecDeque::new(),
        })
    }
}

pub type Socket = WebSocketStream<tokio_rustls::client::TlsStream<TcpStream>>;

pub async fn socket(
    addr: SocketAddr,
    roots: RootCertStore,
    resource: &str,
    relay: bool,
) -> Result<Socket> {
    timeout(IO, async {
        let stream = tls::connect(addr, roots).await?;
        let mut request = format!("wss://{addr}{resource}").into_client_request()?;
        if relay {
            request
                .headers_mut()
                .insert("sec-websocket-protocol", PROTOCOL.parse()?);
        }
        client_async(request, stream)
            .await
            .map(|(socket, _)| socket)
            .map_err(|_| anyhow!("fixture WSS upgrade failed"))
    })
    .await?
}

pub async fn empty_mailbox_no_registration(relay: SocketAddr) -> Result<()> {
    let mailbox = B64.encode([31; 16]);
    let minute = now_utc_ms() / 60_000;
    let proof = B64.encode([0; 32]);
    let request =
        format!("ws://{relay}/v1/mailbox/{mailbox}?role=gw&minute={minute}&proof={proof}");
    let mut request = request.into_client_request()?;
    request
        .headers_mut()
        .insert("sec-websocket-protocol", PROTOCOL.parse()?);
    let (mut socket, _) = timeout(IO, connect_async(request)).await??;
    let close = timeout(IO, socket.next()).await?;
    assert!(
        matches!(close, Some(Ok(Message::Close(Some(close)))) if close.code == CloseCode::Library(4404))
    );
    Ok(())
}

async fn send(socket: &mut Socket, kind: FrameKind, bytes: &[u8]) -> Result<()> {
    let frame = frame::encode(kind, bytes).map_err(|_| anyhow!("could not encode CCP frame"))?;
    timeout(IO, socket.send(Message::Binary(frame.into()))).await??;
    Ok(())
}

async fn read(socket: &mut Socket, kind: FrameKind) -> Result<Vec<u8>> {
    timeout(IO, async {
        loop {
            match socket.next().await {
                Some(Ok(Message::Binary(bytes))) => {
                    let (actual, body) =
                        frame::decode(&bytes).map_err(|_| anyhow!("invalid CCP frame"))?;
                    ensure!(actual == kind, "expected {kind:?}, got {actual:?}");
                    return Ok(body.to_vec());
                }
                Some(Ok(Message::Ping(_))) => socket.flush().await?,
                Some(Ok(Message::Pong(_))) => {}
                Some(Ok(Message::Close(close))) => {
                    return Err(anyhow!(
                        "fixture socket closed ({:?})",
                        close.map(|c| c.code)
                    ))
                }
                _ => return Err(anyhow!("fixture socket ended before frame delivery")),
            }
        }
    })
    .await?
}

async fn flight(
    socket: &mut Socket,
    noise: &mut snow::HandshakeState,
    payload: &[u8],
    buf: &mut [u8],
) -> Result<()> {
    let len = noise.write_message(payload, buf)?;
    send(socket, FrameKind::NoiseHandshake, &buf[..len]).await
}

async fn reply(
    socket: &mut Socket,
    noise: &mut snow::HandshakeState,
    buf: &mut [u8],
) -> Result<()> {
    let bytes = read(socket, FrameKind::NoiseHandshake).await?;
    assert_eq!(noise.read_message(&bytes, buf)?, 0);
    Ok(())
}

pub struct Client {
    socket: Socket,
    noise: snow::TransportState,
    buf: Vec<u8>,
    events: VecDeque<u64>,
}

impl Client {
    pub async fn hello(&mut self, after: u64) -> Result<CompanionHelloResult> {
        serde_json::from_value(
            self.call(
                "hello",
                "companion.hello",
                json!({
                    "afterSeq": after, "clientVersion": "test-gateway", "features": [],
                }),
            )
            .await?,
        )
        .map_err(Into::into)
    }

    pub async fn subscribe(&mut self, after: u64) -> Result<()> {
        let result = self
            .call("subscribe", "inbox.subscribe", json!({"afterSeq":after}))
            .await?;
        ensure!(result["gap"].is_boolean(), "missing subscription result");
        Ok(())
    }

    pub async fn call(&mut self, id: &str, method: &str, params: Value) -> Result<Value> {
        let value = self.rpc(id, method, params).await?;
        ensure!(value.get("error").is_none(), "{method} failed: {value}");
        value
            .get("result")
            .cloned()
            .ok_or_else(|| anyhow!("missing RPC result"))
    }

    pub async fn rpc(&mut self, id: &str, method: &str, params: Value) -> Result<Value> {
        let request =
            serde_json::to_vec(&json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))?;
        let len = self.noise.write_message(&request, &mut self.buf)?;
        send(
            &mut self.socket,
            FrameKind::NoiseTransport,
            &self.buf[..len],
        )
        .await?;
        loop {
            let value = self.receive().await?;
            if value.get("method").is_some() {
                self.events.push_back(event_seq(value)?);
            } else {
                ensure!(value["id"] == id, "response id mismatch");
                return Ok(value);
            }
        }
    }

    pub async fn receive(&mut self) -> Result<Value> {
        let body = read(&mut self.socket, FrameKind::NoiseTransport).await?;
        let len = self.noise.read_message(&body, &mut self.buf)?;
        Ok(serde_json::from_slice(&self.buf[..len])?)
    }

    pub async fn take(&mut self, count: u64) -> Result<Vec<u64>> {
        let mut delivered = Vec::new();
        for _ in 0..count {
            delivered.push(match self.events.pop_front() {
                Some(seq) => seq,
                None => event_seq(self.receive().await?)?,
            });
        }
        Ok(delivered)
    }

    pub async fn no_more_events(&mut self) {
        assert!(self.events.is_empty());
        assert!(
            timeout(Duration::from_millis(150), self.receive())
                .await
                .is_err(),
            "unexpected extra delivery or connection loss"
        );
    }

    pub async fn disconnected(&mut self) -> Result<()> {
        timeout(IO, async {
            while let Some(Ok(message)) = self.socket.next().await {
                if message.is_close() {
                    break;
                }
            }
        })
        .await?;
        Ok(())
    }

    pub async fn app_exit(&mut self) -> Result<()> {
        let closing = self.receive().await?;
        assert_eq!(closing["method"], "session.closing");
        assert_eq!(closing["params"]["reason"], "app_exit");
        assert!(read(&mut self.socket, FrameKind::Close).await?.is_empty());
        Ok(())
    }
}

fn event_seq(value: Value) -> Result<u64> {
    match serde_json::from_value::<ServerNotification>(value)? {
        ServerNotification::InboxEvent { params, .. } => {
            ensure!(
                params.project_id == PROJECT && params.run_id.as_deref() == Some(RUN),
                "wrong event attribution"
            );
            Ok(params.seq)
        }
        _ => Err(anyhow!("unexpected decrypted notification")),
    }
}

pub fn assert_contiguous(delivered: &[u64], produced: u64) {
    assert_eq!(
        delivered,
        (1..=produced).collect::<Vec<_>>(),
        "client sequence: gap, duplicate or reordering"
    );
}

pub fn path(dir: &Path, device: &str) -> PathBuf {
    dir.join("companion").join(format!("{device}.mailbox"))
}
