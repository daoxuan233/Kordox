//! Start and supervise a CLI without depending on the alias registry.

mod cmd_shim;
#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows_job;

use std::{
    ffi::{OsStr, OsString},
    fmt,
    fs::File,
    future::pending,
    io,
    path::{Path, PathBuf},
    pin::Pin,
    process::{ExitStatus, Stdio},
    sync::atomic::{AtomicUsize, Ordering},
    task::{Context, Poll},
    time::Duration,
};

use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncWriteExt, BufReader, ReadBuf},
    process::{Child, Command},
    sync::{mpsc, watch},
    time::{sleep_until, Instant},
};

use crate::{
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ipc::dto::TranscriptStream,
};

use super::contract::{EnvPlan, ExitInfo, ProgramKind, RawLine};
use cmd_shim::{LaunchPins, LaunchRoute, ShimRefusal, MAX_PROBES};

#[cfg(unix)]
use unix as platform;
#[cfg(windows)]
use windows_job as platform;

use arr_kernel_api::exec::{
    program_kind, validate_launch_path, MAX_OUTPUT_CHUNK_BYTES, VERIFY_OUTPUT_CHUNK_BYTES,
};
pub use arr_kernel_api::exec::{which_program, SpawnSpec, StdinInput, StdinPlan, DEFAULT_TIMEOUT};
use arr_types::execution::LaunchPlan;
const LINE_CAPACITY: usize = 1024;
const LARGE_RECORD_CAPACITY: usize = 8;

static BATCH_ARG_CALLS: AtomicUsize = AtomicUsize::new(0);

/// Process-wide counts of shim planning and batch argument validation, in that order.
#[doc(hidden)]
pub fn launch_validation_counts() -> (usize, usize) {
    (
        cmd_shim::PLAN_CALLS.load(Ordering::Relaxed),
        BATCH_ARG_CALLS.load(Ordering::Relaxed),
    )
}

/// Delivery preflight only. Spawn re-pins and checks the actual child search
/// environment; no path or permission from this prediction authorizes a launch.
pub fn launch_plan(path: &Path, kind: ProgramKind) -> LaunchPlan {
    if !is_batch(kind) {
        return LaunchPlan::Direct;
    }
    let mut pins = LaunchPins::default();
    let Ok((resolved, file)) = pin_launch_file(path, &mut pins) else {
        return LaunchPlan::BatchFallback;
    };
    let env = EnvPlan {
        inherit: true,
        remove: Vec::new(),
        set: Default::default(),
    };
    cmd_shim::plan_pinned(&resolved, &file, kind, &mut pins, |pins| {
        NodeSearch::new(Path::new("."), &env)?.resolve(pins)
    })
    .unwrap_or(LaunchPlan::BatchFallback)
}

#[derive(Clone, Copy)]
pub struct ProcessSupervisor {
    _initialized: (),
}

impl ProcessSupervisor {
    /// Call once from application setup, before launching supervised processes.
    pub fn new() -> Result<Self, AppError> {
        platform::init_app()
            .map_err(|err| process_error("Could not initialize supervision", err))?;
        Ok(Self { _initialized: () })
    }

