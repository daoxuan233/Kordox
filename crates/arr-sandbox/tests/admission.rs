#![forbid(unsafe_code)]
#![deny(deprecated_safe_2024)]
#![deny(clippy::unwrap_used, clippy::expect_used)]

use arr_kernel_api::{
    exec::{PipeSpec, ProcessHandle, ProcessLauncher, ProcessPipes, SpawnSpec},
    AppError, ErrorCode,
};
use arr_sandbox::{
    bind_profile, effective_caps, satisfies, FsStrength, HostSandbox, NetEnforce, NetNeed,
    PreparedSandbox, SandboxCaps, SandboxKind, SandboxPolicy, SandboxProvider, SandboxTicket,
    SandboxedLauncher, CAP_SANDBOX, PROBE_VERSION,
};
use arr_types::execution::{EnvPlan, ProgramKind};
use async_trait::async_trait;
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
};

type Result<T = (), E = Box<dyn std::error::Error>> = std::result::Result<T, E>;

fn unavailable() -> HostSandbox {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        HostSandbox::new(PathBuf::new())
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        HostSandbox
    }
}

fn policy() -> SandboxPolicy {
    SandboxPolicy {
        read_roots: vec![],
        write_roots: vec![],
        deny_roots: vec![],
        home: std::env::temp_dir(),
        state_dir: None,
        env_allow: vec!["LANG".into()],
        net: NetNeed::Offline,
        local_sockets: false,
        min_fs: FsStrength::Standard,
    }
}

fn strong() -> SandboxCaps {
    SandboxCaps {
        kind: SandboxKind::Landlock,
        fs: FsStrength::Strong,
        net: NetEnforce::ProxyOnly,
        local_sockets: true,
        landlock_abi: Some(3),
        userns: true,
        probe_version: PROBE_VERSION,
    }
}

fn spec() -> Result<SpawnSpec> {
    let mut spec = SpawnSpec::new(
        std::env::current_exe()?.canonicalize()?,
        std::env::current_dir()?,
        EnvPlan {
            inherit: false,
            remove: vec![],
            set: Default::default(),
        },
    );
    spec.verify_direct = true;
    Ok(spec)
}

#[test]
fn all_strength_network_and_local_socket_combinations() {
    use FsStrength::{None, Standard, Strong, Weak};
    let strengths = [None, Weak, Standard, Strong];
    let mut request = policy();
    let mut caps = strong();
    assert_eq!(CAP_SANDBOX, "isolation.sandbox");
    for (actual, fs) in strengths.into_iter().enumerate() {
        caps.fs = fs;
        for (minimum, min_fs) in strengths.into_iter().enumerate() {
            request.min_fs = min_fs;
            for net in [NetEnforce::None, NetEnforce::DenyAll, NetEnforce::ProxyOnly] {
                caps.net = net;
                for need in [
                    NetNeed::Offline,
                    NetNeed::Proxy {
                        allow_hosts: vec![],
                    },
                ] {
                    let network = match need {
                        NetNeed::Offline => net != NetEnforce::None,
                        NetNeed::Proxy { .. } => net == NetEnforce::ProxyOnly,
                    };
                    request.net = need;
                    for local in [true, false] {
                        caps.local_sockets = local;
                        for required in [true, false] {
                            request.local_sockets = required;
                            assert_eq!(
                                satisfies(&caps, &request),
                                actual >= minimum && network && (!required || local)
                            );
                        }
                    }
                }
            }
        }
    }
}

fn prepared() -> Result<PreparedSandbox> {
    Ok(bind_profile(
        &strong(),
        &policy(),
        "attempt-a",
        "nonce-a",
        b"profile".to_vec(),
    )?)
}

#[test]
fn immutable_ticket_rejects_every_changed_field_and_cross_attempt_reuse() -> Result {
    let prepared = prepared()?;
    let original = prepared.ticket();
    prepared.validate_ticket(original)?;
    assert_eq!(original.net, NetEnforce::DenyAll);
    assert_ne!(original.profile_sha256, original.policy_sha256);
    for field in 0..6 {
        let mut ticket = original.clone();
        match field {
            0 => ticket.attempt = "attempt-b".into(),
            1 => ticket.nonce = "nonce-b".into(),
            2 => ticket.policy_sha256 = "a".repeat(64),
            3 => ticket.profile_sha256 = "b".repeat(64),
            4 => ticket.fs = FsStrength::Standard,
            _ => ticket.net = NetEnforce::ProxyOnly,
        }
        assert!(prepared.validate_ticket(&ticket).is_err());
        assert!(unavailable().wrap(spec()?, &prepared, &ticket).is_err());
    }
    for (attempt, nonce) in [("", "nonce"), ("attempt", " ")] {
        assert!(bind_profile(&strong(), &policy(), attempt, nonce, vec![]).is_err());
    }
    Ok(())
}

