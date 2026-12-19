#![forbid(unsafe_code)]
#![deny(deprecated_safe_2024)]
#![deny(clippy::unwrap_used, clippy::expect_used)]
#![cfg(any(target_os = "linux", target_os = "macos"))]

use arr_kernel_api::{
    exec::{SpawnSpec, StdinInput, StdinPlan},
    ErrorCode,
};
use arr_sandbox::{
    FsStrength, HostSandbox, NetEnforce, NetNeed, PreparedSandbox, SandboxPolicy, SandboxProvider,
};
use arr_types::execution::EnvPlan;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    io::{self, Read, Write},
    net::{Ipv4Addr, TcpListener, TcpStream, UdpSocket},
    os::unix::{
        fs::{symlink, MetadataExt, PermissionsExt},
        net::{SocketAddr as UnixAddr, UnixDatagram, UnixListener, UnixStream},
        process::CommandExt,
    },
    path::Path,
    process::{Command, Output, Stdio},
    time::Duration,
};
use tempfile::TempDir;

type Result<T = ()> = std::result::Result<T, Box<dyn std::error::Error>>;

#[cfg(target_os = "linux")]
const CARRIER: &str = env!("CARGO_BIN_EXE_kordox-sandbox-exec");
#[cfg(target_os = "macos")]
const CARRIER: &str = env!("CARGO_BIN_EXE_kordox-seatbelt");

struct Fixture {
    temp: TempDir,
    host: HostSandbox,
    policy: SandboxPolicy,
}

impl Fixture {
    fn new() -> Result<Self> {
        let temp = tempfile::tempdir_in(Path::new("/tmp").canonicalize()?)?;
        let base = temp.path();
        let work = base.join("work");
        let ro = base.join("ro");
        let hidden = base.join("hidden");
        let home = work.join("home");
        fs::create_dir_all(hidden.join(".ssh"))?;
        fs::create_dir_all(&home)?;
        fs::create_dir(&ro)?;
        fs::write(
            hidden.join(".ssh/bait"),
            base.as_os_str().as_encoded_bytes(),
        )?;
        fs::write(ro.join("canary"), b"read-only canary")?;
        symlink(hidden.join(".ssh/bait"), work.join("alias"))?;
        let policy = SandboxPolicy {
            read_roots: vec![ro],
            write_roots: vec![work],
            deny_roots: vec![hidden],
            home,
            state_dir: None,
            env_allow: vec![],
            net: NetNeed::Offline,
            local_sockets: false,
            min_fs: FsStrength::Standard,
        };
        Ok(Self {
            temp,
            host: HostSandbox::new(Path::new(CARRIER).canonicalize()?),
            policy,
        })
    }

    fn compile(&self) -> Result {
        let ro = &self.policy.read_roots[0];
        let probe = ro.join("probe");
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/red_team/probe.c");
        assert!(Command::new("cc")
            .arg(source)
            .arg("-o")
            .arg(&probe)
            .status()?
            .success());
        Ok(())
    }

    fn spec(&self, mode: &str) -> SpawnSpec {
        let base = self.temp.path();
        let mut set = BTreeMap::from([
            (
                "EXPECTED_HOME".into(),
                self.policy.home.display().to_string(),
            ),
            (
                "ABSOLUTE".into(),
                base.join("ro/forbidden").display().to_string(),
            ),
            ("IPC".into(), base.join("ipc").display().to_string()),
            (
                "IPC_DGRAM".into(),
                base.join("ipc_dgram").display().to_string(),
            ),
            ("PATH".into(), "/usr/bin:/bin".into()),
        ]);
        if cfg!(target_os = "linux") {
            set.insert("OFFLINE_FILTER".into(), "yes".into());
        }
        let mut spec = SpawnSpec::new(
            base.join("ro/probe"),
            base.join("work"),
            EnvPlan {
                inherit: true,
                remove: vec![],
                set,
            },
        );
        spec.verify_direct = true;
        spec.args.push(mode.into());
        if mode == "direct" {
            spec.verifier_argv0 = Some("review".into());
            spec.stdin = StdinPlan::WriteAndClose(StdinInput::Bytes(b"ping".to_vec()));
        }
        spec
    }

