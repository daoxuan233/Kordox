mod bridge;
mod filter;
mod namespace;

use super::{paths, private_dir, wire, HostSandbox};
use crate::{
    denied,
    proxy::{ConnectPolicy, ConnectProxy},
    FsStrength, NetEnforce, NetNeed, PreparedSandbox, SandboxCaps, SandboxKind, SandboxPolicy,
    PROBE_VERSION,
};
use arr_kernel_api::{exec::SpawnSpec, AppError};
use filter::Sockets;
use rustix::fs::{open, Dir, Mode, OFlags};
use serde::{Deserialize, Serialize};
use std::{
    ffi::OsString,
    io::{self, Read, Write},
    net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream},
    os::fd::AsRawFd,
    os::unix::net::{UnixListener, UnixStream},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};
use tokio::task::JoinHandle;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Profile {
    policy: SandboxPolicy,
    strength: FsStrength,
    abi: u8,
    proxy: Option<(PathBuf, u16)>,
    nonce: String,
}

pub(super) struct Resources(Option<JoinHandle<()>>);

impl Drop for Resources {
    fn drop(&mut self) {
        if let Some(task) = &self.0 {
            task.abort();
        }
    }
}

fn probe_child(carrier: &Path, strong: bool) -> io::Result<u8> {
    let dir = private_dir()?;
    let mut child = Command::new(carrier)
        .arg(if strong {
            "--probe-strong"
        } else {
            "--probe-standard"
        })
        .env_clear()
        .current_dir("/")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    if strong {
        let mut input = child.stdin.take().ok_or(io::ErrorKind::BrokenPipe)?;
        if input
            .write_all(dir.path().as_os_str().as_encoded_bytes())
            .is_err()
        {
            drop(input);
            let _ = child.wait();
            return Err(io::ErrorKind::BrokenPipe.into());
        }
    }
    let output = child.wait_with_output()?;
    match output.stdout.as_slice() {
        [abi] if output.status.success() && *abi >= 3 => Ok(*abi),
        _ => Err(io::ErrorKind::Unsupported.into()),
    }
}

pub(super) fn probe(carrier: &Path) -> Result<SandboxCaps, AppError> {
    // A denied mount after a successful unshare is not Strong. Retry from a
    // fresh process so no partially configured namespace reaches Standard.
    let (abi, strong) = match probe_child(carrier, true) {
        Ok(abi) => (abi, true),
        Err(_) => (
            probe_child(carrier, false)
                .map_err(|_| denied("SANDBOX_UNAVAILABLE: Landlock v3 or seccomp probe failed"))?,
            false,
        ),
    };
    Ok(SandboxCaps {
        kind: SandboxKind::Landlock,
        fs: if strong {
            FsStrength::Strong
        } else {
            FsStrength::Standard
        },
        net: if strong {
            NetEnforce::ProxyOnly
        } else {
            NetEnforce::DenyAll
        },
        local_sockets: strong,
        landlock_abi: Some(abi),
        userns: strong,
        probe_version: PROBE_VERSION,
    })
}

fn random_port() -> io::Result<u16> {
    Ok(TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?
        .local_addr()?
        .port())
}

pub(super) fn prepare(
    host: &HostSandbox,
    policy: &SandboxPolicy,
    caps: &SandboxCaps,
    directory: &Path,
    nonce: &str,
) -> Result<(Vec<u8>, Resources, Option<SocketAddr>), AppError> {
    read_roots(policy).map_err(|_| denied("Invalid or conflicting Linux system grants"))?;
    let mut resources = Resources(None);
    let mut profile = Profile {
        policy: policy.clone(),
        strength: caps.fs,
        abi: caps
            .landlock_abi
            .ok_or_else(|| denied("Missing Landlock ABI"))?,
        proxy: None,
        nonce: nonce.to_owned(),
    };
    let mut endpoint = None;
    if let NetNeed::Proxy { allow_hosts } = &policy.net {
        let rules = ConnectPolicy::new(allow_hosts).map_err(|_| denied("Invalid proxy rules"))?;
        let audit = host.on_denied.clone();
        let proxy = ConnectProxy::new(rules, move |event| audit(event));
        let socket = directory.join("proxy");
        let port = random_port().map_err(|_| denied("Cannot allocate bridge port"))?;
        resources.0 =
            Some(bridge::listen(&socket, proxy).map_err(|_| denied("Proxy unavailable"))?);
        profile.proxy = Some((socket, port));
        endpoint = Some(SocketAddr::from((Ipv4Addr::LOCALHOST, port)));
    }
    let bytes = serde_json::to_vec(&profile).map_err(|_| denied("Cannot encode Linux profile"))?;
    Ok((bytes, resources, endpoint))
}

pub(super) fn wrap(
    mut spec: SpawnSpec,
    carrier: &Path,
    resources: &Resources,
    _: &PreparedSandbox,
) -> Result<SpawnSpec, AppError> {
    if resources.0.as_ref().is_some_and(JoinHandle::is_finished) {
        return Err(denied("Sandbox proxy stopped"));
    }
    spec.program = carrier.to_owned();
    spec.args.push("--launch".into());
    Ok(spec)
}

