//! Start and supervise a CLI without depending on the alias registry.

#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows_job;

use std::{
    ffi::{OsStr, OsString},
    fmt,
    future::pending,
    io,
    path::{Path, PathBuf},
    pin::Pin,
    process::{ExitStatus, Stdio},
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

#[cfg(unix)]
use unix as platform;
#[cfg(windows)]
use windows_job as platform;

pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(1800);
const LINE_CAPACITY: usize = 1024;

pub enum StdinInput {
    Bytes(Vec<u8>),
    File(PathBuf),
}

pub enum StdinPlan {
    WriteAndClose(StdinInput),
    CloseImmediately,
}

pub struct SpawnSpec {
    /// An already resolved path, or a command name to look up in the host PATH.
    pub program: PathBuf,
    pub args: Vec<OsString>,
    pub cwd: PathBuf,
    pub env: EnvPlan,
    pub stdin: StdinPlan,
    pub timeout: Duration,
    /// Time without bytes read from either pipe. Drain lines while running to
    /// avoid backpressure preventing reads and counting toward idle time.
    pub idle_timeout: Option<Duration>,
    /// Resolved executable paths from the caller's policy snapshot (L6).
    pub deny_programs: Vec<PathBuf>,
}

impl SpawnSpec {
    pub fn new(program: PathBuf, cwd: PathBuf, env: EnvPlan) -> Self {
        Self {
            program,
            args: Vec::new(),
            cwd,
            env,
            stdin: StdinPlan::CloseImmediately,
            timeout: DEFAULT_TIMEOUT,
            idle_timeout: None,
            deny_programs: Vec::new(),
        }
    }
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
        let (resolved, kind) = resolve_program(&spec.program)?;
        let program = canonical_program(&resolved)?;
        for denied in spec.deny_programs {
            if same_path(&program, &canonical_program(&denied)?) {
                return Err(AppError::new(
                    ErrorCode::LocalAnthropicForbidden,
                    "Local execution of this program is forbidden",
                ));
            }
        }
        if is_batch(kind) || is_batch(program_kind(&program)) {
            validate_batch_args(&program, &spec.args)?;
        }

        #[cfg(windows)]
        let (mut command, launcher) =
            platform::launch(&program, spec.args, is_batch(program_kind(&program)))
                .map_err(|err| process_error("Could not prepare supervised process", err))?;
        #[cfg(unix)]
        let mut command = {
            let mut command = Command::new(&program);
            command.args(spec.args);
            command
        };
        command
            .current_dir(spec.cwd)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        apply_env(&mut command, &spec.env);

        let input = match spec.stdin {
            StdinPlan::CloseImmediately => None,
            StdinPlan::WriteAndClose(StdinInput::Bytes(bytes)) => Some(Input::Bytes(bytes)),
            StdinPlan::WriteAndClose(StdinInput::File(path)) => {
                Some(Input::File(tokio::fs::File::open(path).await.map_err(
                    |err| process_error("Could not open process input file", err),
                )?))
            }
        };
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
        let process = platform::spawn(&mut command, launcher).await;
        #[cfg(unix)]
        let process = platform::spawn(&mut command);
        let (mut child, tree) =
            process.map_err(|err| process_error("Could not start supervised process", err))?;
        let pid = tree.pid();
        let (lines_tx, lines_rx) = mpsc::channel(LINE_CAPACITY);
        let (activity_tx, activity_rx) = watch::channel(started);
        let activity = spec.idle_timeout.map(|_| activity_tx);
        if let Some(stdout) = child.stdout.take() {
            tokio::spawn(read_lines(
                stdout,
                TranscriptStream::Stdout,
                lines_tx.clone(),
                activity.clone(),
            ));
        }
        if let Some(stderr) = child.stderr.take() {
            tokio::spawn(read_lines(
                stderr,
                TranscriptStream::Stderr,
                lines_tx,
                activity,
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
    exit: watch::Receiver<Option<Result<ExitInfo, AppError>>>,
    cancel: CancelHandle,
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
        loop {
            if let Some(result) = self.exit.borrow_and_update().clone() {
                return result;
            }
            self.exit.changed().await.map_err(|_| {
                AppError::new(ErrorCode::ProcessSpawnFailed, "Process supervisor stopped")
            })?;
        }
    }

    pub async fn kill_tree(&mut self) -> Result<(), AppError> {
        self.cancel.cancel();
        self.wait().await.map(|_| ())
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
) -> Result<ExitInfo, AppError> {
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
        return Err(process_error("Could not terminate process tree", err));
    }
    let (status, timeout_message) = match end {
        End::Exited(status) => (status, None),
        End::Cancelled => (child.wait().await, None),
        End::TimedOut(message) => (child.wait().await, Some(message)),
    };
    let status = status.map_err(|err| process_error("Could not wait for process", err))?;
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
) {
    let mut reader = BufReader::new(ActivityReader {
        inner: pipe,
        activity,
    });
    loop {
        let mut bytes = Vec::new();
        let read = tokio::select! {
            read = reader.read_until(b'\n', &mut bytes) => read,
            _ = tx.closed() => return,
        };
        if !bytes.is_empty()
            && tx
                .send(Ok(RawLine {
                    stream,
                    bytes,
                    received_at: now_utc_ms(),
                }))
                .await
                .is_err()
        {
            return;
        }
        match read {
            Ok(0) => return,
            Ok(_) => {}
            Err(err) => {
                let _ = tx
                    .send(Err(process_error("Could not read process output", err)))
                    .await;
                return;
            }
        }
    }
}

/// Resolve against the host PATH (and PATHEXT on Windows), not the child's env.
pub fn resolve_program(program: impl AsRef<Path>) -> Result<(PathBuf, ProgramKind), AppError> {
    let path = which::which(program.as_ref()).map_err(|_| missing_program())?;
    let kind = program_kind(&path);
    Ok((path, kind))
}

fn program_kind(path: &Path) -> ProgramKind {
    let ext = path.extension().unwrap_or_default();
    if ext.eq_ignore_ascii_case("exe") {
        ProgramKind::Exe
    } else if ext.eq_ignore_ascii_case("cmd") {
        ProgramKind::Cmd
    } else if ext.eq_ignore_ascii_case("bat") {
        ProgramKind::Bat
    } else {
        ProgramKind::Other
    }
}

fn is_batch(kind: ProgramKind) -> bool {
    matches!(kind, ProgramKind::Cmd | ProgramKind::Bat)
}

fn validate_batch_args(program: &Path, args: &[OsString]) -> Result<(), AppError> {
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
    path.canonicalize().map_err(|_| missing_program())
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