    pub async fn spawn(&self, spec: SpawnSpec) -> Result<SupervisedChild, AppError> {
        if spec.verify_direct && is_batch(program_kind(&spec.program)) {
            return Err(AppError::new(
                ErrorCode::ConfigInvalid,
                "Verification requires a direct executable",
            ));
        }
        // Finish the asynchronous input open before pinning launch targets.
        let input = match spec.stdin {
            StdinPlan::CloseImmediately => None,
            StdinPlan::WriteAndClose(StdinInput::Bytes(bytes)) => Some(Input::Bytes(bytes)),
            StdinPlan::WriteAndClose(StdinInput::File(path)) => {
                Some(Input::File(tokio::fs::File::open(path).await.map_err(
                    |err| process_error("Could not open process input file", err),
                )?))
            }
        };
        let mut launch_pins = LaunchPins::default();
        let candidate =
            cmd_shim::candidate_path(&spec.program, &mut launch_pins).map_err(launch_path_error)?;
        let mut node_search = None;
        let (resolved, file) = pin_launch_file(&candidate, &mut launch_pins)?;
        let kind = program_kind(&resolved);
        let route = cmd_shim::launch_route(spec.verify_direct, kind)
            .map_err(|code| AppError::new(code, "Verification requires a direct executable"))?;
        let plan = match route {
            LaunchRoute::DriverBatch => {
                match cmd_shim::plan_pinned(&resolved, &file, kind, &mut launch_pins, |pins| {
                    // Only a completed search may report NotFound. Keep its
                    // snapshot even when the adjacent executable is the only hit.
                    let search = NodeSearch::new(&spec.cwd, &spec.env)
                        .map_err(|_| io::ErrorKind::InvalidData)?;
                    node_search.insert(search).resolve(pins)
                }) {
                    Ok(plan) => plan,
                    Err(ShimRefusal::UnsupportedFormat) => LaunchPlan::BatchFallback,
                    Err(ShimRefusal::UnsafePath(reason)) => {
                        return Err(AppError::new(ErrorCode::UnsafeArgument, reason));
                    }
                }
            }
            LaunchRoute::VerifierDirect | LaunchRoute::DriverDirect => LaunchPlan::Direct,
        };
        launch_pins.push(file);
        let launch_pins = launch_pins.into_vec();
        let (program, canonical_kind, script) = match (plan, &node_search) {
            (LaunchPlan::NodeScript { node, script }, Some(_)) => {
                (node, ProgramKind::Exe, Some(script))
            }
            (LaunchPlan::Direct | LaunchPlan::BatchFallback, None) => {
                (resolved.clone(), kind, None)
            }
            _ => {
                return Err(AppError::new(
                    ErrorCode::UnsafeArgument,
                    "Node search requires a direct script launch",
                ));
            }
        };
        validate_launch_path(&program, canonical_kind)?;
        if let Some(argv0) = &spec.verifier_argv0 {
            if !spec.verify_direct
                || Path::new(argv0).file_name() != Some(argv0.as_os_str())
                || argv0.as_encoded_bytes().contains(&b'\\')
                || argv0.to_str().is_none_or(|arg| {
                    arr_kernel_api::exec::validate_verifier_argv(&[arg.to_owned()]).is_err()
                })
            {
                return Err(AppError::new(
                    ErrorCode::UnsafeArgument,
                    "Invalid verifier invocation name",
                ));
            }
        }
        if spec.verify_direct
            && !same_path(
                dunce::simplified(&program),
                dunce::simplified(&spec.program),
            )
        {
            return Err(AppError::new(
                ErrorCode::ExecutionModeForbidden,
                "Verification executable changed before launch",
            ));
        }

        if spec.verify_direct {
            arr_kernel_api::exec::validate_verifier_program(&program, kind)?;
            arr_kernel_api::exec::validate_verifier_program(&program, canonical_kind)?;
        }
        for denied in spec.deny_programs {
            let denied = canonical_program(&denied)?;
            if same_path(&program, &denied)
                || (script.is_some()
                    && same_path(dunce::simplified(&resolved), dunce::simplified(&denied)))
            {
                return Err(AppError::new(
                    ErrorCode::ExecutionModeForbidden,
                    "Local execution of this program is forbidden",
                ));
            }
        }
        let args: Vec<_> = if let Some(script) = script {
            std::iter::once(script.into_os_string())
                .chain(spec.args)
                .collect()
        } else {
            if is_batch(kind) || is_batch(canonical_kind) {
                validate_batch_args(&program, &spec.args)?;
            }
            spec.args
        };

        #[cfg(windows)]
        let (mut command, launcher) = platform::launch(
            &program,
            args,
            is_batch(canonical_kind),
            spec.verifier_argv0.as_deref(),
            launch_pins,
        )
        .map_err(|err| process_error("Could not prepare supervised process", err))?;
        #[cfg(unix)]
        let mut command = {
            let mut command = Command::new(&program);
            if let Some(argv0) = spec.verifier_argv0 {
                use std::os::unix::process::CommandExt;
                command.as_std_mut().arg0(argv0);
            }
            command.args(args);
            command
        };
        command
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            // On Windows the child is the launcher, not the target. It must
            // survive task cancellation to stop the job and publish ZERO.
            .kill_on_drop(!cfg!(windows));
        apply_env(&mut command, &spec.env);
        if let Some(search) = node_search {
            search.bind(&mut command);
        } else {
            command.current_dir(spec.cwd);
        }

        command.stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        });

        let started = Instant::now();
        let deadline = started
            .checked_add(spec.timeout)
            .ok_or_else(invalid_timeout)?;
        if spec
            .idle_timeout
            .is_some_and(|limit| started.checked_add(limit).is_none())
        {
            return Err(invalid_timeout());
        }
        #[cfg(windows)]
        let (mut child, tree) = platform::spawn(&mut command, launcher).await?;
        #[cfg(unix)]
        let (mut child, tree) = platform::spawn(&mut command)
            .map_err(|err| process_error("Could not start supervised process", err))?;
        let pid = tree.pid();
        let (lines_tx, lines_rx) = mpsc::channel(if spec.verify_direct {
            LARGE_RECORD_CAPACITY
        } else {
            LINE_CAPACITY
        });
        let ceiling = if spec.verify_direct {
            VERIFY_OUTPUT_CHUNK_BYTES
        } else {
            MAX_OUTPUT_CHUNK_BYTES
        };
        let chunk_bytes = spec.output_chunk_bytes.clamp(1, ceiling);
        let (activity_tx, activity_rx) = watch::channel(started);
        let activity = spec.idle_timeout.map(|_| activity_tx);
        if let Some(stdout) = child.stdout.take() {
            tokio::spawn(read_lines(
                stdout,
                TranscriptStream::Stdout,
                lines_tx.clone(),
                activity.clone(),
                chunk_bytes,
                spec.raw_output,
            ));
        }
        if let Some(stderr) = child.stderr.take() {
            tokio::spawn(read_lines(
                stderr,
                TranscriptStream::Stderr,
                lines_tx,
                activity,
                chunk_bytes,
                spec.raw_output,
            ));
        }
        if let Some((input, mut pipe)) = input.zip(child.stdin.take()) {
            tokio::spawn(async move {
                let result = match input {
                    Input::Bytes(bytes) => pipe.write_all(&bytes).await,
                    Input::File(mut file) => {
                        tokio::io::copy(&mut file, &mut pipe).await.map(|_| ())
                    }
                };
                drop(pipe);
                if let Err(err) = result {
                    tracing::warn!(kind = ?err.kind(), os_code = err.raw_os_error(), "Could not finish writing process stdin");
                }
            });
        }
        let (cancel, cancel_rx) = watch::channel(false);
        let (exit_tx, exit_rx) = watch::channel(None);
        tokio::spawn(async move {
            let idle = spec.idle_timeout.map(|limit| (limit, activity_rx));
            let result = supervise(child, tree, cancel_rx, deadline, idle).await;
            #[cfg(unix)]
            drop(launch_pins);
            exit_tx.send_replace(Some(result));
        });
        Ok(SupervisedChild {
            pid,
            lines: Some(lines_rx),
            exit: exit_rx,
            cancel: CancelHandle(cancel),
        })
    }
}

