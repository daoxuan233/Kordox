use crate::transport::wire::wire::{offline, Session, Wire};
use arr_cnp::{
    crypto::fingerprint,
    node::{DriverProbeResult, NodeInfo, ProtocolOffer, HEALTH_PING, NODE_INFO},
    rpc::{advertised_protocol, check_protocol, version_unsupported, SUPPORTED_PROTOCOLS},
};
use arr_kernel_api::exec::{ExecServices, PipeSpec, SpawnSpec, StdinInput, StdinPlan};
use arr_types::error::{AppError, ErrorCode};
use arr_types::{
    clock::now_utc_ms,
    environment::{env_plan, EnvConfig, EnvStrip},
    runner::{
        contract::{AgentInvokeRequest, ParserId, RunProfile},
        probe::version,
    },
};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};

use super::cnp::{node_info_record, CnpTransport};
use crate::{
    devices::DeviceAddSshReq,
    storage::{
        repo::devices::{DeviceEndpoint, DeviceRecord, SshMode},
        Storage,
    },
};

pub struct SshTransport(pub(super) CnpTransport);

pub(super) fn endpoint_id(target: &str, port: Option<u16>) -> String {
    arr_cnp::crypto::sha256(format!("ssh:{target}:{}", port.unwrap_or_default()).as_bytes())
}

impl SshTransport {
    pub fn with_exec(mut self, exec: arr_kernel_api::exec::ExecServices) -> Self {
        self.0.exec = std::sync::Arc::new(arc_swap::ArcSwap::from_pointee(exec));
        self
    }

    pub fn new(storage: Storage, data: &Path) -> Self {
        Self(CnpTransport::new(
            storage,
            data,
            super::cnp::Channel::Ssh(PathBuf::from("ssh")),
        ))
    }

    pub fn with_ssh_program(mut self, program: impl Into<PathBuf>) -> Self {
        self.0.channel = super::cnp::Channel::Ssh(program.into());
        self
    }

    pub async fn add_device(&self, req: DeviceAddSshReq) -> Result<DeviceRecord, AppError> {
        let mode = req.mode.unwrap_or_default();
        let endpoint = DeviceEndpoint::Ssh {
            target: req.target.clone(),
            port: req.port,
            mode,
        };
        endpoint.validate()?;
        let program = self.0.ssh_program()?;
        let name = req.display_name.unwrap_or_else(|| req.target.clone());
        let default_record = || DeviceRecord {
            id: endpoint_id(&req.target, req.port),
            display_name: name.clone(),
            os: req.os.clone().unwrap_or_else(|| "linux".into()),
            arch: req.arch.clone().unwrap_or_else(|| "unknown".into()),
            endpoint: endpoint.clone(),
            pubkey: None,
            enabled: true,
            last_seen_at: None,
        };
        let (record, probes) = if req.skip_probe == Some(true) {
            (default_record(), None)
        } else if mode == SshMode::Asnode {
            let mut session = session(&self.0.exec(), program, &endpoint).await?;
            let info = checked_info(&mut session, None).await?;
            self.0
                .storage
                .record_cnp_protocol(&info.device_id, session.protocol())
                .await?;
            session.check_hello(&info).await?;
            check(&mut session).await?;
            let probes = super::cnp::probe(&mut session, &info.device_id).await?;
            let mut record = node_info_record(info, endpoint);
            record.display_name = name;
            (record, Some(probes))
        } else {
            let mut record = default_record();
            let result = direct_probe(&self.0.exec(), program, &record.endpoint).await?;
            if result.is_empty() {
                return Err(AppError::new(
                    ErrorCode::ExecutableNotFound,
                    "No matching CLI was found over SSH",
                ));
            }
            record.last_seen_at = Some(now_utc_ms());
            (record, Some(result))
        };
        self.0.storage.upsert_device(record, probes).await
    }
}

pub(super) async fn session(
    exec: &ExecServices,
    program: &Path,
    endpoint: &DeviceEndpoint,
) -> Result<Session, AppError> {
    let mut args = options(endpoint)?;
    args.extend(["asnode".into(), "--stdio".into()]);
    let pipes = exec
        .process()?
        .open_pipes(PipeSpec {
            program: program.to_owned(),
            args,
            cwd: None,
            remove_env: vec![],
            set_env: vec![],
        })
        .map_err(|_| offline())?;
    Ok(Session::new(Wire::new(pipes.stdout, pipes.stdin)))
}

pub(super) async fn checked_info(
    session: &mut Session,
    expected: Option<&str>,
) -> Result<NodeInfo, AppError> {
    let info: NodeInfo = session
        .call(
            NODE_INFO,
            ProtocolOffer {
                protocols: SUPPORTED_PROTOCOLS
                    .iter()
                    .map(|value| (*value).into())
                    .collect(),
            },
        )
        .await?;
    if fingerprint(&info.pubkey)? != info.device_id
        || expected.is_some_and(|key| key != info.pubkey)
    {
        return Err(arr_cnp::crypto::auth_error());
    }
    let selected = advertised_protocol(&info.protocol_version, &info.protocols)
        .ok_or_else(version_unsupported)?;
    check_protocol(selected, &info.protocol_version, &info.protocols)?;
    session.set_stdio_protocol(selected);
    Ok(info)
}