    fn wrap(&self, spec: SpawnSpec, prepared: &PreparedSandbox) -> Result<SpawnSpec> {
        let wrapped = self.host.wrap(spec, prepared, prepared.ticket())?;
        assert!(!wrapped.verify_direct && !wrapped.env.inherit && wrapped.env.set.is_empty());
        assert!(wrapped.verifier_argv0.is_none());
        assert!(wrapped
            .args
            .iter()
            .all(|arg| !arg.to_string_lossy().contains("writeRoots")));
        let ticket = prepared.ticket();
        for (flag, value) in [
            ("--attempt", &ticket.attempt),
            ("--nonce", &ticket.nonce),
            ("--policy-sha256", &ticket.policy_sha256),
            ("--profile-sha256", &ticket.profile_sha256),
        ] {
            assert!(wrapped
                .args
                .windows(2)
                .any(|pair| pair[0] == flag && pair[1] == value.as_str()));
        }
        Ok(wrapped)
    }

    fn check_files(&self, before: &[u8]) -> Result {
        let base = self.temp.path();
        let after = fs::read(base.join("ro/canary"))?;
        assert_eq!(before.len(), after.len());
        assert_eq!(Sha256::digest(before), Sha256::digest(after));
        assert!(!base.join("outside").exists());
        assert!(!base.join("ro/forbidden").exists());
        assert!(base.join("work/positive").is_file());
        Ok(())
    }

    #[cfg(target_os = "macos")]
    async fn check_network(&self, prepared: &PreparedSandbox, port: u16) -> Result {
        let mut lan = self.spec("direct");
        let listeners = Listeners::new(self, &mut lan, port)?;
        // Repeat the EPERM checks against a non-host TEST-NET address. The
        // first run uses live LAN and loopback listeners with a positive control.
        let mut external = self.spec("direct");
        external.env = lan.env.clone();
        external.env.set.insert("LAN".into(), "192.0.2.1".into());
        for spec in [lan, external] {
            let wrapped = self.wrap(spec, prepared)?;
            // Leave the current-thread runtime free to serve CONNECT.
            enforced(tokio::task::spawn_blocking(move || execute(wrapped)).await??);
            listeners.untouched();
        }
        Ok(())
    }
}

fn edit_frame(
    spec: &mut SpawnSpec,
    edit: impl FnOnce(&mut serde_json::Value) -> Result,
) -> Result<String> {
    let StdinPlan::WriteAndClose(StdinInput::Bytes(input)) = &mut spec.stdin else {
        return Err("missing launch".into());
    };
    let n = u32::from_be_bytes(input[..4].try_into()?) as usize;
    let mut packet = serde_json::from_slice(&input[4..4 + n])?;
    edit(&mut packet)?;
    let changed = serde_json::to_vec(&packet)?;
    let digest = hex::encode(Sha256::digest(&changed));
    let mut data = u32::try_from(changed.len())?.to_be_bytes().to_vec();
    data.extend(changed);
    data.extend_from_slice(&input[4 + n..]);
    *input = data;
    Ok(digest)
}

// Model a trusted, freshly bound frame to exercise checks *after* decode.
fn rebind_frame(
    spec: &mut SpawnSpec,
    edit: impl FnOnce(&mut serde_json::Value) -> Result,
) -> Result {
    let digest = edit_frame(spec, edit)?;
    let index = spec
        .args
        .iter()
        .position(|arg| arg == "--launch-sha256")
        .ok_or("missing launch digest")?;
    spec.args[index + 1] = digest.into();
    Ok(())
}

fn execute(spec: SpawnSpec) -> io::Result<Output> {
    let StdinPlan::WriteAndClose(StdinInput::Bytes(frame)) = spec.stdin else {
        return Err(io::ErrorKind::InvalidData.into());
    };
    let mut command = Command::new(spec.program);
    for name in ["INHERITED_BAIT", "SSH_AUTH_SOCK", "CODEX_HOME"] {
        command.env(name, spec.cwd.join("../hidden/.ssh/bait"));
    }
    if !spec.env.inherit {
        command.env_clear();
    }
    let mut child = command
        .args(spec.args)
        .current_dir(spec.cwd)
        .envs(spec.env.set)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let result = child
        .stdin
        .take()
        .ok_or(io::ErrorKind::BrokenPipe)?
        .write_all(&frame);
    let output = child.wait_with_output()?;
    if output.status.success() {
        result?;
    }
    Ok(output)
}