fn standard_probe() -> io::Result<u8> {
    let abi = filter::landlock(&[], &[], None)?;
    filter::seccomp(Sockets::None)?;
    let socket = TcpListener::bind((Ipv4Addr::LOCALHOST, 0));
    if socket.err().and_then(|e| e.raw_os_error()) != Some(1) {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    UnixStream::pair()?;
    Ok(abi)
}

fn strong_probe() -> io::Result<u8> {
    let mut dir = String::new();
    io::stdin().take(4096).read_to_string(&mut dir)?;
    let socket = Path::new(&dir).join("probe");
    let listener = UnixListener::bind(&socket)?;
    listener.set_nonblocking(true)?;
    namespace::isolate(std::iter::empty(), Some(&socket))?;
    let port = random_port()?;
    let mut bridge = bridge::start(port)?;
    let result = (|| {
        let abi = filter::landlock(&[], &[], None)?;
        filter::seccomp(Sockets::Loopback)?;
        let limit = Duration::from_secs(2);
        let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
        let mut tcp = TcpStream::connect_timeout(&addr, limit)?;
        tcp.write_all(b"x")?;
        let start = Instant::now();
        let mut unix = loop {
            match listener.accept() {
                Ok((stream, _)) => break stream,
                Err(e) if e.kind() == io::ErrorKind::WouldBlock && start.elapsed() < limit => {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(e) => return Err(e),
            }
        };
        unix.set_read_timeout(Some(limit))?;
        let mut byte = [0];
        unix.read_exact(&mut byte)?;
        if byte != *b"x" {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(abi)
    })();
    let _ = bridge.kill();
    let _ = bridge.wait();
    result
}

const SYSTEM_READ: &[&str] = &[
    "/usr/bin",
    "/usr/lib",
    "/usr/lib64",
    "/usr/share",
    "/bin",
    "/lib",
    "/lib64",
    "/etc/ld.so.cache",
    "/dev/urandom",
    "/dev/zero",
];

fn read_roots(policy: &SandboxPolicy) -> io::Result<Vec<PathBuf>> {
    let mut read = policy.read_roots.clone();
    for system in SYSTEM_READ {
        match Path::new(system).canonicalize() {
            Ok(root) => read.push(root),
            Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
            Err(err) => return Err(err),
        }
    }
    for deny in &policy.deny_roots {
        if paths::overlaps(Path::new("/dev/null"), deny)
            || read.iter().any(|root| paths::overlaps(root, deny))
        {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
    }
    read.sort_unstable();
    read.dedup();
    Ok(read)
}

fn launch(args: impl Iterator<Item = OsString>) -> io::Result<()> {
    let (launch, live) = wire::decode(args)?;
    let profile: Profile =
        serde_json::from_str(&launch.profile).map_err(|_| io::ErrorKind::PermissionDenied)?;
    let policy = &launch.policy;
    let strong = profile.strength == FsStrength::Strong;
    let proxy = profile.proxy.as_ref();
    if profile.nonce != launch.nonce
        || profile.policy != *policy
        || paths::normalize_policy(policy).map_err(|_| io::ErrorKind::PermissionDenied)? != *policy
        || !matches!(profile.strength, FsStrength::Strong | FsStrength::Standard)
        || profile.strength < policy.min_fs
        || profile.abi < 3
        || proxy.is_some() != matches!(policy.net, NetNeed::Proxy { .. })
        || (!strong && (proxy.is_some() || policy.local_sockets))
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    paths::validate(policy, &std::env::current_exe()?)
        .map_err(|_| io::ErrorKind::PermissionDenied)?;
    let read = read_roots(policy)?;
    let mut port = None;
    let mut sockets = Sockets::None;
    if strong {
        namespace::isolate(
            read.iter().chain(&policy.write_roots),
            proxy.map(|(path, _)| path.as_path()),
        )?;
        if let Some((_, number)) = proxy {
            // The forwarder outlives exec, not the target (PDEATHSIG).
            let _forwarder = bridge::start(*number)?;
            if profile.abi >= 4 && !policy.local_sockets {
                port = Some(*number);
            }
        }
        if proxy.is_some() || policy.local_sockets {
            sockets = Sockets::Loopback;
        }
    }
    if filter::landlock(&read, &policy.write_roots, port)? != profile.abi {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    filter::seccomp(sockets)?;
    wire::exec(launch, live)
}

pub(super) fn run() -> io::Result<()> {
    // Refuse inherited handles: already-open network or writable file
    // descriptors would bypass both the socket and path rules.
    let dir = open(
        "/proc/self/fd",
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
        Mode::empty(),
    )?;
    let self_fd = dir.as_raw_fd().to_string();
    for entry in Dir::new(dir)? {
        let entry = entry?;
        let bytes = entry.file_name().to_bytes();
        if matches!(bytes, b"." | b".." | b"0" | b"1" | b"2") || bytes == self_fd.as_bytes() {
            continue;
        }
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let mut args = std::env::args_os();
    match args.nth(1).as_deref().and_then(|arg| arg.to_str()) {
        Some("--probe-standard") => io::stdout().write_all(&[standard_probe()?]),
        Some("--probe-strong") => io::stdout().write_all(&[strong_probe()?]),
        Some("--forwarder") => bridge::forward(),
        Some("--launch") => launch(args),
        _ => Err(io::ErrorKind::InvalidInput.into()),
    }
}