enum Input {
    Bytes(Vec<u8>),
    File(tokio::fs::File),
}

pub struct SupervisedChild {
    pid: u32,
    lines: Option<mpsc::Receiver<Result<RawLine, AppError>>>,
    exit: watch::Receiver<Option<ProcessEnd>>,
    cancel: CancelHandle,
}

#[derive(Clone)]
enum ProcessEnd {
    Reaped(Result<ExitInfo, AppError>),
    Unconfirmed(AppError),
}

impl fmt::Debug for SupervisedChild {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SupervisedChild")
            .field("pid", &self.pid)
            .finish_non_exhaustive()
    }
}

#[derive(Clone)]
pub struct CancelHandle(watch::Sender<bool>);

impl CancelHandle {
    pub fn cancel(&self) {
        self.0.send_replace(true);
    }
}

impl SupervisedChild {
    pub fn pid(&self) -> u32 {
        self.pid
    }

    /// Take the receiver once. Drain it concurrently with wait for chatty CLIs.
    /// The pipe readers may still have buffered output after wait returns.
    pub fn lines(&mut self) -> Option<mpsc::Receiver<Result<RawLine, AppError>>> {
        self.lines.take()
    }

    pub fn cancel_handle(&self) -> CancelHandle {
        self.cancel.clone()
    }

