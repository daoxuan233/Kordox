use std::{
    collections::HashMap,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use arr_cnp::{
    crypto::{auth_error, valid_pair_code, verify, Identity},
    error::{AppError, ErrorCode},
    execution::{AbortReason, AgentEvent, ExitInfo, RawLine},
    node::*,
    rpc::{
        negotiate_protocol, protocol_at_least, version_unsupported, CnpRequest, JSON_RPC_VERSION,
        LEGACY_PROTOCOL_VERSION, PROTOCOL_VERSION, SANDBOX_PROTOCOL_VERSION, SUPPORTED_PROTOCOLS,
    },
    types::{Effort, TranscriptStream},
};
use arr_drivers::{
    clock::now_utc_ms,
    guard::{scan_command, scan_path, scan_tool_call},
    runner::{
        parsers::{ParserFactory, StreamParser, ToolOperand},
        probe::{collect_probe_output, successful_reply, LIVE_TIMEOUT, PROMPT},
        supervisor::{ProcessSupervisor, SupervisedChild},
    },
};
use serde_json::Value;
use tokio::{
    net::TcpListener,
    sync::{mpsc, watch, Mutex, Semaphore},
    task::{JoinHandle, JoinSet},
    time::Instant,
};

use arr_node_wire::{
    io_error, load_identity_bytes, tls,
    wire::{self, challenge, parse, protocol_error, value, AuthStatus, ClientPeer, Wire},
};

use crate::{
    drivers::{Drivers, Invocation},
    sandbox::{self, encode_run_event, Sandbox},
    workspace::{PromptFile, Workspace},
};

const MAX_RUNS: usize = 4;
const CONNECTIONS: usize = 24;
const PAIR_TRIES: u8 = 5;
const PAIR_TTL: Duration = Duration::from_secs(300);
const WRITE_LIMIT: Duration = Duration::from_secs(10);

pub struct NodeOptions {
    pub work_root: PathBuf,
    pub display_name: String,
    pub pair_code: Option<String>,
}

pub struct Node {
    root: PathBuf,
    identity: Identity,
    tls: Arc<tokio_rustls::rustls::ServerConfig>,
    info: NodeInfo,
    drivers: Drivers,
    supervisor: ProcessSupervisor,
    pair: Mutex<Option<PairWindow>>,
    active: Mutex<HashMap<(String, String), Active>>,
    workspace_ops: Arc<Mutex<()>>,
    context_gc: Arc<crate::context::Gc>,
    slots: Arc<Semaphore>,
    probes: Semaphore,
    sandbox: Option<Arc<dyn arr_kernel_api::sandbox::SandboxProvider>>,
}

type NodeEvent = (RunEvent, Option<SandboxReceipt>);

struct PairWindow {
    code: String,
    expires: Instant,
    tries: u8,
}

struct Active {
    stop: watch::Sender<Option<AbortReason>>,
    finished: watch::Receiver<Option<Result<(), AppError>>>,
}

pub struct Listener {
    pub address: SocketAddr,
    stop: watch::Sender<bool>,
    job: Option<JoinHandle<Result<(), AppError>>>,
}

impl Listener {
    pub async fn stop(mut self) -> Result<(), AppError> {
        self.stop.send_replace(true);
        let job = self.job.take().ok_or_else(wire::offline)?;
        job.await.map_err(|_| wire::offline())?
    }

    pub fn is_running(&self) -> bool {
        self.job.as_ref().is_some_and(|job| !job.is_finished())
    }
}

impl Drop for Listener {
    fn drop(&mut self) {
        self.stop.send_replace(true);
    }
}

impl Drivers {
    fn run_invocation<'a>(
        &self,
        run: &'a RunStart,
        cwd: &Path,
        sandbox: Option<&Sandbox>,
    ) -> Result<Invocation<'a>, AppError> {
        use arr_types::catalog::{
            pinned_node_template, platform_profile_args, Carrier, PinnedTemplate,
        };

        let timeout = Duration::from_secs(1800);
        let Some(write) = sandbox
            .filter(|_| run.write_scope == WriteScope::WorkspaceWrite)
            .and_then(|_| pinned_node_template(&run.driver_id, "sandbox-write"))
            .filter(|pin| pin.profile.carrier == Some(Carrier::Wrap))
        else {
            // The direct renderer rejects all non-native writes.
            return self.invocation(run, cwd, timeout);
        };

        // Reuse program, model and prompt validation. Only replace the exact
        // catalog suffix; the workspace and sandbox still see the original scope.
        let base = RunStart {
            write_scope: WriteScope::ReadOnly,
            ..run.clone()
        };
        let Invocation {
            mut spec,
            parser,
            file_prompt,
        } = self.invocation(&base, cwd, timeout)?;
        if file_prompt.is_some() {
            return Err(AppError::new(
                ErrorCode::UnsafeArgument,
                "Sandbox writes cannot use a batch launcher",
            ));
        }
        let suffix = |pin: PinnedTemplate| {
            platform_profile_args(&pin.profile.extra_args, std::env::consts::OS)
                .into_iter()
                .chain(pin.profile.node_tail.iter().cloned())
                .chain(pin.invoke.prompt.arg_marker.iter().cloned())
                .map(std::ffi::OsString::from)
        };
        let read = pinned_node_template(&run.driver_id, "readonly-chat")
            .ok_or_else(sandbox::unavailable)?;
        let start = write.invoke.base_args.len() + write.invoke.effort_args.len();
        let tail = spec.args.get(start..).ok_or_else(sandbox::unavailable)?;
        if !tail.iter().cloned().eq(suffix(read)) {
            return Err(sandbox::unavailable());
        }
        spec.args.splice(start.., suffix(write));
        Ok(Invocation {
            spec,
            parser,
            file_prompt: None,
        })
    }
}