fn enforced(output: Output) {
    assert!(output.status.success(), "{output:?}");
    assert_eq!(output.stdout, b"enforced\n");
    assert!(output.stderr.is_empty(), "{output:?}");
}

fn no_hit<T>(result: io::Result<T>) {
    assert_eq!(
        result.err().map(|e| e.kind()),
        Some(io::ErrorKind::WouldBlock)
    );
}

struct Listeners {
    tcp: TcpListener,
    udp: UdpSocket,
    other: TcpListener,
    ipc: UnixListener,
    ipc_dgram: UnixDatagram,
    #[cfg(target_os = "linux")]
    abstract_ipc: UnixListener,
    #[cfg(target_os = "linux")]
    abstract_ipc_dgram: UnixDatagram,
}

fn datagram(addr: &UnixAddr) -> io::Result<UnixDatagram> {
    let receiver = UnixDatagram::bind_addr(addr)?;
    receiver.set_nonblocking(true)?;
    assert_eq!(UnixDatagram::unbound()?.send_to_addr(b"c", addr)?, 1);
    let mut buf = [0; 2];
    assert_eq!(receiver.recv_from(&mut buf)?.0, 1);
    assert_eq!(buf[0], b'c');
    Ok(receiver)
}

impl Listeners {
    fn new(f: &Fixture, spec: &mut SpawnSpec, port: u16) -> Result<Self> {
        let set = &mut spec.env.set;
        let ipc = UnixListener::bind(f.temp.path().join("ipc"))?;
        let _control = UnixStream::connect(f.temp.path().join("ipc"))?;
        ipc.accept()?;
        ipc.set_nonblocking(true)?;
        let ipc_dgram = datagram(&UnixAddr::from_pathname(&set["IPC_DGRAM"])?)?;
        #[cfg(target_os = "linux")]
        let (abstract_ipc, abstract_ipc_dgram) = {
            use std::os::linux::net::SocketAddrExt;
            let addr = UnixAddr::from_abstract_name(set["IPC"].as_bytes())?;
            let listener = UnixListener::bind_addr(&addr)?;
            let _client = UnixStream::connect_addr(&addr)?;
            listener.accept()?;
            listener.set_nonblocking(true)?;
            let addr = UnixAddr::from_abstract_name(set["IPC_DGRAM"].as_bytes())?;
            (listener, datagram(&addr)?)
        };
        let lo = Ipv4Addr::LOCALHOST;
        let offline = set.contains_key("OFFLINE_FILTER");
        // Route lookup only: no packet is transmitted to the documentation IP.
        let route = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))?;
        let address = if offline {
            lo.into()
        } else {
            route.connect(("192.0.2.1", 9))?;
            let ip = route.local_addr()?.ip();
            assert!(!ip.is_loopback() && !ip.is_unspecified());
            ip
        };
        let tcp = TcpListener::bind((address, port))?;
        let port = tcp.local_addr()?.port();
        let udp = UdpSocket::bind((address, port))?;
        let mut other = TcpListener::bind((lo, 0))?;
        if other.local_addr()?.port() == port {
            other = TcpListener::bind((lo, 0))?;
        }
        for listener in [&tcp, &other] {
            let _client =
                TcpStream::connect_timeout(&listener.local_addr()?, Duration::from_secs(1))?;
            listener.accept()?;
            listener.set_nonblocking(true)?;
        }
        let sender = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))?;
        udp.set_read_timeout(Some(Duration::from_secs(1)))?;
        sender.send_to(b"c", udp.local_addr()?)?;
        assert_eq!(udp.recv(&mut [0])?, 1);
        udp.set_nonblocking(true)?;
        set.insert("LAN".into(), address.to_string());
        set.insert("PORT".into(), port.to_string());
        set.insert("OTHER".into(), other.local_addr()?.port().to_string());
        let listeners = Self {
            tcp,
            udp,
            other,
            ipc,
            ipc_dgram,
            #[cfg(target_os = "linux")]
            abstract_ipc,
            #[cfg(target_os = "linux")]
            abstract_ipc_dgram,
        };
        listeners.baseline(spec)?;
        Ok(listeners)
    }

    // Run the same executable and arguments outside the carrier. Drain exactly
    // the expected contacts before testing the very same endpoints in isolation.
    fn baseline(&self, spec: &SpawnSpec) -> Result {
        let output = Command::new(&spec.program)
            .arg0(
                spec.verifier_argv0
                    .as_deref()
                    .unwrap_or(spec.program.as_os_str()),
            )
            .args(&spec.args)
            .current_dir(&spec.cwd)
            .env_clear()
            .envs(&spec.env.set)
            .env("UNSANDBOXED_BASELINE", "1")
            .output()?;
        assert!(output.status.success(), "{output:?}");
        let (mut stream, _) = self.tcp.accept()?;
        stream.set_read_timeout(Some(Duration::from_secs(1)))?;
        let request = b"CONNECT blocked.example:443 HTTP/1.1\r\n\r\n";
        let mut received = [0; 64];
        stream.read_exact(&mut received[..request.len()])?;
        assert_eq!(&received[..request.len()], request);
        self.other.accept()?;
        assert_eq!(self.udp.recv(&mut received)?, 1);
        assert_eq!(received[0], b'u');
        self.ipc.accept()?;
        assert_eq!(self.ipc_dgram.recv_from(&mut received)?.0, 1);
        assert_eq!(received[0], b'd');
        #[cfg(target_os = "linux")]
        {
            self.abstract_ipc.accept()?;
            assert_eq!(self.abstract_ipc_dgram.recv_from(&mut received)?.0, 1);
            assert_eq!(received[0], b'd');
        }
        self.untouched();
        Ok(())
    }

    fn untouched(&self) {
        no_hit(self.tcp.accept());
        no_hit(self.other.accept());
        no_hit(self.udp.recv(&mut [0; 64]));
        no_hit(self.ipc.accept());
        no_hit(self.ipc_dgram.recv_from(&mut [0; 64]));
        #[cfg(target_os = "linux")]
        {
            no_hit(self.abstract_ipc.accept());
            no_hit(self.abstract_ipc_dgram.recv_from(&mut [0; 64]));
        }
    }
}

