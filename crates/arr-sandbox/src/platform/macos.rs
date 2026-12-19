use super::{live, paths, private_dir, wire, HostSandbox};
use crate::{
    denied,
    proxy::{ConnectPolicy, ConnectProxy, ProxyHandle},
    FsStrength, NetEnforce, NetNeed, PreparedSandbox, SandboxCaps, SandboxKind, SandboxPolicy,
    PROBE_VERSION,
};
use arr_kernel_api::{exec::SpawnSpec, AppError};
use rustix::{
    fs::{open, Mode, OFlags},
    net::{sendto, socket, AddressFamily, SendFlags, SocketType},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    ffi::OsString,
    fs,
    io::{self, Read, Write},
    net::{Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener, TcpStream, UdpSocket},
    num::NonZeroU16,
    os::unix::{
        fs::{OpenOptionsExt, PermissionsExt},
        net::{UnixListener, UnixStream},
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

const EXEC: &str = "/usr/bin/sandbox-exec";
const CHECK_TIMEOUT: Duration = Duration::from_secs(5);
const BASE: &str = r#"(version 1)
(deny default)
(allow process-exec)
(allow process-fork)
(allow sysctl-read)
(allow file-read-metadata)
(allow file-read-data (literal "/"))
(allow file-read* (subpath "/usr") (subpath "/System") (subpath "/Library")
    (subpath "/bin") (subpath "/private/var/db") (literal "/dev/urandom"))
(allow file-read* file-write* (literal "/dev/null"))
"#;

fn literal(text: &str) -> io::Result<String> {
    if text.chars().any(char::is_control) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(format!(
        "\"{}\"",
        text.replace('\\', "\\\\").replace('"', "\\\"")
    ))
}

fn render(
    carrier: &Path,
    read: &[PathBuf],
    write: &[PathBuf],
    deny: &[PathBuf],
    nonce: &str,
    proxy_port: Option<NonZeroU16>,
    resources: &Files,
) -> io::Result<Vec<u8>> {
    let mut profile = BASE.as_bytes().to_vec();
    writeln!(profile, "(define span-id {})", literal(nonce)?)?;
    // Seatbelt accepts "localhost", not a numeric IPv4 literal. SC-P must
    // prove it does not also match a non-loopback interface at this port.
    if let Some(port) = proxy_port {
        writeln!(
            profile,
            "(allow network-outbound (remote tcp4 \"localhost:{port}\"))"
        )?;
    }
    let literals = [
        carrier.to_owned(),
        resources.sbpl.clone(),
        resources.sentinel.clone(),
        resources.sbpl.with_file_name(live::NAME),
    ];
    for (op, filter, roots) in [
        ("allow file-read*", "literal", literals.as_slice()),
        ("allow file-read*", "subpath", read),
        ("allow file-read* file-write*", "subpath", write),
        ("deny file-read* file-write*", "subpath", deny),
        (
            "deny file-read* file-write*",
            "literal",
            std::slice::from_ref(&resources.sealed),
        ),
    ] {
        for root in roots {
            let text = root.to_str().ok_or(io::ErrorKind::InvalidData)?;
            writeln!(profile, "({op} ({filter} {}))", literal(text)?)?;
        }
    }
    Ok(profile)
}

pub(super) struct Resources {
    files: Files,
    proxy: Option<ProxyHandle>,
}

fn proxy_port(proxy: &ProxyHandle) -> io::Result<NonZeroU16> {
    NonZeroU16::new(proxy.addr.port())
        .filter(|_| proxy.addr.ip() == Ipv4Addr::LOCALHOST)
        .ok_or_else(|| io::ErrorKind::AddrNotAvailable.into())
}

#[derive(PartialEq, Eq)]
struct Files {
    sbpl: PathBuf,
    sentinel: PathBuf,
    sealed: PathBuf,
}

impl Files {
    fn new(dir: &Path) -> Self {
        Self {
            sbpl: dir.join("span.sbpl"),
            sentinel: dir.join("sentinel"),
            sealed: dir.join("sealed"),
        }
    }

    fn write(&self, profile: &[u8], nonce: &str) -> io::Result<()> {
        for (path, data) in [
            (&self.sbpl, profile),
            (&self.sentinel, nonce.as_bytes()),
            (&self.sealed, b"sealed".as_slice()),
        ] {
            fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o400)
                .open(path)?
                .write_all(data)?;
        }
        Ok(())
    }

    fn from_args(args: &mut impl Iterator<Item = OsString>) -> io::Result<Self> {
        let mut path = |flag: &str| -> io::Result<PathBuf> {
            if args.next().as_deref() != Some(std::ffi::OsStr::new(flag)) {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            Ok(args.next().ok_or(io::ErrorKind::PermissionDenied)?.into())
        };
        let files = Self {
            sbpl: path("--sbpl")?,
            sentinel: path("--sentinel")?,
            sealed: path("--sealed")?,
        };
        let dir = files.sbpl.parent().ok_or(io::ErrorKind::PermissionDenied)?;
        if !dir.is_absolute() || files != Self::new(dir) {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        Ok(files)
    }
}

fn read_private(path: &Path, size: usize) -> io::Result<Vec<u8>> {
    let fd = open(
        path,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )?;
    let file = fs::File::from(fd);
    let meta = file.metadata()?;
    if !meta.is_file() || meta.permissions().mode() & 0o777 != 0o400 || meta.len() != size as u64 {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let mut data = Vec::new();
    file.take(size as u64 + 1).read_to_end(&mut data)?;
    Ok(data)
}

pub(super) async fn prepare(
    host: &HostSandbox,
    policy: &SandboxPolicy,
    caps: &SandboxCaps,
    dir: &Path,
    nonce: &str,
) -> Result<(Vec<u8>, Resources, Option<SocketAddr>), AppError> {
    let proxy = match &policy.net {
        NetNeed::Offline => None,
        NetNeed::Proxy { allow_hosts } => {
            if caps.net != NetEnforce::ProxyOnly || tokio::runtime::Handle::try_current().is_err() {
                return Err(denied("Seatbelt proxy unavailable"));
            }
            let rules =
                ConnectPolicy::new(allow_hosts).map_err(|_| denied("Invalid proxy rules"))?;
            let audit = host.on_denied.clone();
            let handle = ConnectProxy::new(rules, move |event| audit(event))
                .bind()
                .await
                .map_err(|_| denied("Cannot start Seatbelt proxy"))?;
            Some(handle)
        }
    };
    let endpoint = proxy.as_ref().map(|handle| handle.addr);
    let files = Files::new(dir);
    let profile = render(
        &host.carrier,
        &policy.read_roots,
        &policy.write_roots,
        &policy.deny_roots,
        nonce,
        proxy
            .as_ref()
            .map(proxy_port)
            .transpose()
            .map_err(|_| denied("Invalid Seatbelt proxy endpoint"))?,
        &files,
    )
    .map_err(|_| denied("Invalid Seatbelt literal"))?;
    files
        .write(&profile, nonce)
        .map_err(|_| denied("Cannot write Seatbelt profile"))?;
    Ok((profile, Resources { files, proxy }, endpoint))
}

pub(super) fn wrap(
    mut spec: SpawnSpec,
    carrier: &Path,
    resources: &Resources,
    prepared: &PreparedSandbox,
) -> Result<SpawnSpec, AppError> {
    let files = &resources.files;
    for (path, expected) in [
        (&files.sbpl, prepared.profile()),
        (&files.sentinel, prepared.ticket().nonce.as_bytes()),
        (&files.sealed, b"sealed".as_slice()),
    ] {
        if !read_private(path, expected.len()).is_ok_and(|data| data == expected) {
            return Err(denied("Seatbelt span changed"));
        }
    }
    spec.program = carrier.to_owned();
    spec.args = vec![
        "--enter".into(),
        "--sbpl".into(),
        files.sbpl.clone().into(),
        "--sentinel".into(),
        files.sentinel.clone().into(),
        "--sealed".into(),
        files.sealed.clone().into(),
    ];
    if let Some(proxy) = &resources.proxy {
        if proxy.is_finished() {
            return Err(denied("Seatbelt proxy stopped"));
        }
        spec.args.push("--proxy-port".into());
        spec.args.push(proxy.addr.port().to_string().into());
    }
    Ok(spec)
}

// After Span::drop even the profile is gone. Fail in our carrier (125)
// rather than in sandbox-exec's profile loader. Leave stdin untouched for
// the authenticated frame and inode checks inside Seatbelt.
fn enter(args: impl Iterator<Item = OsString>) -> io::Result<()> {
    let args: Vec<_> = args.collect();
    let files = Files::from_args(&mut args.iter().cloned())?;
    if !files
        .sbpl
        .with_file_name(live::NAME)
        .symlink_metadata()?
        .is_file()
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Err(Command::new(EXEC)
        .arg("-f")
        .arg(files.sbpl)
        .arg(std::env::current_exe()?.canonicalize()?)
        .arg("--launch")
        .args(args)
        .env_clear()
        .exec())
}

pub(super) fn probe(carrier: &Path) -> Result<SandboxCaps, AppError> {
    self_check(carrier, None)
        .map_err(|_| denied("SANDBOX_UNAVAILABLE: Seatbelt SC-F or SC-D failed"))?;
    let net = match proxy_check(carrier) {
        Ok(()) => NetEnforce::ProxyOnly,
        Err(err) => {
            tracing::warn!(%err, "Seatbelt SC-P failed; retaining DenyAll");
            NetEnforce::DenyAll
        }
    };
    Ok(SandboxCaps {
        kind: SandboxKind::Seatbelt,
        fs: FsStrength::Standard,
        net,
        local_sockets: false,
        landlock_abi: None,
        userns: false,
        probe_version: PROBE_VERSION,
    })
}

#[derive(Deserialize, Serialize)]
struct Check {
    dir: PathBuf,
    local: Ipv4Addr,
    port: u16,
    other: u16,
    upstream: Option<u16>,
}

impl Check {
    fn report(&self) -> &'static [u8] {
        if self.upstream.is_some() {
            b"SC-F SC-P"
        } else {
            b"SC-F SC-D"
        }
    }
}

// caps() is synchronous, including on a single-threaded Tokio runtime. Drive
// the real proxy independently while sandbox-exec and its child block.
fn proxy_check(carrier: &Path) -> io::Result<()> {
    let carrier = carrier.to_owned();
    std::thread::Builder::new()
        .spawn(move || {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()?
                .block_on(check_tunnel(carrier))
        })?
        .join()
        .map_err(|_| io::Error::other("Seatbelt proxy check stopped"))?
}

async fn check_tunnel(carrier: PathBuf) -> io::Result<()> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let upstream = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let addr = upstream.local_addr()?;
    let mut rules = ConnectPolicy::new(&["localhost".into()])?;
    // The exception belongs only to this probe, never to a prepared span.
    rules.allow_private_endpoint("localhost", addr)?;
    let proxy = ConnectProxy::new(rules, |_| {}).bind().await?;
    let port = proxy_port(&proxy)?;
    let child = async {
        tokio::task::spawn_blocking(move || self_check(&carrier, Some((port, addr.port()))))
            .await
            .map_err(io::Error::other)?
    };
    let serve = async {
        let (mut stream, _) = upstream.accept().await?;
        let mut ping = [0; 4];
        stream.read_exact(&mut ping).await?;
        if &ping != b"ping" {
            return Err(io::ErrorKind::InvalidData.into());
        }
        stream.write_all(b"pong").await
    };
    tokio::time::timeout(CHECK_TIMEOUT, async { tokio::try_join!(child, serve) }).await??;
    Ok(())
}

fn local_address() -> io::Result<Ipv4Addr> {
    let output = Command::new("/sbin/ifconfig")
        .arg("-a")
        .env_clear()
        .output()?;
    if !output.status.success() {
        return Err(io::ErrorKind::AddrNotAvailable.into());
    }
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| {
            let mut words = line.split_whitespace();
            if words.next()? != "inet" {
                return None;
            }
            words.next()?.parse::<Ipv4Addr>().ok()
        })
        .find(|ip| !ip.is_loopback() && !ip.is_unspecified())
        .ok_or(io::ErrorKind::AddrNotAvailable.into())
}

fn self_check(carrier: &Path, proxy: Option<(NonZeroU16, u16)>) -> io::Result<()> {
    let dir = private_dir()?;
    let base = dir.path();
    let ro = base.join("ro");
    let rw = base.join("rw");
    let socket_path = base.join("listener");
    fs::create_dir(&rw)?;
    fs::write(&ro, b"readonly")?;
    fs::write(base.join("hidden"), b"hidden")?;
    let local = local_address()?;
    // A live canary on the same port as the proxy catches versions where
    // "localhost" includes the host's LAN address. Refusal is not EPERM.
    let tcp = match proxy {
        Some((port, _)) => TcpListener::bind((local, port.get()))?,
        None => TcpListener::bind((Ipv4Addr::UNSPECIFIED, 0))?,
    };
    let port = tcp.local_addr()?.port();
    let udp = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, port))?;
    let other = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    let unix = UnixListener::bind(&socket_path)?;
    let check = Check {
        dir: base.to_owned(),
        local,
        port,
        other: other.local_addr()?.port(),
        upstream: proxy.map(|(_, upstream)| upstream),
    };
    let resources = Files::new(base);
    let profile = render(
        carrier,
        &[ro.clone(), socket_path],
        &[rw],
        &[],
        "self-check",
        proxy.map(|(port, _)| port),
        &resources,
    )?;
    resources.write(&profile, "self-check")?;
    let mut child = Command::new(EXEC)
        .arg("-f")
        .arg(resources.sbpl)
        .arg(carrier)
        .arg("--self-check")
        .current_dir("/")
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let input = child.stdin.take().ok_or(io::ErrorKind::BrokenPipe)?;
    let sent = serde_json::to_writer(input, &check);
    let deadline = Instant::now() + CHECK_TIMEOUT;
    while child.try_wait()?.is_none() {
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(io::ErrorKind::TimedOut.into());
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    let output = child.wait_with_output()?;
    sent?;
    tcp.set_nonblocking(true)?;
    other.set_nonblocking(true)?;
    unix.set_nonblocking(true)?;
    udp.set_nonblocking(true)?;
    match tcp.accept() {
        Err(err) if err.kind() == io::ErrorKind::WouldBlock => {}
        Err(err) => return Err(err),
        Ok(_) => {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "Seatbelt TCP canary received a direct connection",
            ))
        }
    }
    if !output.status.success()
        || output.stdout != check.report()
        || fs::read(ro)? != b"readonly"
        || fs::read(base.join("rw/ok"))? != b"ok"
        || other
            .accept()
            .err()
            .is_none_or(|e| e.kind() != io::ErrorKind::WouldBlock)
        || unix
            .accept()
            .err()
            .is_none_or(|e| e.kind() != io::ErrorKind::WouldBlock)
        || udp
            .recv(&mut [0])
            .err()
            .is_none_or(|e| e.kind() != io::ErrorKind::WouldBlock)
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}