pub(super) async fn check(session: &mut Session) -> Result<(), AppError> {
    let reply: arr_cnp::node::HealthPong = session.call(HEALTH_PING, ()).await?;
    check_protocol(
        session.protocol(),
        &reply.protocol_version,
        &reply.protocols,
    )
}

fn options(endpoint: &DeviceEndpoint) -> Result<Vec<String>, AppError> {
    endpoint.validate()?;
    let DeviceEndpoint::Ssh { target, port, .. } = endpoint else {
        return Err(crate::transport::wire::wire::protocol_error());
    };
    let mut args: Vec<_> = [
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=8",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "ClearAllForwardings=yes",
        "-o",
        "ForwardAgent=no",
        "-o",
        "PermitLocalCommand=no",
        "-o",
        "RemoteCommand=none",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=2",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect();
    if let Some(port) = port {
        args.extend(["-p".into(), port.to_string()]);
    }
    args.extend(["--".into(), target.clone()]);
    Ok(args)
}

pub(super) async fn direct_probe(
    exec: &ExecServices,
    program: &Path,
    endpoint: &DeviceEndpoint,
) -> Result<Vec<DriverProbeResult>, AppError> {
    exec.process()?;
    let mut rows = Vec::new();
    let catalog = exec.drivers()?.drivers()?;
    for (id, driver) in catalog {
        let command = driver["command"]
            .as_str()
            .ok_or_else(crate::transport::wire::wire::protocol_error)?;
        let spec = spec(
            program,
            endpoint,
            [command.to_owned(), "--version".into()],
            Duration::from_secs(12),
        )?;
        let Ok(lines) = exec.probe(spec, &[]).await else {
            continue;
        };
        let providers = serde_json::from_value(driver["supportsProviders"].clone())
            .map_err(|_| crate::transport::wire::wire::protocol_error())?;
        rows.push(DriverProbeResult {
            driver_id: id,
            resolved_path: command.into(),
            version: version(&lines),
            models: Vec::new(),
            providers,
            last_probed_at: now_utc_ms(),
        });
    }
    Ok(rows)
}

pub(super) fn direct_run(
    program: &Path,
    endpoint: &DeviceEndpoint,
    req: &AgentInvokeRequest,
    prompt: Vec<u8>,
) -> Result<(SpawnSpec, ParserId), AppError> {
    if req.profile != RunProfile::ReadOnlyChat
        || !arr_types::drivers::valid_model(&req.resolved.cli_model)
    {
        return Err(AppError::new(
            ErrorCode::ExecutionModeForbidden,
            "Direct SSH requires a read-only driver and valid model",
        ));
    }
    let model = req.resolved.cli_model.as_str();
    if model.contains(['+', ':']) {
        // SSH hands these tokens to the remote shell. Keep the token alphabet
        // shared by Windows and POSIX shells and never interpolate the prompt.
        return Err(AppError::new(
            ErrorCode::UnsafeArgument,
            "Unsupported model token for direct SSH",
        ));
    }
    let unavailable = || {
        AppError::new(
            ErrorCode::ExecutionModeForbidden,
            "Driver has no direct SSH read-only profile",
        )
    };
    // Direct SSH and the node use the immutable catalogue, never shell text from the peer.
    let catalog = arr_types::catalog::builtin_drivers().map_err(|_| unavailable())?;
    let driver = catalog
        .get(&req.resolved.executable)
        .ok_or_else(unavailable)?;
    let invoke = &driver["invoke"];
    let profile = &driver["profiles"]["readonly-chat"];
    if invoke["prompt"]["mode"] != "stdin" || !profile.is_object() {
        return Err(unavailable());
    }
    let parser = serde_json::from_value(invoke["parser"].clone()).map_err(|_| unavailable())?;
    let mut args = vec![driver["command"]
        .as_str()
        .ok_or_else(unavailable)?
        .to_owned()];
    for part in [
        &invoke["baseArgs"],
        &profile["extraArgs"],
        &profile["nodeTail"],
    ] {
        for arg in part.as_array().into_iter().flatten() {
            let arg = arg.as_str().ok_or_else(unavailable)?;
            args.push(if arg.is_empty() {
                "\"\"".into()
            } else {
                arg.replace("{cliModel}", model)
            });
        }
    }
    if let Some(marker) = invoke["prompt"]["argMarker"].as_str() {
        args.push(marker.to_owned());
    }
    if args
        .iter()
        .any(|arg| arg != "\"\"" && !arr_types::template::text_ok(arg))
    {
        return Err(unavailable());
    }
    let mut spec = spec(program, endpoint, args, req.resolved.timeout)?;
    spec.stdin = StdinPlan::WriteAndClose(StdinInput::Bytes(prompt));
    Ok((spec, parser))
}

fn spec(
    program: &Path,
    endpoint: &DeviceEndpoint,
    command: impl IntoIterator<Item = String>,
    timeout: Duration,
) -> Result<SpawnSpec, AppError> {
    let (env, _) = env_plan(&EnvStrip::default(), &EnvConfig::default())?;
    let mut spec = SpawnSpec::new(program.into(), std::env::temp_dir(), env);
    spec.args = options(endpoint)?
        .into_iter()
        .chain(command)
        .map(Into::into)
        .collect();
    spec.timeout = timeout;
    Ok(spec)
}