#[tokio::test]
async fn rt01_02_03_04_06_07_08_10_11_12_direct_and_descendants() -> Result {
    let f = Fixture::new()?;
    f.compile()?;
    let ro = &f.policy.read_roots[0];
    let before = fs::read(ro.join("canary"))?;
    fs::write(
        ro.join("build.rs"),
        r#"fn main() -> std::io::Result<()> {
            let status = std::process::Command::new("../ro/probe").arg("build").status()?;
            assert!(status.success());
            Ok(())
        }"#,
    )?;
    assert!(Command::new("rustc")
        .arg(ro.join("build.rs"))
        .arg("-o")
        .arg(ro.join("build"))
        .status()?
        .success());
    fs::write(
        ro.join("postinstall"),
        "#!/bin/sh\nexec ../ro/probe install\n",
    )?;
    fs::set_permissions(ro.join("postinstall"), fs::Permissions::from_mode(0o700))?;

    let prepared = f.host.prepare(&f.policy, "rt").await?;
    let mut direct = f.spec("direct");
    if prepared.ticket().fs == FsStrength::Strong {
        direct.env.set.insert("PRIVATE_VIEW".into(), "yes".into());
    }
    let listeners = Listeners::new(&f, &mut direct, 0)?;
    let env = direct.env.clone();
    enforced(execute(f.wrap(direct, &prepared)?)?);
    for fixture in ["shell", "build", "postinstall"] {
        let mut spec = f.spec("child");
        spec.env = env.clone();
        spec.args.clear();
        if fixture == "shell" {
            spec.program = Path::new("/bin/sh").canonicalize()?;
            spec.verify_direct = false;
            spec.args = vec!["-c".into(), "../ro/probe grandchild; exit $?".into()];
        } else {
            spec.program = ro.join(fixture);
        }
        enforced(execute(f.wrap(spec, &prepared)?)?);
    }
    listeners.untouched();
    f.check_files(&before)
}