impl Node {
    pub fn new(options: NodeOptions) -> Result<Arc<Self>, AppError> {
        Self::with_sandbox_provider(options, None)
    }

    pub fn with_sandbox_provider(
        options: NodeOptions,
        sandbox: Option<Arc<dyn arr_kernel_api::sandbox::SandboxProvider>>,
    ) -> Result<Arc<Self>, AppError> {
        if options
            .pair_code
            .as_deref()
            .is_some_and(|code| !valid_pair_code(code))
            || options.display_name.trim().is_empty()
            || options.display_name.len() > 128
        {
            return Err(protocol_error());
        }
        let root = std::path::absolute(&options.work_root)
            .map_err(io_error("Could not resolve node work root"))?;
        arr_mod_context::secure_fs::Dir::open(&options.work_root, true)
            .map_err(io_error("Could not create node work root"))?;
        let context_gc = Arc::<crate::context::Gc>::default();
        context_gc.if_due(&root, std::time::SystemTime::now())?;
        let key = load_identity_bytes(&root.join("node.pkcs8"))?;
        let identity = Identity::from_pkcs8(&key)?;
        let tls = tls::server_config(key)?;
        let drivers = Drivers::load(&root)?;
        let info = NodeInfo {
            device_id: identity.fingerprint(),
            pubkey: identity.public_key(),
            display_name: options.display_name,
            os: std::env::consts::OS.into(),
            arch: std::env::consts::ARCH.into(),
            protocol_version: SANDBOX_PROTOCOL_VERSION.into(),
            protocols: SUPPORTED_PROTOCOLS
                .iter()
                .map(|version| (*version).into())
                .collect(),
            capabilities: NodeFeatures {
                drivers: drivers.ids(),
                workspace_write: true,
                max_concurrent: MAX_RUNS as u32,
            },
        };
        let pair = options.pair_code.map(|code| PairWindow {
            code,
            expires: Instant::now() + PAIR_TTL,
            tries: PAIR_TRIES,
        });
        Ok(Arc::new(Self {
            root,
            identity,
            tls,
            info,
            drivers,
            pair: Mutex::new(pair),
            supervisor: ProcessSupervisor::new()?,
            active: Mutex::new(HashMap::new()),
            workspace_ops: Arc::new(Mutex::new(())),
            context_gc,
            slots: Arc::new(Semaphore::new(MAX_RUNS)),
            probes: Semaphore::new(2),
            sandbox,
        }))
    }

    #[doc(hidden)]
    pub async fn serve_connection(self: Arc<Self>, wire: Wire) -> Result<(), AppError> {
        let (_stop, token) = watch::channel(false);
        self.session(wire, None, true, token).await
    }

    pub fn info(&self) -> &NodeInfo {
        &self.info
    }

    pub async fn pairing_code(&self) -> Option<String> {
        self.pair
            .lock()
            .await
            .as_ref()
            .filter(|pair| pair.expires > Instant::now() && pair.tries > 0)
            .map(|pair| pair.code.clone())
    }

    pub async fn paired_count(&self) -> Result<u32, AppError> {
        let mut records = match tokio::fs::read_dir(self.root.join("peers")).await {
            Ok(records) => records,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(0),
            Err(error) => return Err(io_error("Could not read paired controllers")(error)),
        };
        let mut count = 0u32;
        while let Some(record) = records
            .next_entry()
            .await
            .map_err(io_error("Could not list paired controllers"))?
        {
            if record
                .file_name()
                .to_str()
                .is_some_and(|name| name.len() == 64 && crate::git::valid_oid(name))
            {
                count = count.saturating_add(1);
            }
        }
        Ok(count)
    }

