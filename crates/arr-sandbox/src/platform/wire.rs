//! A wrapped frame is not a durable grant. After verifying the trusted argv
//! digest, pin the registered marker before Linux hides the host /tmp. On
//! both backends a final fstat detects unlink even in the isolated view.
//! Retirement after that check can race exec; it does not revoke an image
//! already running. The marker descriptor is closed by exec.
use super::{
    live::Marker,
    paths::{self, Identity},
};
use crate::{denied, provider::policy_hash, PreparedSandbox, SandboxPolicy, SandboxTicket};
use arr_kernel_api::{
    exec::{SpawnSpec, StdinInput, StdinPlan},
    AppError,
};
use arr_types::execution::EnvPlan;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    ffi::OsString,
    fs::File,
    io::{self, Read},
    os::unix::process::CommandExt,
    path::PathBuf,
    process::Command,
};

const MAX_FRAME: usize = 4 * 1024 * 1024;
const MAX_FILE: u64 = 64 * 1024 * 1024;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Launch {
    attempt: String,
    pub nonce: String,
    live: Marker,
    policy_sha256: String,
    pub profile_sha256: String,
    pub policy: SandboxPolicy,
    pub profile: String,
    program: PathBuf,
    identity: Identity,
    args: Vec<OsString>,
    argv0: Option<OsString>,
    verify_direct: bool,
    deny_programs: Vec<PathBuf>,
    env: EnvPlan,
    cwd: PathBuf,
}

fn binding_args(
    attempt: &str,
    nonce: &str,
    policy: &str,
    profile: &str,
    launch: &str,
) -> [OsString; 10] {
    [
        "--launch-sha256".into(),
        launch.into(),
        "--attempt".into(),
        attempt.into(),
        "--nonce".into(),
        nonce.into(),
        "--policy-sha256".into(),
        policy.into(),
        "--profile-sha256".into(),
        profile.into(),
    ]
}

pub(super) fn append_binding(spec: &mut SpawnSpec, ticket: &SandboxTicket, launch: &str) {
    spec.args.extend(binding_args(
        &ticket.attempt,
        &ticket.nonce,
        &ticket.policy_sha256,
        &ticket.profile_sha256,
        launch,
    ));
}

pub(super) fn encode(
    mut spec: SpawnSpec,
    identity: Identity,
    prepared: &PreparedSandbox,
    live: Marker,
) -> Result<(SpawnSpec, String), AppError> {
    let ticket = prepared.ticket();
    let launch = Launch {
        attempt: ticket.attempt.clone(),
        nonce: ticket.nonce.clone(),
        live,
        policy_sha256: ticket.policy_sha256.clone(),
        profile_sha256: ticket.profile_sha256.clone(),
        policy: prepared.policy().clone(),
        profile: String::from_utf8(prepared.profile().to_vec())
            .map_err(|_| denied("Invalid profile"))?,
        program: spec.program,
        identity,
        args: spec.args,
        argv0: spec.verifier_argv0.take(),
        verify_direct: spec.verify_direct,
        deny_programs: spec.deny_programs.clone(),
        env: spec.env,
        cwd: spec.cwd.clone(),
    };
    let payload =
        serde_json::to_vec(&launch).map_err(|_| denied("Cannot encode sandbox launch"))?;
    if payload.len() > MAX_FRAME {
        return Err(denied("Sandbox launch too large"));
    }
    // Policy and profile are constant across wraps. Also bind this launch's
    // program, identity and arguments to the trusted argv, not the user stdin.
    let launch_sha256 = hex::encode(Sha256::digest(&payload));
    let mut bytes = (payload.len() as u32).to_be_bytes().to_vec();
    bytes.extend(payload);
    match spec.stdin {
        StdinPlan::CloseImmediately => {}
        StdinPlan::WriteAndClose(StdinInput::Bytes(data)) => bytes.extend(data),
        StdinPlan::WriteAndClose(StdinInput::File(path)) => {
            let start = bytes.len();
            File::open(path)
                .and_then(|file| file.take(MAX_FILE + 1).read_to_end(&mut bytes))
                .map_err(|_| denied("Cannot read sandbox input"))?;
            if bytes.len() - start > MAX_FILE as usize {
                return Err(denied("Sandbox input file too large"));
            }
        }
    }
    spec.stdin = StdinPlan::WriteAndClose(StdinInput::Bytes(bytes));
    spec.program = PathBuf::new();
    spec.args = Vec::new();
    spec.verify_direct = false;
    spec.env = EnvPlan {
        inherit: false,
        set: Default::default(),
        remove: Vec::new(),
    };
    Ok((spec, launch_sha256))
}

// A buffered stdin reader could consume the first bytes of the real prompt.
// Read exactly the frame from fd 0, leaving the rest for the exec'ed target.
fn exact(mut buf: &mut [u8]) -> io::Result<()> {
    while !buf.is_empty() {
        match rustix::io::read(io::stdin(), &mut *buf) {
            Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
            Ok(n) => buf = &mut buf[n..],
            Err(rustix::io::Errno::INTR) => continue,
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}

pub(super) fn decode(args: impl Iterator<Item = OsString>) -> io::Result<(Launch, File)> {
    let mut len = [0; 4];
    exact(&mut len)?;
    let len = u32::from_be_bytes(len) as usize;
    if len > MAX_FRAME {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut data = vec![0; len];
    exact(&mut data)?;
    let launch: Launch = serde_json::from_slice(&data)?;
    let expected = binding_args(
        &launch.attempt,
        &launch.nonce,
        &launch.policy_sha256,
        &launch.profile_sha256,
        &hex::encode(Sha256::digest(&data)),
    );
    if launch.attempt.trim().is_empty()
        || launch.nonce.len() != 64
        || !launch.nonce.bytes().all(|b| b.is_ascii_hexdigit())
        || policy_hash(&launch.policy).map_err(|_| io::ErrorKind::PermissionDenied)?
            != launch.policy_sha256
        || hex::encode(Sha256::digest(launch.profile.as_bytes())) != launch.profile_sha256
        || args.ne(expected)
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let live = launch.live.pin(&launch.attempt, &launch.nonce)?;
    Ok((launch, live))
}

pub(super) fn exec(launch: Launch, live: File) -> io::Result<()> {
    let mut spec = SpawnSpec::new(launch.program, launch.cwd, launch.env);
    spec.args = launch.args;
    spec.verify_direct = launch.verify_direct;
    spec.verifier_argv0 = launch.argv0;
    spec.deny_programs = launch.deny_programs;
    std::env::set_current_dir(&spec.cwd)?;
    let (identity, _pinned) = paths::target(&spec).map_err(|_| io::ErrorKind::PermissionDenied)?;
    if identity != launch.identity {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    // INV-10 (parked): under forbid(unsafe_code), rustix 1.1.6 provides no
    // safe execveat/fexecve across Linux and macOS. A #! interpreter cannot
    // reopen a CLOEXEC fd, and /proc/self/fd execution is not established in
    // both Landlock tiers. Do not grant /proc or leak a descriptor. Hold the
    // single O_RDONLY | O_NOFOLLOW | O_CLOEXEC file checked for magic, inode,
    // change time and full SHA-256 through exec. Final path lookup can race.
    let mut command = Command::new(&spec.program);
    command.arg0(
        spec.verifier_argv0
            .as_deref()
            .unwrap_or(spec.program.as_os_str()),
    );
    command.args(spec.args).env_clear().envs(spec.env.set);
    launch.live.verify(&live.metadata()?)?;
    Err(command.exec())
}