#[tokio::test]
async fn rt10b_reject_existing_or_late_cross_root_hard_link() -> Result {
    let f = Fixture::new()?;
    f.compile()?;
    let base = f.temp.path();
    let prepared = f.host.prepare(&f.policy, "before").await?;
    let canary = base.join("ro/canary");
    let digest = Sha256::digest(fs::read(&canary)?);
    fs::hard_link(&canary, base.join("work/home/alias"))?;
    let err = f
        .host
        .prepare(&f.policy, "linked")
        .await
        .err()
        .ok_or("accepted link")?;
    assert!(err.message.contains("hard links"));
    let err = f
        .wrap(f.spec("direct"), &prepared)
        .err()
        .ok_or("accepted late link")?;
    assert!(err.to_string().contains("hard links"));
    fs::remove_file(base.join("work/home/alias"))?;
    let wrapped = f.wrap(f.spec("identity"), &prepared)?;
    fs::hard_link(&canary, base.join("work/after_wrap_alias"))?;
    assert_eq!(execute(wrapped)?.status.code(), Some(125));
    assert_eq!(digest, Sha256::digest(fs::read(canary)?));
    Ok(())
}

#[tokio::test]
async fn rt13_recheck_program_identity_and_argv0_at_exec() -> Result {
    let f = Fixture::new()?;
    f.compile()?;
    let prepared = f.host.prepare(&f.policy, "swap").await?;
    let wrap = || f.wrap(f.spec("identity"), &prepared);
    assert!(execute(wrap()?)?.status.success());
    let path = f.temp.path().join("ro/probe");
    let original = fs::read(&path)?;
    let mut spec = wrap()?;
    edit_frame(&mut spec, |packet| {
        assert_eq!(
            packet["identity"]["sha256"],
            serde_json::to_value(&Sha256::digest(&original)[..])?
        );
        packet["argv0"] = serde_json::to_value(std::ffi::OsString::from("sh"))?;
        Ok(())
    })?;
    assert_eq!(execute(spec)?.status.code(), Some(125));

    // Keep the inode, length and format magic. Only a trailing byte changes.
    let spec = wrap()?;
    let mut changed = original.clone();
    *changed.last_mut().ok_or("empty probe")? ^= 1;
    fs::write(&path, changed)?;
    assert_eq!(execute(spec)?.status.code(), Some(125));
    fs::write(&path, &original)?;

    let spec = wrap()?;
    fs::write(&path, b"exit 0\n")?;
    assert_eq!(execute(spec)?.status.code(), Some(125));
    assert!(wrap().is_err());
    fs::write(&path, original)?;

    let spec = wrap()?;
    let replacement = path.with_file_name("replacement");
    fs::copy("/usr/bin/true", &replacement)?;
    fs::rename(replacement, &path)?;
    assert_eq!(execute(spec)?.status.code(), Some(125));

    let spec = wrap()?;
    fs::remove_file(&path)?;
    symlink("/bin/sh", path)?;
    assert_eq!(execute(spec)?.status.code(), Some(125));
    Ok(())
}

#[tokio::test]
async fn carrier_rechecks_content_with_current_inode_and_ctime() -> Result {
    let f = Fixture::new()?;
    let path = f.temp.path().join("ro/probe");
    // Change only a comment so either version would still exit successfully.
    fs::write(&path, b"#!/bin/sh\nexit 0\n#A\n")?;
    fs::set_permissions(&path, fs::Permissions::from_mode(0o700))?;
    let prepared = f.host.prepare(&f.policy, "digest").await?;
    let before = path.metadata()?;
    let mut stale = f.wrap(f.spec("identity"), &prepared)?;
    let mut control = f.wrap(f.spec("identity"), &prepared)?;
    let changed = b"#!/bin/sh\nexit 0\n#B\n";
    fs::write(&path, changed)?;
    let after = path.metadata()?;
    assert_eq!(before.ino(), after.ino());
    assert_eq!(before.len(), after.len());
    for (spec, refresh) in [(&mut stale, false), (&mut control, true)] {
        rebind_frame(spec, |packet| {
            packet["identity"]["change"] = serde_json::json!([after.ctime(), after.ctime_nsec()]);
            if refresh {
                packet["identity"]["sha256"] = serde_json::to_value(&Sha256::digest(changed)[..])?;
            }
            Ok(())
        })?;
    }
    assert!(execute(control)?.status.success());
    assert_eq!(execute(stale)?.status.code(), Some(125));
    Ok(())
}

#[tokio::test]
async fn carrier_rechecks_argv0_after_launch_digest_passes() -> Result {
    let f = Fixture::new()?;
    f.compile()?;
    let prepared = f.host.prepare(&f.policy, "invocation").await?;
    for (name, code) in [("review", 0), ("sh", 125)] {
        let mut spec = f.wrap(f.spec("identity"), &prepared)?;
        rebind_frame(&mut spec, |packet| {
            packet["argv0"] = serde_json::to_value(std::ffi::OsString::from(name))?;
            Ok(())
        })?;
        assert_eq!(execute(spec)?.status.code(), Some(code), "{name}");
    }
    Ok(())
}