    pub async fn listen(self: &Arc<Self>, address: SocketAddr) -> Result<Listener, AppError> {
        let tcp = TcpListener::bind(address)
            .await
            .map_err(io_error("Could not bind CNP listener"))?;
        let address = tcp
            .local_addr()
            .map_err(io_error("Could not read CNP listener address"))?;
        let (stop, token) = watch::channel(false);
        let node = self.clone();
        let job = tokio::spawn(async move { node.accept(tcp, token).await });
        Ok(Listener {
            address,
            stop,
            job: Some(job),
        })
    }

    async fn accept(
        self: Arc<Self>,
        tcp: TcpListener,
        mut stop: watch::Receiver<bool>,
    ) -> Result<(), AppError> {
        let limit = Arc::new(Semaphore::new(CONNECTIONS));
        let mut sessions = JoinSet::new();
        loop {
            tokio::select! {
                _ = stopped(&mut stop) => break,
                _ = sessions.join_next(), if !sessions.is_empty() => (),
                incoming = tcp.accept() => {
                    let (socket, _) = incoming.map_err(io_error("CNP accept failed"))?;
                    let Ok(slot) = limit.clone().try_acquire_owned() else { continue; };
                    let node = self.clone();
                    let mut stopping = stop.clone();
                    sessions.spawn(async move {
                        let _slot = slot;
                        let handshake = Wire::accept(socket, node.tls.clone(), node.info());
                        let (mut wire, peer) = tokio::select! {
                            result = handshake => result?,
                            _ = stopped(&mut stopping) => return Ok(()),
                        };
                        let authorized = node.trusted(&peer).await;
                        wire.writer.send(&AuthStatus { paired: authorized }).await?;
                        node.session(wire, Some(peer), authorized, stopping).await
                    });
                }
            }
        }
        while sessions.join_next().await.is_some() {}
        Ok(())
    }

    async fn trusted(&self, peer: &ClientPeer) -> bool {
        tokio::fs::read_to_string(self.root.join("peers").join(&peer.id))
            .await
            .is_ok_and(|pubkey| pubkey == peer.pubkey)
    }

    async fn pair(
        &self,
        protocol: &str,
        peer: &ClientPeer,
        req: PairRequest,
    ) -> Result<PairResponse, AppError> {
        if req.pubkey != peer.pubkey {
            return Err(auth_error());
        }
        verify(
            &req.pubkey,
            &challenge(protocol, &[], b"pair", &peer.transcript, &peer.pubkey),
            &req.signature,
        )?;
        let mut window = self.pair.lock().await;
        let pair = window
            .as_mut()
            .filter(|pair| Instant::now() < pair.expires && pair.tries > 0)
            .ok_or_else(auth_error)?;
        if !valid_pair_code(&req.code)
            || req
                .code
                .as_bytes()
                .iter()
                .zip(pair.code.as_bytes())
                .fold(0, |diff, (a, b)| diff | (a ^ b))
                != 0
        {
            pair.tries -= 1;
            return Err(auth_error());
        }
        let dir = self.root.join("peers");
        tokio::fs::create_dir_all(&dir)
            .await
            .map_err(io_error("Could not create pairing ledger"))?;
        let temp = dir.join(format!(".{}-new", peer.id));
        tokio::fs::write(&temp, &peer.pubkey)
            .await
            .map_err(io_error("Could not save controller key"))?;
        tokio::fs::rename(temp, dir.join(&peer.id))
            .await
            .map_err(io_error("Could not publish controller key"))?;
        *window = None;
        Ok(PairResponse {
            node: self.info.for_session(protocol),
            controller_id: peer.id.clone(),
            signature: self.identity.sign(&challenge(
                protocol,
                &[],
                b"paired",
                &peer.transcript,
                &peer.pubkey,
            )),
        })
    }