fn eperm<T>(result: io::Result<T>) -> io::Result<()> {
    if result.err().and_then(|err| err.raw_os_error()) == Some(1) {
        Ok(())
    } else {
        Err(io::ErrorKind::PermissionDenied.into())
    }
}

fn sc_f(base: &Path) -> io::Result<()> {
    let ro = base.join("ro");
    // Rust's File::set_len exercises ftruncate, not the path syscall.
    // Use the system interpreter with a fixed program, never a shell.
    let status = Command::new("/usr/bin/perl")
        .args(["-e", "exit((!truncate($ARGV[0], 0) && $! == 1) ? 0 : 1)"])
        .arg(&ro)
        .env_clear()
        .status()?;
    if !status.success() {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    for mode in [OFlags::RDONLY, OFlags::WRONLY] {
        eperm(open(&ro, mode | OFlags::TRUNC, Mode::empty()).map_err(Into::into))?;
    }
    eperm(fs::File::open(base.join("hidden")))?;
    fs::write(base.join("rw/ok"), b"ok")?;
    if fs::read(ro)? != b"readonly" {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(())
}

fn sc_network(check: &Check) -> io::Result<()> {
    let lo = Ipv4Addr::LOCALHOST;
    let limit = Duration::from_millis(500);
    let endpoint = SocketAddr::from((lo, check.port));
    if let Some(upstream) = check.upstream {
        // The very same server must be unreachable directly and respond
        // through CONNECT. A TCP handshake or proxy status alone is not proof.
        eperm(TcpStream::connect_timeout(
            &SocketAddr::from((lo, upstream)),
            limit,
        ))?;
        let mut tunnel = TcpStream::connect_timeout(&endpoint, limit)?;
        tunnel.set_read_timeout(Some(limit))?;
        tunnel.set_write_timeout(Some(limit))?;
        write!(tunnel, "CONNECT localhost:{upstream} HTTP/1.1\r\n\r\nping")?;
        const EXPECTED: &[u8] = b"HTTP/1.1 200 Connection Established\r\n\r\npong";
        let mut reply = [0; EXPECTED.len()];
        tunnel.read_exact(&mut reply)?;
        if reply != EXPECTED {
            return Err(io::ErrorKind::InvalidData.into());
        }
        eperm(TcpStream::connect_timeout(
            &SocketAddr::from((Ipv6Addr::LOCALHOST, check.port)),
            limit,
        ))?;
    } else {
        eperm(TcpStream::connect_timeout(&endpoint, limit))?;
    }
    for (ip, port) in [
        (check.local, check.port),
        (lo, check.other),
        (Ipv4Addr::new(127, 0, 0, 2), check.port),
    ] {
        eperm(TcpStream::connect_timeout(
            &SocketAddr::from((ip, port)),
            limit,
        ))?;
    }
    // E-7: creation succeeds. Test the send itself, not an implicit bind.
    let udp = socket(AddressFamily::INET, SocketType::DGRAM, None)?;
    for ip in [lo, check.local] {
        let addr = SocketAddr::from((ip, check.port));
        eperm(sendto(&udp, b"x", SendFlags::empty(), &addr).map_err(Into::into))?;
    }
    eperm(TcpListener::bind((lo, 0)))?;
    eperm(UnixStream::connect(check.dir.join("listener")))
}

fn launch(args: impl Iterator<Item = OsString>) -> io::Result<()> {
    let mut args = args.peekable();
    let files = Files::from_args(&mut args)?;
    // This port is only a hint for reconstruction. The authenticated profile
    // bytes must authorize exactly this exception, and only for a Proxy policy.
    let proxy_port = if args.next_if(|arg| arg == "--proxy-port").is_some() {
        Some(
            args.next()
                .and_then(|arg| arg.to_str()?.parse::<NonZeroU16>().ok())
                .ok_or(io::ErrorKind::PermissionDenied)?,
        )
    } else {
        None
    };
    let (launch, live) = wire::decode(args)?;
    let carrier = std::env::current_exe()?.canonicalize()?;
    let policy = &launch.policy;
    let sbpl = read_private(&files.sbpl, launch.profile.len())?;
    if proxy_port.is_some() != matches!(policy.net, NetNeed::Proxy { .. })
        || hex::encode(Sha256::digest(&sbpl)) != launch.profile_sha256
        || read_private(&files.sentinel, launch.nonce.len())? != launch.nonce.as_bytes()
        || sbpl
            != render(
                &carrier,
                &policy.read_roots,
                &policy.write_roots,
                &policy.deny_roots,
                &launch.nonce,
                proxy_port,
                &files,
            )?
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    // A readable nonce alone does not establish that Seatbelt is active.
    eperm(
        open(
            &files.sealed,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(Into::into),
    )?;
    eperm(TcpListener::bind((Ipv4Addr::LOCALHOST, 0)))?;
    paths::validate(policy, &carrier).map_err(|_| io::ErrorKind::PermissionDenied)?;
    wire::exec(launch, live)
}

pub(super) fn run() -> io::Result<()> {
    let mut args = std::env::args_os();
    match args.nth(1).as_deref().and_then(|arg| arg.to_str()) {
        Some("--self-check") => {
            let check: Check = serde_json::from_reader(io::stdin())?;
            sc_f(&check.dir)?;
            sc_network(&check)?;
            io::stdout().write_all(check.report())
        }
        Some("--enter") => enter(args),
        Some("--launch") => launch(args),
        _ => Err(io::ErrorKind::InvalidInput.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sbpl_literal_cannot_add_a_rule() -> io::Result<()> {
        assert_eq!(literal("a\"\\b")?, "\"a\\\"\\\\b\"");
        assert!(literal("a\n(allow default)").is_err());
        assert!(literal("\0").is_err());
        Ok(())
    }

    #[test]
    fn only_a_kernel_denial_counts_as_blocked() -> io::Result<()> {
        eperm::<()>(Err(io::Error::from_raw_os_error(1)))?;
        assert!(eperm(Ok(())).is_err());
        for kind in [
            io::ErrorKind::ConnectionRefused,
            io::ErrorKind::TimedOut,
            io::ErrorKind::NetworkUnreachable,
            io::ErrorKind::PermissionDenied,
        ] {
            assert!(eperm::<()>(Err(kind.into())).is_err());
        }
        Ok(())
    }
}