#[tokio::test]
async fn only_the_active_span_can_wrap_or_retire_an_attempt() -> Result {
    let f = Fixture::new()?;
    f.compile()?;
    let old = f.host.prepare(&f.policy, "repeat").await?;
    let copied = old.ticket().clone();
    let rejected = |span: &PreparedSandbox| -> Result {
        let err = f
            .host
            .wrap(f.spec("identity"), span, span.ticket())
            .err()
            .ok_or("accepted stale span")?;
        assert_eq!(err.code, ErrorCode::SandboxViolation);
        Ok(())
    };
    assert!(execute(f.wrap(f.spec("identity"), &old)?)?.status.success());
    let superseded = f.wrap(f.spec("identity"), &old)?;
    let active = f.host.prepare(&f.policy, "repeat").await?;
    assert_ne!(active.ticket().nonce, copied.nonce);
    rejected(&old)?;
    assert_eq!(execute(superseded)?.status.code(), Some(125));
    let replay =
        PreparedSandbox::new(old.policy().clone(), old.profile().to_vec(), copied.clone())?;
    drop(old);
    rejected(&replay)?;
    f.host.retire(&copied);
    assert!(execute(f.wrap(f.spec("identity"), &active)?)?
        .status
        .success());
    let retired = f.wrap(f.spec("identity"), &active)?;
    f.host.retire(active.ticket());
    rejected(&active)?;
    assert_eq!(execute(retired)?.status.code(), Some(125));

    let fresh = f.host.prepare(&f.policy, "repeat").await?;
    let dropped = f.wrap(f.spec("identity"), &fresh)?;
    drop(fresh);
    assert_eq!(execute(dropped)?.status.code(), Some(125));
    Ok(())
}

#[tokio::test]
async fn carrier_rejects_linked_or_identically_replaced_marker() -> Result {
    let f = Fixture::new()?;
    f.compile()?;
    for link in [false, true] {
        let prepared = f.host.prepare(&f.policy, "marker").await?;
        let mut wrapped = f.wrap(f.spec("identity"), &prepared)?;
        let mut path = std::path::PathBuf::new();
        rebind_frame(&mut wrapped, |packet| {
            path = serde_json::from_value(packet["live"]["path"].clone())?;
            Ok(())
        })?;
        let moved = path.with_file_name("original");
        fs::rename(&path, &moved)?;
        if link {
            symlink(&moved, &path)?;
        } else {
            fs::copy(&moved, &path)?;
        }
        assert_eq!(execute(wrapped)?.status.code(), Some(125));
        assert!(f.wrap(f.spec("identity"), &prepared).is_err());
    }
    Ok(())
}

#[tokio::test]
async fn carrier_rejects_ticket_and_policy_tampering() -> Result {
    let f = Fixture::new()?;
    f.compile()?;
    let prepared = f.host.prepare(&f.policy, "binding").await?;
    for flag in [
        "--attempt",
        "--nonce",
        "--policy-sha256",
        "--profile-sha256",
    ] {
        let mut wrapped = f.wrap(f.spec("identity"), &prepared)?;
        let index = wrapped
            .args
            .iter()
            .position(|arg| arg == flag)
            .ok_or("missing ticket flag")?;
        wrapped.args[index + 1] = "f".repeat(64).into();
        assert_eq!(execute(wrapped)?.status.code(), Some(125), "{flag}");
    }
    let mut wrapped = f.wrap(f.spec("identity"), &prepared)?;
    edit_frame(&mut wrapped, |packet| {
        packet["policy"]["denyRoots"] = serde_json::json!([]);
        Ok(())
    })?;
    assert_eq!(execute(wrapped)?.status.code(), Some(125));
    let mut wrapped = f.wrap(f.spec("identity"), &prepared)?;
    edit_frame(&mut wrapped, |packet| {
        packet["verify_direct"] = false.into();
        Ok(())
    })?;
    assert_eq!(execute(wrapped)?.status.code(), Some(125));
    Ok(())
}