    async fn session(
        self: Arc<Self>,
        wire: Wire,
        peer: Option<ClientPeer>,
        mut authorized: bool,
        mut stop: watch::Receiver<bool>,
    ) -> Result<(), AppError> {
        let mut selected = peer.as_ref().map(|_| wire.protocol());
        let Wire {
            mut reader,
            mut writer,
            ..
        } = wire;
        let (requests, mut incoming) = mpsc::channel(8);
        let (connected, mut disconnected) = watch::channel(());
        let read = tokio::spawn(async move {
            let _connected = connected;
            loop {
                let next = reader.recv::<CnpRequest>().await;
                match next {
                    Ok(Some(request)) => {
                        if requests.send(request).await.is_err() {
                            break;
                        }
                    }
                    _ => break,
                }
            }
        });
        let (events, mut output) = mpsc::channel(32);
        let owner = peer.as_ref().map_or("ssh", |peer| peer.id.as_str());
        let mut consent = peer.is_none();
        let mut owned_run: Option<String> = None;
        let result = loop {
            tokio::select! {
                _ = stopped(&mut stop) => break Ok(()),
                _ = disconnected.changed() => break Ok(()),
                request = incoming.recv() => {
                    let Some(request) = request else { break Ok(()); };
                    let id = request.id;
                    let (verify_stop, verify_token) = watch::channel(false);
                    let verifying = request.method == VERIFY_RUN;
                    let call = async {
                        if request.jsonrpc != JSON_RPC_VERSION { return Err(protocol_error()); }
                        let modern_hello = matches!(request.method.as_str(), NODE_INFO | NODE_HELLO)
                            && request.params.get("protocols").is_some();
                        if modern_hello {
                            let offer: ProtocolOffer = parse(request.params.clone())?;
                            let offered: Vec<_> = offer.protocols.iter().map(String::as_str).collect();
                            let best = negotiate_protocol(SUPPORTED_PROTOCOLS, &offered).ok_or_else(version_unsupported)?;
                            if selected.is_some_and(|version| version != best) {
                                return Err(version_unsupported());
                            }
                            selected = Some(best);
                        }
                        let protocol = *selected.get_or_insert(LEGACY_PROTOCOL_VERSION);
                        if (verifying && protocol != SANDBOX_PROTOCOL_VERSION)
                            || protocol == LEGACY_PROTOCOL_VERSION && matches!(request.method.as_str(),
                            BUNDLE_PUT | BUNDLE_ACK | BUNDLE_COMMIT | JOB_CREATE | JOB_EVENTS | JOB_CANCEL | JOB_READBACK | CAPS_REPORT)
                            || protocol_at_least(protocol, PROTOCOL_VERSION) && matches!(request.method.as_str(),
                                SYNC_BUNDLE | WORKSPACE_PREPARE | RUN_START | RUN_CANCEL | TASK_CREATE | TASK_EVENTS | TASK_CANCEL | TASK_READBACK)
                        {
                            return Err(version_unsupported());
                        }
                        match request.method.as_str() {
                            NODE_PAIR => {
                                let peer = peer.as_ref().ok_or_else(auth_error)?;
                                let result = self.pair(protocol, peer, parse(request.params)?).await?;
                                authorized = true;
                                value(result)
                            }
                            CONSENT_GRANT => {
                                if !authorized || !parse::<ConsentGrant>(request.params)?.confirmed { return Err(auth_error()); }
                                consent = true;
                                value(self.consent(true))
                            }
                            RUN_START | TASK_CREATE | JOB_CREATE => {
                                if !authorized || !consent { return Err(auth_error()); }
                                let (run, sandbox) = if protocol == SANDBOX_PROTOCOL_VERSION {
                                    let run: RunStartV3 = parse(request.params)?;
                                    if run.write_scope == WriteScope::WorkspaceWrite
                                        && run.sandbox.as_ref().is_some_and(|s| s.attempt != run.span_id)
                                    {
                                        return Err(sandbox::unavailable());
                                    }
                                    let sandbox = run.sandbox.map(|request| Sandbox::require(self.sandbox.as_ref(), request))
                                        .transpose()?;
                                    (RunStart {
                                        span_id: run.span_id, driver_id: run.driver_id, model: run.model,
                                        effort: run.effort, prompt: run.prompt, write_scope: run.write_scope,
                                        allowed_paths: run.allowed_paths, workspace_ref: run.workspace_ref,
                                    }, sandbox)
                                } else {
                                    (parse(request.params)?, None)
                                };
                                if owned_run.is_some() {
                                    return Err(AppError::new(ErrorCode::InvalidArgument, "Connection already started a task"));
                                }
                                let result = self.start(owner, run, sandbox, events.clone()).await?;
                                owned_run = Some(result.span_id.clone());
                                value(result)
                            }
                            VERIFY_RUN => {
                                if !authorized || !consent { return Err(auth_error()); }
                                let job: VerifyJob = parse(request.params)?;
                                let sandbox = Sandbox::require(self.sandbox.as_ref(), job.sandbox.clone())?;
                                let _permit = self.slots.try_acquire().map_err(|_| busy())?;
                                let workspace = Workspace::new(&self.root, owner, &job.verify_job_id)?;
                                let result = sandbox::verify_job(&self.supervisor, &self.root,
                                    &self.identity, &workspace, job, sandbox, verify_token).await?;
                                value(result)
                            }
                            _ => self.request(owner, authorized, consent, protocol, request).await,
                        }
                    };
                    tokio::pin!(call);
                    let reply = tokio::select! {
                        reply = &mut call => Some(reply),
                        _ = stopped(&mut stop) => None,
                        _ = disconnected.changed() => None,
                    };
                    let Some(reply) = reply else {
                        if verifying {
                            verify_stop.send_replace(true);
                            let _ = call.await;
                        }
                        break Ok(());
                    };
                    let reject = reply.as_ref().err().is_some_and(|error| error.code == ErrorCode::CnpVersionUnsupported);
                    if let Err(error) = bounded(writer.response(id, reply)).await { break Err(error); }
                    if reject { break Err(version_unsupported()); }
                }
                Some((event, receipt)) = output.recv() => {
                    let protocol = selected.unwrap_or(LEGACY_PROTOCOL_VERSION);
                    let method = if protocol_at_least(protocol, PROTOCOL_VERSION) { JOB_EVENTS } else { RUN_EVENT };
                    let payload = match encode_run_event(protocol, event, receipt) {
                        Ok(payload) => payload,
                        Err(error) => break Err(error),
                    };
                    if let Err(error) = bounded(writer.notify(method, payload)).await { break Err(error); }
                }
            }
        };
        read.abort();
        drop(output);
        if let Some(id) = owned_run {
            let _ = self.cancel(owner, &id, AbortReason::AppShutdown).await;
        }
        result
    }