    /// Wait for exit and tree cleanup, without consuming any output.
    pub async fn wait(&mut self) -> Result<ExitInfo, AppError> {
        match self.process_end().await {
            ProcessEnd::Reaped(exit) => exit,
            ProcessEnd::Unconfirmed(error) => Err(error),
        }
    }

    async fn process_end(&mut self) -> ProcessEnd {
        loop {
            if let Some(result) = self.exit.borrow_and_update().clone() {
                return result;
            }
            if self.exit.changed().await.is_err() {
                return ProcessEnd::Unconfirmed(arr_kernel_api::exec::unconfirmed_tree(
                    AppError::new(ErrorCode::ProcessSpawnFailed, "Process supervisor stopped"),
                ));
            }
        }
    }

    pub async fn kill_tree(&mut self) -> Result<(), AppError> {
        self.cancel.cancel();
        match self.process_end().await {
            ProcessEnd::Reaped(_) => Ok(()),
            ProcessEnd::Unconfirmed(error) => Err(error),
        }
    }
}

impl Drop for SupervisedChild {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

async fn supervise(
    mut child: Child,
    mut tree: platform::ProcessTree,
    mut cancel: watch::Receiver<bool>,
    deadline: Instant,
    idle: Option<(Duration, watch::Receiver<Instant>)>,
) -> ProcessEnd {
    enum End {
        Exited(io::Result<ExitStatus>),
        Cancelled,
        TimedOut(&'static str),
    }
    let end = tokio::select! {
        biased;
        status = child.wait() => End::Exited(status),
        _ = cancel.wait_for(|requested| *requested) => End::Cancelled,
        _ = sleep_until(deadline) => End::TimedOut("Process exceeded its total timeout"),
        _ = wait_for_idle(idle) => End::TimedOut("Process exceeded its idle timeout"),
    };

    // Terminate even after a normal exit: descendants may retain the pipes.
    let cleanup = tree.terminate(&mut child).await;
    drop(tree);
    if let Err(err) = cleanup {
        let _ = child.start_kill();
        return ProcessEnd::Unconfirmed(arr_kernel_api::exec::unconfirmed_tree(process_error(
            "Could not terminate process tree",
            err,
        )));
    }
    let (status, timeout_message) = match end {
        End::Exited(status) => (status, None),
        End::Cancelled => (child.wait().await, None),
        End::TimedOut(message) => (child.wait().await, Some(message)),
    };
    ProcessEnd::Reaped(
        status
            .map_err(|err| process_error("Could not wait for process", err))
            .and_then(|status| {
                if let Some(message) = timeout_message {
                    return Err(AppError::new(ErrorCode::ProcessTimeout, message));
                }
                #[cfg(windows)]
                if status.code() == Some(platform::LAUNCH_FAILED) {
                    return Err(AppError::new(
                        ErrorCode::ProcessSpawnFailed,
                        "Could not start process in a Windows job",
                    ));
                }
                Ok(ExitInfo {
                    code: status.code(),
                })
            }),
    )
}

async fn wait_for_idle(idle: Option<(Duration, watch::Receiver<Instant>)>) {
    let Some((limit, activity)) = idle else {
        return pending().await;
    };
    loop {
        let last_read = *activity.borrow();
        let Some(deadline) = last_read.checked_add(limit) else {
            return pending().await;
        };
        sleep_until(deadline).await;
        if activity.borrow().elapsed() >= limit {
            return;
        }
    }
}

struct ActivityReader<R> {
    inner: R,
    activity: Option<watch::Sender<Instant>>,
}

impl<R: AsyncRead + Unpin> AsyncRead for ActivityReader<R> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let before = buf.filled().len();
        let result = Pin::new(&mut self.inner).poll_read(cx, buf);
        if buf.filled().len() > before {
            if let Some(activity) = &self.activity {
                activity.send_modify(|last_read| *last_read = Instant::now());
            }
        }
        result
    }
}

