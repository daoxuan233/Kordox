use arr_cnp::{
    crypto::fingerprint,
    error::{AppError, ErrorCode},
    node::{DriverProbeResult, NodeInfo, HEALTH_PING, NODE_INFO},
    rpc::PROTOCOL_VERSION,
};
use arr_drivers::{
    catalog,
    clock::now_utc_ms,
    environment::{env_plan, EnvConfig, EnvStrip},
    runner::{
        contract::{AgentInvokeRequest, ParserId, RunProfile},
        probe::{collect_probe_output, version},
        supervisor::{ProcessSupervisor, SpawnSpec, StdinInput, StdinPlan},
    },
};
use asnode::wire::{offline, Session, Wire};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::process::{Child, Command};

use super::cnp::{node_info_record, CnpTransport};
use crate::{
    devices::DeviceAddSshReq,
    storage::{
        repo::devices::{DeviceEndpoint, DeviceRecord, SshMode},
        Storage,
    },
};

pub struct SshTransport(pub(super) CnpTransport);

impl SshTransport {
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
        let default_id = arr_cnp::crypto::sha256(
            format!("ssh:{}:{}", req.target, req.port.unwrap_or_default()).as_bytes(),
        );
        let program = self.0.ssh_program()?;
        let name = req.display_name.unwrap_or_else(|| req.target.clone());
        let default_record = || DeviceRecord {
            id: default_id,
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
            let mut session = session(program, &endpoint).await?;
            let info = checked_info(&mut session, None).await?;
            let probes = super::cnp::probe(&mut session).await?;
            let mut record = node_info_record(info, endpoint);
            record.display_name = name;
            (record, Some(probes))
        } else {
            let mut record = default_record();
            let result = direct_probe(program, &record.endpoint).await?;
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
    program: &Path,
    endpoint: &DeviceEndpoint,
) -> Result<Session, AppError> {
    let mut args = options(endpoint)?;
    args.extend(["asnode".into(), "--stdio".into()]);
    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| offline())?;
    let wire = pipes(&mut child)?;
    Ok(Session::new(wire).with_ssh(child))
}

fn pipes(child: &mut Child) -> Result<Wire, AppError> {
    let read = child.stdout.take().ok_or_else(offline)?;
    let write = child.stdin.take().ok_or_else(offline)?;
    Ok(Wire::new(read, write))
}

pub(super) async fn checked_info(
    session: &mut Session,
    expected: Option<&str>,
) -> Result<NodeInfo, AppError> {
    let info: NodeInfo = session.call(NODE_INFO, ()).await?;
    if info.protocol_version != PROTOCOL_VERSION
        || fingerprint(&info.pubkey)? != info.device_id
        || expected.is_some_and(|key| key != info.pubkey)
    {
        return Err(arr_cnp::crypto::auth_error());
    }
    Ok(info)
}

pub(super) async fn check(session: &mut Session) -> Result<(), AppError> {
    let reply: arr_cnp::node::HealthPong = session.call(HEALTH_PING, ()).await?;
    if reply.protocol_version != PROTOCOL_VERSION {
        return Err(asnode::wire::protocol_error());
    }
    Ok(())
}

fn options(endpoint: &DeviceEndpoint) -> Result<Vec<String>, AppError> {
    endpoint.validate()?;
    let DeviceEndpoint::Ssh { target, port, .. } = endpoint else {
        return Err(asnode::wire::protocol_error());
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
    program: &Path,
    endpoint: &DeviceEndpoint,
) -> Result<Vec<DriverProbeResult>, AppError> {
    let supervisor = ProcessSupervisor::new()?;
    let mut rows = Vec::new();
    let catalog = catalog::builtin_drivers().map_err(|_| asnode::wire::protocol_error())?;
    for (id, driver) in catalog {
        let command = driver["command"]
            .as_str()
            .ok_or_else(asnode::wire::protocol_error)?;
        let spec = spec(
            program,
            endpoint,
            [command.to_owned(), "--version".into()],
            Duration::from_secs(12),
        )?;
        let Ok(lines) = collect_probe_output(&supervisor, spec, &[]).await else {
            continue;
        };
        let providers = serde_json::from_value(driver["supportsProviders"].clone())
            .map_err(|_| asnode::wire::protocol_error())?;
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
        || !arr_drivers::drivers::valid_model(&req.resolved.cli_model)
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
    let (args, parser): (&[&str], ParserId) = match req.resolved.executable.as_str() {
        "codex" => (
            &[
                "codex",
                "exec",
                "--json",
                "-m",
                model,
                "--sandbox",
                "read-only",
                "--ignore-user-config",
                "--skip-git-repo-check",
                "-",
            ],
            ParserId::CodexExecJson,
        ),
        "claude" => (
            &[
                "claude",
                "-p",
                "--output-format",
                "stream-json",
                "--verbose",
                "--model",
                model,
                "--permission-mode",
                "plan",
                "--tools",
                "\"\"",
                "--strict-mcp-config",
            ],
            ParserId::ClaudeStreamJson,
        ),
        _ => {
            return Err(AppError::new(
                ErrorCode::ExecutionModeForbidden,
                "Driver has no direct SSH read-only profile",
            ))
        }
    };
    let mut spec = spec(
        program,
        endpoint,
        args.iter().map(|arg| (*arg).into()),
        req.resolved.timeout,
    )?;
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