    fn consent(&self, granted: bool) -> ConsentDescription {
        ConsentDescription {
            path_lookup: true,
            env_names: Vec::new(),
            directories: vec![self.root.join("tasks").to_string_lossy().into_owned()],
            granted,
        }
    }

    async fn request(
        &self,
        owner: &str,
        authorized: bool,
        consent: bool,
        protocol: &str,
        req: CnpRequest,
    ) -> Result<Value, AppError> {
        match req.method.as_str() {
            NODE_INFO => return value(self.info.for_session(protocol)),
            NODE_HELLO => {
                return value(NodeHello {
                    protocol: protocol.into(),
                    protocols: self.info.for_session(protocol).protocols,
                    device_id: self.info.device_id.clone(),
                    pubkey: self.info.pubkey.clone(),
                    os: self.info.os.clone(),
                    arch: self.info.arch.clone(),
                    agent_version: env!("CARGO_PKG_VERSION").into(),
                })
            }
            _ if !authorized => return Err(auth_error()),
            HEALTH_PING => {
                return value(HealthPong {
                    protocol_version: protocol.into(),
                    protocols: self.info.for_session(protocol).protocols,
                    active_runs: self.active.lock().await.len() as u32,
                })
            }
            CONSENT_DESCRIBE => return value(self.consent(consent)),
            _ if !consent => return Err(auth_error()),
            _ => (),
        }
        let params = req.params;
        match req.method.as_str() {
            DRIVER_PROBE | PROBE_PASSIVE | CAPS_REPORT => {
                let probe: DriverProbeRequest = parse(params)?;
                let _limit = self.probes.try_acquire().map_err(|_| busy())?;
                let drivers = self
                    .drivers
                    .probe(&self.supervisor, &self.root, probe.driver_id.as_deref())
                    .await?;
                if req.method == CAPS_REPORT && protocol == SANDBOX_PROTOCOL_VERSION {
                    value(CapsReportV3 {
                        device_id: self.info.device_id.clone(),
                        drivers,
                        sandbox: parse(value(arr_sandbox::effective_caps(
                            self.sandbox.as_deref(),
                        ))?)?,
                        account_labels: Vec::new(),
                    })
                } else if req.method == CAPS_REPORT {
                    value(CapsReport {
                        device_id: self.info.device_id.clone(),
                        drivers,
                    })
                } else {
                    value(drivers)
                }
            }
            PROBE_LIVE => {
                let req: LiveProbeRequest = parse(params)?;
                if !req.confirmed {
                    return Err(arr_cnp::rpc::remote_redispatch_required(
                        "Confirm the live probe",
                    ));
                }
                let _limit = self.probes.try_acquire().map_err(|_| busy())?;
                let dir = tempfile::tempdir_in(&self.root)
                    .map_err(io_error("Could not isolate live probe"))?;
                let run = RunStart {
                    span_id: String::new(),
                    driver_id: req.driver_id,
                    model: req.model,
                    effort: Effort::Medium,
                    prompt: PROMPT.into(),
                    write_scope: WriteScope::ReadOnly,
                    allowed_paths: None,
                    workspace_ref: None,
                };
                let Invocation {
                    spec,
                    parser,
                    file_prompt,
                } = self.drivers.invocation(&run, dir.path(), LIVE_TIMEOUT)?;
                let _prompt = file_prompt
                    .map(|text| PromptFile::stage_probe(dir.path(), text))
                    .transpose()?;
                let lines = collect_probe_output(&self.supervisor, spec, &[]).await?;
                value(LiveProbeResult {
                    ok: successful_reply(parser, &lines),
                    probed_at: now_utc_ms(),
                })
            }
            RUN_CANCEL | TASK_CANCEL | JOB_CANCEL => {
                let req: RunCancel = parse(params)?;
                self.cancel(owner, &req.span_id, req.reason).await?;
                value(())
            }
            TASK_READBACK | TASK_EVENTS | JOB_READBACK | JOB_EVENTS => {
                let req: SpanRequest = parse(params)?;
                let mut status = Workspace::new(&self.root, owner, &req.span_id)?
                    .readback()
                    .await?;
                if status.state == RunState::Running && !self.is_active(owner, &req.span_id).await {
                    status.state = RunState::ResultUnknown;
                }
                value(status)
            }
            SYNC_BUNDLE | WORKSPACE_PREPARE => {
                let req: SyncBundle = parse(params)?;
                let workspace = Workspace::new(&self.root, owner, &req.span_id)?;
                let _lock = self.workspace_ops.lock().await;
                value(workspace.sync(req).await?)
            }
            arr_kernel_api::context::CONTEXT_SUPPORTED
                if protocol_at_least(protocol, PROTOCOL_VERSION) =>
            {
                value(true)
            }
            BUNDLE_PUT | BUNDLE_ACK | BUNDLE_COMMIT
                if params.get("key").is_some() || params.get("bundle_id").is_some() =>
            {
                let lock = self.workspace_ops.clone().lock_owned().await;
                let root = self.root.clone();
                let owner = owner.to_owned();
                let method = req.method;
                let gc = self.context_gc.clone();
                tokio::task::spawn_blocking(move || {
                    let _lock = lock;
                    gc.if_due(&root, std::time::SystemTime::now())?;
                    crate::context::request(&root, &owner, &method, params)
                })
                .await
                .map_err(|_| wire::offline())?
            }
            BUNDLE_PUT => {
                let req: BundlePut = parse(params)?;
                let workspace = Workspace::new(&self.root, owner, &req.manifest.span_id)?;
                let _lock = self.workspace_ops.lock().await;
                value(workspace.put(req).await?)
            }
            BUNDLE_ACK | BUNDLE_COMMIT => {
                let manifest: BundleManifest = parse(params)?;
                let workspace = Workspace::new(&self.root, owner, &manifest.span_id)?;
                let _lock = self.workspace_ops.lock().await;
                if req.method == BUNDLE_ACK {
                    value(workspace.ack(&manifest).await?)
                } else {
                    value(workspace.commit(&manifest).await?)
                }
            }
            FETCH_DIFF => {
                let req: FetchDiff = parse(params)?;
                let _lock = self.workspace_ops.lock().await;
                value(
                    Workspace::new(&self.root, owner, &req.span_id)?
                        .diff()
                        .await?,
                )
            }
            HARVEST_BUNDLE | WORKSPACE_COLLECT => {
                let req: HarvestBundle = parse(params)?;
                let _lock = self.workspace_ops.lock().await;
                value(
                    Workspace::new(&self.root, owner, &req.span_id)?
                        .harvest(req.offset)
                        .await?,
                )
            }
            WORKSPACE_DISCARD => {
                let req: SpanRequest = parse(params)?;
                let lock = self.workspace_ops.clone().lock_owned().await;
                if self.is_active(owner, &req.span_id).await {
                    return Err(busy());
                }
                let workspace = Workspace::new(&self.root, owner, &req.span_id)?;
                tokio::task::spawn_blocking(move || {
                    let _lock = lock;
                    workspace.discard()
                })
                .await
                .map_err(|_| wire::offline())??;
                value(())
            }
            _ => Err(AppError::not_implemented(&req.method)),
        }
    }