async fn read_lines(
    pipe: impl AsyncRead + Unpin,
    stream: TranscriptStream,
    tx: mpsc::Sender<Result<RawLine, AppError>>,
    activity: Option<watch::Sender<Instant>>,
    chunk_bytes: usize,
    raw: bool,
) {
    let mut reader = BufReader::new(ActivityReader {
        inner: pipe,
        activity,
    });
    let mut bytes = Vec::new();
    loop {
        let read = tokio::select! {
            read = reader.fill_buf() => read,
            _ = tx.closed() => return,
        };
        let (done, flush) = match read {
            Ok([]) => (true, true),
            Ok(buf) => {
                let buf = &buf[..buf.len().min(chunk_bytes - bytes.len())];
                let n = if raw {
                    buf.len().min(8192)
                } else {
                    buf.iter()
                        .position(|&b| b == b'\n')
                        .map_or(buf.len(), |i| i + 1)
                };
                bytes.extend_from_slice(&buf[..n]);
                reader.consume(n);
                (
                    false,
                    raw || bytes.len() == chunk_bytes || bytes.last() == Some(&b'\n'),
                )
            }
            Err(err) => {
                let _ = tx
                    .send(Err(process_error("Could not read process output", err)))
                    .await;
                return;
            }
        };
        if flush && !bytes.is_empty() {
            let large = bytes.len() > VERIFY_OUTPUT_CHUNK_BYTES;
            let record = Ok(RawLine {
                stream,
                bytes: std::mem::take(&mut bytes),
                received_at: now_utc_ms(),
            });
            if large {
                // Preserve normal small-line backpressure without allowing a
                // full queue of multi-megabyte NDJSON records.
                let Ok(mut permits) = tx
                    .reserve_many(LINE_CAPACITY - LARGE_RECORD_CAPACITY + 1)
                    .await
                else {
                    return;
                };
                if let Some(permit) = permits.next() {
                    permit.send(record);
                }
            } else if tx.send(record).await.is_err() {
                return;
            }
        }
        if done {
            return;
        }
    }
}

fn is_batch(kind: ProgramKind) -> bool {
    matches!(kind, ProgramKind::Cmd | ProgramKind::Bat)
}

fn validate_batch_args(program: &Path, args: &[OsString]) -> Result<(), AppError> {
    BATCH_ARG_CALLS.fetch_add(1, Ordering::Relaxed);
    if std::iter::once(program.as_os_str())
        .chain(args.iter().map(OsString::as_os_str))
        .any(|arg: &OsStr| {
            arg.as_encoded_bytes()
                .iter()
                .any(|ch| b"%^&|<>\"!\r\n\0".contains(ch))
        })
    {
        return Err(AppError::new(
            ErrorCode::UnsafeArgument,
            "Batch program path or argument contains a shell metacharacter",
        ));
    }
    Ok(())
}

fn canonical_program(path: &Path) -> Result<PathBuf, AppError> {
    dunce::canonicalize(path).map_err(|_| missing_program())
}

fn pin_launch_file(path: &Path, pins: &mut LaunchPins) -> Result<(PathBuf, File), AppError> {
    cmd_shim::pinned_local(path, pins).map_err(launch_path_error)
}

fn launch_path_error(err: io::Error) -> AppError {
    match err.kind() {
        io::ErrorKind::NotFound => missing_program(),
        io::ErrorKind::InvalidData => AppError::new(
            ErrorCode::UnsafeArgument,
            "Launch target type or identity is unsafe",
        ),
        _ => process_error("Could not pin launch file", err),
    }
}

fn same_path(left: &Path, right: &Path) -> bool {
    if cfg!(windows) {
        left.as_os_str().to_string_lossy().to_uppercase()
            == right.as_os_str().to_string_lossy().to_uppercase()
    } else {
        left == right
    }
}