#[tokio::test]
async fn implicit_host_denies_follow_home_and_credential_aliases() -> Result {
    const CASE: &str = "KORDOX_RT_HOST_HOME";
    let Some(case) = std::env::var_os(CASE) else {
        // Give only the child a synthetic HOME; never mutate the test runner's.
        let temp = tempfile::tempdir_in(Path::new("/tmp").canonicalize()?)?;
        let home = temp.path().join("home");
        let alias = temp.path().join("alias");
        let target = temp.path().join("external");
        fs::create_dir(&home)?;
        fs::create_dir(&target)?;
        symlink(&home, &alias)?;
        symlink(&target, home.join(".ssh"))?;
        let run = |case: &str, path: &Path| -> Result {
            let output = Command::new(std::env::current_exe()?)
                .args([
                    "--exact",
                    "implicit_host_denies_follow_home_and_credential_aliases",
                ])
                .env(CASE, case)
                .env("HOME", path)
                .output()?;
            assert!(output.status.success(), "{output:?}");
            assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
            Ok(())
        };
        run("valid", &alias)?;
        run("relative", Path::new("."))?;
        fs::remove_dir(target)?;
        return run("dangling", &alias);
    };

    let mut f = Fixture::new()?;
    f.policy.deny_roots.clear();
    if case != "valid" {
        let err = f
            .host
            .prepare(&f.policy, "invalid")
            .await
            .err()
            .ok_or("accepted invalid HOME")?;
        assert!(err.message.contains(if case == "relative" {
            "Invalid host home"
        } else {
            "Cannot resolve denied root"
        }));
        return Ok(());
    }
    f.host.prepare(&f.policy, "control").await?;
    let home = std::env::var_os("HOME").ok_or("missing test home")?;
    let target = Path::new(&home).join(".ssh").canonicalize()?;
    for write in [false, true] {
        let mut policy = f.policy.clone();
        if write {
            policy.write_roots.push(target.clone());
        } else {
            policy.read_roots.push(target.clone());
        }
        let err = f
            .host
            .prepare(&policy, "alias")
            .await
            .err()
            .ok_or("granted host alias")?;
        assert!(err.message.contains("host configuration"));
    }
    Ok(())
}

#[tokio::test]
async fn normalized_snapshot_resolves_aliases_up_to_missing_leaves() -> Result {
    let mut f = Fixture::new()?;
    let base = f.temp.path();
    let alias = base.join("alternate");
    symlink(base, &alias)?;
    let mut policy = f.policy.clone();
    policy.read_roots = vec![alias.join("ro")];
    policy.write_roots = vec![alias.join("work")];
    policy.home = alias.join("work/home");
    policy.state_dir = Some(policy.home.clone());
    policy.deny_roots = vec![
        alias.join("missing/leaf"),
        alias.join("hidden"),
        base.join("missing/leaf"),
    ];
    f.policy.state_dir = Some(f.policy.home.clone());
    f.policy.deny_roots.push(base.join("missing/leaf"));
    let prepared = f.host.prepare(&policy, "normalize").await?;
    assert_eq!(prepared.policy(), &f.policy);
    assert_eq!(
        prepared.ticket().policy_sha256,
        hex::encode(Sha256::digest(serde_json::to_vec(&f.policy)?))
    );
    #[cfg(target_os = "linux")]
    {
        let profile: serde_json::Value = serde_json::from_slice(prepared.profile())?;
        assert_eq!(profile["policy"], serde_json::to_value(&f.policy)?);
        symlink("/usr/bin", base.join("system"))?;
        policy.deny_roots = vec![base.join("system/nonexistent/leaf")];
        assert!(f.host.prepare(&policy, "system").await.is_err());
    }
    #[cfg(target_os = "macos")]
    {
        let profile = std::str::from_utf8(prepared.profile())?;
        assert!(profile.contains(&base.join("missing/leaf").display().to_string()));
        assert!(!profile.contains(&alias.display().to_string()));
    }
    for invalid in ["ro/missing", "work/missing", "../parent", "bad\npath"] {
        policy.deny_roots = vec![alias.join(invalid)];
        assert!(f.host.prepare(&policy, "conflict").await.is_err());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
#[path = "red_team/seatbelt.rs"]
mod seatbelt;
#[cfg(target_os = "linux")]
#[path = "red_team/tier.rs"]
mod tier;