    async fn is_active(&self, owner: &str, id: &str) -> bool {
        self.active
            .lock()
            .await
            .contains_key(&(owner.into(), id.into()))
    }

    async fn cancel(&self, owner: &str, id: &str, reason: AbortReason) -> Result<(), AppError> {
        let mut finished = {
            let active = self.active.lock().await;
            let run = active
                .get(&(owner.into(), id.into()))
                .ok_or_else(|| AppError::new(ErrorCode::RunNotActive, "Node task is not active"))?;
            run.stop.send_if_modified(|value| {
                if value.is_some() {
                    false
                } else {
                    *value = Some(reason);
                    true
                }
            });
            run.finished.clone()
        };
        let result = finished
            .wait_for(Option::is_some)
            .await
            .map_err(|_| wire::offline())?;
        result.as_ref().cloned().ok_or_else(wire::offline)?
    }

    async fn start(
        self: &Arc<Self>,
        owner: &str,
        run: RunStart,
        sandbox: Option<Sandbox>,
        events: mpsc::Sender<NodeEvent>,
    ) -> Result<RunStatus, AppError> {
        let lock = self.workspace_ops.lock().await;
        let workspace = Workspace::new(&self.root, owner, &run.span_id)?;
        if workspace.readback().await.is_ok() {
            return Err(AppError::new(
                ErrorCode::RemoteResultUnknown,
                "Span already accepted; read back its status",
            ));
        }
        let permit = self.slots.clone().try_acquire_owned().map_err(|_| busy())?;
        let cwd = workspace.checkout();
        let Invocation {
            spec,
            parser,
            file_prompt,
        } = self.drivers.run_invocation(&run, &cwd, sandbox.as_ref())?;
        if let Some(paths) = &run.allowed_paths {
            crate::git::check_scope(&cwd, paths)?;
        }
        workspace.begin(&run).await?;
        let spawn = async {
            let prompt = file_prompt
                .map(|text| workspace.stage_prompt(text))
                .transpose()?;
            let (spec, guard) = if let Some(sandbox) = sandbox {
                let prompt_path = cwd.with_file_name("prompt.txt");
                let (spec, guard) = sandbox
                    .wrap(
                        &self.root,
                        spec,
                        run.write_scope == WriteScope::WorkspaceWrite,
                        prompt.as_ref().map(|_| prompt_path.as_path()),
                        false,
                    )
                    .await?;
                (spec, Some(guard))
            } else {
                (spec, None)
            };
            let child = self.supervisor.spawn(spec).await?;
            Ok::<_, AppError>((child, prompt, guard))
        };
        let (child, prompt, guard) = match spawn.await {
            Ok(started) => started,
            Err(error) => {
                workspace
                    .save_status(&RunStatus {
                        span_id: run.span_id,
                        state: RunState::Failed,
                        error: Some(error.clone()),
                    })
                    .await?;
                return Err(error);
            }
        };
        let (stop, token) = watch::channel(None);
        let (finished, done) = watch::channel(None);
        let key = (owner.into(), run.span_id.clone());
        self.active.lock().await.insert(
            key.clone(),
            Active {
                stop,
                finished: done,
            },
        );
        let node = self.clone();
        let status = RunStatus {
            span_id: run.span_id.clone(),
            state: RunState::Running,
            error: None,
        };
        tokio::spawn(async move {
            let _permit = permit;
            let mut worker = Execution {
                child,
                workspace,
                run,
                parser: parser.create(),
                events,
                token,
            };
            let mut result = worker.execute().await;
            if guard.is_some() && result.as_ref().is_ok_and(|exit| exit.code == Some(125)) {
                result = Err(sandbox::unavailable());
            }
            drop(prompt);
            let receipt = guard
                .filter(|_| result.is_ok())
                .and_then(|guard| guard.receipt(&node.identity, key.1.clone(), false).ok());
            let (state, error, exit) = match result {
                Ok(exit) if exit.code == Some(0) => (RunState::Succeeded, None, Some(exit)),
                Ok(exit) => (RunState::Failed, None, Some(exit)),
                Err(error) => {
                    let cancelled = matches!(
                        error.code,
                        ErrorCode::CancelledByUser | ErrorCode::InterruptGuardTriggered
                    );
                    (
                        if cancelled {
                            RunState::Cancelled
                        } else {
                            RunState::Failed
                        },
                        Some(error),
                        None,
                    )
                }
            };
            let status = RunStatus {
                span_id: key.1.clone(),
                state,
                error: error.clone(),
            };
            let saved = worker.workspace.save_status(&status).await;
            node.active.lock().await.remove(&key);
            let cleanup = error
                .as_ref()
                .filter(|error| error.code == ErrorCode::ProcessSpawnFailed);
            finished.send_replace(Some(cleanup.map_or(Ok(()), |error| Err(error.clone()))));
            let terminal = RunEvent {
                span_id: key.1,
                events: Vec::new(),
                raw: None,
                exit,
                error: saved.err().or(error),
            };
            let _ =
                tokio::time::timeout(WRITE_LIMIT, worker.events.send((terminal, receipt))).await;
        });
        drop(lock);
        Ok(status)
    }
}