struct Provider {
    caps: SandboxCaps,
    wraps: AtomicUsize,
}

impl Provider {
    fn new(caps: SandboxCaps) -> Arc<Self> {
        Arc::new(Self {
            caps,
            wraps: AtomicUsize::new(0),
        })
    }
}

#[async_trait]
impl SandboxProvider for Provider {
    fn caps(&self) -> SandboxCaps {
        self.caps
    }

    async fn prepare(
        &self,
        policy: &SandboxPolicy,
        attempt: &str,
    ) -> Result<PreparedSandbox, AppError> {
        bind_profile(&self.caps, policy, attempt, "nonce", b"profile".to_vec())
    }

    fn wrap(
        &self,
        mut spec: SpawnSpec,
        prepared: &PreparedSandbox,
        ticket: &SandboxTicket,
    ) -> Result<SpawnSpec, AppError> {
        self.wraps.fetch_add(1, Ordering::SeqCst);
        prepared.validate_ticket(ticket)?;
        assert!(spec.verify_direct);
        assert_eq!(spec.verifier_argv0.as_deref(), Some("review".as_ref()));
        assert_eq!(spec.args[0], "--quiet");
        spec.program = "carrier".into();
        spec.verify_direct = false;
        spec.verifier_argv0 = None;
        Ok(spec)
    }
}

#[derive(Default)]
struct Recorder(AtomicUsize);

#[async_trait]
impl ProcessLauncher for Recorder {
    fn resolve_program(&self, program: &Path) -> Result<(PathBuf, ProgramKind), AppError> {
        Ok((program.to_owned(), ProgramKind::Exe))
    }

    async fn spawn(&self, spec: SpawnSpec) -> Result<Box<dyn ProcessHandle>, AppError> {
        self.0.fetch_add(1, Ordering::SeqCst);
        assert!(!spec.verify_direct);
        assert_eq!(spec.program, Path::new("carrier"));
        Err(AppError::new(ErrorCode::ProcessSpawnFailed, "recorded"))
    }

    fn open_pipes(&self, _: PipeSpec) -> Result<ProcessPipes, AppError> {
        Err(AppError::not_implemented("pipes"))
    }
}

async fn rejected(launcher: &SandboxedLauncher, spec: SpawnSpec) -> Result<ErrorCode> {
    match launcher.spawn(spec).await {
        Err(err) => Ok(err.code),
        Ok(_) => Err("unexpected process".into()),
    }
}

#[tokio::test]
async fn rt09_and_rt13_missing_weak_and_stale_probes_never_launch() -> Result {
    let inner = Arc::new(Recorder::default());
    let empty = SandboxedLauncher::new(inner.clone());
    assert_eq!(
        rejected(&empty, spec()?).await?,
        ErrorCode::SandboxViolation
    );
    let missing = effective_caps(None);
    assert_eq!(missing.fs, FsStrength::Weak);
    assert_eq!(missing.net, NetEnforce::None);
    assert!(!missing.local_sockets);

    let mut stale = strong();
    stale.probe_version = 0;
    let mut failed = strong();
    failed.kind = SandboxKind::Unavailable;
    for caps in [missing, stale, failed] {
        let provider = Provider::new(caps);
        assert_eq!(effective_caps(Some(provider.as_ref())), missing);
        assert!(provider.prepare(&policy(), "attempt-a").await.is_err());
        let prepared = prepared()?;
        let ticket = prepared.ticket().clone();
        let launcher = SandboxedLauncher::new(inner.clone()).with_admission(
            provider.clone(),
            prepared,
            ticket,
        );
        assert_eq!(
            rejected(&launcher, spec()?).await?,
            ErrorCode::SandboxViolation
        );
        assert_eq!(provider.wraps.load(Ordering::SeqCst), 0);
    }
    assert_eq!(inner.0.load(Ordering::SeqCst), 0);
    Ok(())
}

#[tokio::test]
async fn host_without_a_backend_has_no_usable_fallback() -> Result {
    let host = unavailable();
    let caps = host.caps();
    assert_eq!(caps.probe_version, PROBE_VERSION);
    assert_eq!((caps.fs, caps.net), (FsStrength::Weak, NetEnforce::None));
    assert!(!caps.local_sockets);
    let mut request = policy();
    request.min_fs = FsStrength::None;
    assert!(host.prepare(&request, "attempt-a").await.is_err());
    let prepared = prepared()?;
    let ticket = prepared.ticket().clone();
    assert!(host.wrap(spec()?, &prepared, &ticket).is_err());
    Ok(())
}