fn apply_env(command: &mut Command, env: &EnvPlan) {
    tracing::debug!(?env, "Applying resolved process environment");
    if !env.inherit {
        command.env_clear();
    }
    for key in &env.remove {
        command.env_remove(key);
    }
    command.envs(&env.set);
}

// Snapshot the exact search inputs, including inherited values, and use
// them both for the no-follow lookup and for the eventual child environment.
struct NodeSearch {
    cwd: PathBuf,
    path: Option<OsString>,
    #[cfg(windows)]
    pathext: Option<OsString>,
    #[cfg(windows)]
    no_default_cwd: Option<OsString>,
}

impl NodeSearch {
    fn new(cwd: &Path, env: &EnvPlan) -> io::Result<Self> {
        let effective = |key: &str| {
            let matches = |name: &str| {
                if cfg!(windows) {
                    name.eq_ignore_ascii_case(key)
                } else {
                    name == key
                }
            };
            // apply_env clears, removes, then applies the ordered set map.
            if let Some((_, value)) = env.set.iter().rev().find(|(name, _)| matches(name)) {
                Some(OsString::from(value))
            } else if env.inherit && !env.remove.iter().any(|name| matches(name)) {
                std::env::var_os(key)
            } else {
                None
            }
        };
        Ok(Self {
            cwd: search_directory(&std::env::current_dir()?, cwd)?,
            path: effective("PATH"),
            #[cfg(windows)]
            pathext: effective("PATHEXT"),
            #[cfg(windows)]
            no_default_cwd: effective("NoDefaultCurrentDirectoryInExePath"),
        })
    }

    fn bind(&self, command: &mut Command) {
        command.current_dir(&self.cwd);
        for (key, value) in [
            ("PATH", &self.path),
            #[cfg(windows)]
            ("PATHEXT", &self.pathext),
            #[cfg(windows)]
            ("NoDefaultCurrentDirectoryInExePath", &self.no_default_cwd),
        ] {
            if let Some(value) = value {
                command.env(key, value);
            } else {
                command.env_remove(key);
            }
        }
    }

    fn resolve(&self, pins: &mut LaunchPins) -> io::Result<(PathBuf, File)> {
        #[cfg(windows)]
        let (cwd_first, names) = {
            let mut names = vec![String::from("node")];
            for ext in cmd_shim::pathext_extensions(self.pathext.as_deref())? {
                names.push(format!("node{ext}"));
            }
            (self.no_default_cwd.is_none(), names)
        };
        #[cfg(unix)]
        let (cwd_first, names) = (false, ["node"]);

        let path_dirs = self.path.iter().flat_map(std::env::split_paths);
        let mut probes = 0;
        let dirs = cwd_first
            .then(|| self.cwd.clone())
            .into_iter()
            .chain(path_dirs);
        for dir in dirs {
            let dir = search_directory(&self.cwd, &dir)?;
            for name in &names {
                probes += 1;
                if probes > MAX_PROBES {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                if let Some(node) = cmd_shim::pinned_node_candidate(&dir.join(name), pins)? {
                    return Ok(node);
                }
            }
        }
        Err(io::ErrorKind::NotFound.into())
    }
}

fn search_directory(base: &Path, entry: &Path) -> io::Result<PathBuf> {
    use std::path::Component;

    // Reject ambiguous components before join (a verbatim base may fold them).
    if entry.components().any(|c| c == Component::ParentDir)
        || (!entry.is_absolute()
            && (entry.has_root()
                || matches!(entry.components().next(), Some(Component::Prefix(_)))))
    {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(base.join(entry))
}

fn missing_program() -> AppError {
    AppError::new(
        ErrorCode::ExecutableNotFound,
        "Could not resolve executable path",
    )
}

fn invalid_timeout() -> AppError {
    AppError::new(
        ErrorCode::InvalidArgument,
        "Process timeout is out of range",
    )
}

fn process_error(message: &str, err: io::Error) -> AppError {
    // I/O errors and command Debug output can embed paths, arguments or values.
    tracing::warn!(kind = ?err.kind(), os_code = err.raw_os_error(), "{message}");
    AppError::new(ErrorCode::ProcessSpawnFailed, message)
}