struct Execution {
    child: SupervisedChild,
    workspace: Workspace,
    run: RunStart,
    parser: Box<dyn StreamParser>,
    events: mpsc::Sender<NodeEvent>,
    token: watch::Receiver<Option<AbortReason>>,
}

impl Execution {
    async fn execute(&mut self) -> Result<ExitInfo, AppError> {
        let mut lines = self.child.lines().ok_or_else(wire::offline)?;
        let cwd = self.workspace.checkout();
        let result = tokio::select! {
            biased;
            Ok(reason) = self.token.wait_for(Option::is_some) => Err(cancel_error(*reason)),
            result = Self::drain(&cwd, &self.run, &mut *self.parser, &self.events, &mut lines) => result,
        };
        if let Err(error) = result {
            drop(lines);
            self.child.kill_tree().await?;
            return Err(error);
        }
        let exit = self.child.wait().await?;
        if let Some(reason) = *self.token.borrow() {
            return Err(cancel_error(Some(reason)));
        }
        if exit.code == Some(0) && self.run.write_scope == WriteScope::WorkspaceWrite {
            self.workspace
                .capture(self.run.allowed_paths.as_deref())
                .await?;
        }
        Ok(exit)
    }

    async fn drain(
        cwd: &Path,
        run: &RunStart,
        parser: &mut dyn StreamParser,
        events: &mpsc::Sender<NodeEvent>,
        lines: &mut mpsc::Receiver<Result<RawLine, AppError>>,
    ) -> Result<(), AppError> {
        parser.set_work_dir(cwd);
        while let Some(raw) = lines.recv().await {
            let raw = raw?;
            let parsed = parser.feed(&raw);
            if let Some(hit) = parser
                .take_tool_operands()
                .into_iter()
                .find_map(|operand| match operand {
                    ToolOperand::Command(cmd) => scan_command(&cmd, cwd),
                    ToolOperand::WritePath(path) => scan_path(&path, true, cwd),
                })
                .or_else(|| parsed.iter().find_map(|event| scan_tool_call(event, cwd)))
            {
                return Err(hit.error());
            }
            if run.write_scope == WriteScope::ReadOnly
                && parsed.iter().any(|event| {
                    matches!(
                        event,
                        AgentEvent::ToolCall {
                            shape: arr_cnp::execution::ShapeType::File,
                            ..
                        }
                    )
                })
            {
                return Err(AppError::new(
                    ErrorCode::InterruptGuardTriggered,
                    "D16 blocked a file write in read-only mode",
                ));
            }
            send_event(events, run, Some(raw), parsed).await?;
        }
        let parsed = parser.finish();
        if !parsed.is_empty() {
            send_event(
                events,
                run,
                Some(RawLine {
                    stream: TranscriptStream::Meta,
                    bytes: Vec::new(),
                    received_at: now_utc_ms(),
                }),
                parsed,
            )
            .await?;
        }
        Ok(())
    }
}