#[cfg(target_os = "windows")]
#[tokio::test]
async fn windows_rejects_even_a_valid_foreign_preparation() -> Result {
    assert_eq!(HostSandbox.caps().kind, SandboxKind::Windows);
    let inner = Arc::new(Recorder::default());
    let prepared = prepared()?;
    let ticket = prepared.ticket().clone();
    let launcher = SandboxedLauncher::new(inner.clone()).with_admission(
        Arc::new(HostSandbox),
        prepared,
        ticket,
    );
    assert_eq!(
        rejected(&launcher, spec()?).await?,
        ErrorCode::SandboxViolation
    );
    assert_eq!(inner.0.load(Ordering::SeqCst), 0);
    Ok(())
}

#[cfg(not(target_os = "linux"))]
#[test]
fn linux_carrier_is_a_closed_stub() -> Result {
    let result = std::process::Command::new(env!("CARGO_BIN_EXE_kordox-sandbox-exec"))
        .arg("--launch")
        .output()?;
    assert_eq!(result.status.code(), Some(125));
    assert!(result.stderr.starts_with(b"SANDBOX_UNAVAILABLE"));
    Ok(())
}

#[tokio::test]
async fn binding_is_rechecked_before_the_provider_can_wrap() -> Result {
    let provider = Provider::new(strong());
    let inner = Arc::new(Recorder::default());
    for field in 0..3 {
        let snapshot = prepared()?;
        let mut ticket = snapshot.ticket().clone();
        let prepared = match field {
            0 => {
                ticket.nonce = "other".into();
                snapshot
            }
            1 => PreparedSandbox::new(policy(), b"changed".to_vec(), ticket.clone())?,
            _ => {
                let mut changed = policy();
                changed.env_allow.clear();
                PreparedSandbox::new(changed, snapshot.profile().to_vec(), ticket.clone())?
            }
        };
        let launcher = SandboxedLauncher::new(inner.clone()).with_admission(
            provider.clone(),
            prepared,
            ticket,
        );
        assert_eq!(
            rejected(&launcher, spec()?).await?,
            ErrorCode::SandboxViolation
        );
    }
    assert_eq!(provider.wraps.load(Ordering::SeqCst), 0);
    assert_eq!(inner.0.load(Ordering::SeqCst), 0);
    Ok(())
}

#[tokio::test]
async fn rt13_direct_validation_precedes_wrap_and_only_the_carrier_reaches_spawn() -> Result {
    let provider = Provider::new(strong());
    let inner = Arc::new(Recorder::default());
    let prepared = provider.prepare(&policy(), "attempt-a").await?;
    let ticket = prepared.ticket().clone();
    let launcher =
        SandboxedLauncher::new(inner.clone()).with_admission(provider.clone(), prepared, ticket);
    for name in ["sh", "bad;name", "dir/name", "dir\\name", "bad.cmd", ""] {
        let mut invalid = spec()?;
        invalid.verifier_argv0 = Some(name.into());
        assert_eq!(
            rejected(&launcher, invalid).await?,
            ErrorCode::UnsafeArgument
        );
    }
    let mut invalid = spec()?;
    invalid.verify_direct = false;
    invalid.verifier_argv0 = Some("review".into());
    assert_eq!(
        rejected(&launcher, invalid).await?,
        ErrorCode::UnsafeArgument
    );
    let mut invalid = spec()?;
    invalid.args.push("bad;arg".into());
    assert_eq!(
        rejected(&launcher, invalid).await?,
        ErrorCode::ConfigInvalid
    );
    let mut invalid = spec()?;
    invalid.program.set_file_name("sh.exe");
    assert_eq!(
        rejected(&launcher, invalid).await?,
        ErrorCode::ConfigInvalid
    );
    let mut invalid = spec()?;
    invalid.deny_programs.push(invalid.program.clone());
    assert_eq!(
        rejected(&launcher, invalid).await?,
        ErrorCode::SandboxViolation
    );
    assert_eq!(provider.wraps.load(Ordering::SeqCst), 0);
    assert_eq!(inner.0.load(Ordering::SeqCst), 0);

    let mut valid = spec()?;
    valid.verifier_argv0 = Some("review".into());
    valid.args.push("--quiet".into());
    assert_eq!(
        rejected(&launcher, valid).await?,
        ErrorCode::ProcessSpawnFailed
    );
    assert_eq!(provider.wraps.load(Ordering::SeqCst), 1);
    assert_eq!(inner.0.load(Ordering::SeqCst), 1);
    Ok(())
}