async fn send_event(
    sender: &mpsc::Sender<NodeEvent>,
    run: &RunStart,
    raw: Option<RawLine>,
    events: Vec<AgentEvent>,
) -> Result<(), AppError> {
    sender
        .send((
            RunEvent {
                span_id: run.span_id.clone(),
                events,
                raw,
                exit: None,
                error: None,
            },
            None,
        ))
        .await
        .map_err(|_| wire::offline())
}

fn cancel_error(reason: Option<AbortReason>) -> AppError {
    let code = match reason {
        Some(AbortReason::InterruptGuard) => ErrorCode::InterruptGuardTriggered,
        Some(AbortReason::Timeout) => ErrorCode::ProcessTimeout,
        _ => ErrorCode::CancelledByUser,
    };
    AppError::new(code, "Node execution stopped")
}

fn busy() -> AppError {
    AppError::new(ErrorCode::NodeUnavailable, "Node is busy")
}

async fn stopped(stop: &mut watch::Receiver<bool>) {
    let _ = stop.wait_for(|stop| *stop).await;
}

async fn bounded(
    call: impl std::future::Future<Output = Result<(), AppError>>,
) -> Result<(), AppError> {
    tokio::time::timeout(WRITE_LIMIT, call)
        .await
        .map_err(|_| wire::offline())?
}

pub async fn serve_stdio(node: Arc<Node>, stop: watch::Receiver<bool>) -> Result<(), AppError> {
    let wire = Wire::new(tokio::io::stdin(), tokio::io::stdout());
    node.session(wire, None, true, stop).await
}
