//! Execution contracts. Modules own processes; the kernel owns execution policy.
use crate::{AppError, CapabilityId, CapabilityLookup, ErrorCode};
use arr_types::{
    execution::LaunchPlan,
    runner::{
        contract::{
            AgentEvent, EnvPlan, ExecutionHandle, ExitInfo, ParserCapabilities as SpanCapabilities,
            ParserId, ProgramKind, RawLine, RunnerEvent,
        },
        probe::ErrorHint,
    },
    types::TranscriptStream,
};
use async_trait::async_trait;
use std::{
    ffi::OsString,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    sync::mpsc,
};

pub const CAP_PROCESS: CapabilityId = "exec.process";
pub const CAP_DRIVERS: CapabilityId = "exec.drivers";

/// Raw output reaches the pump before parsing so it can be archived first.
pub struct AgentEventStream {
    pub handle: ExecutionHandle,
    pub events: mpsc::Receiver<Result<RunnerEvent, AppError>>,
    /// Independent of the terminal model event (which can itself be an error).
    pub cleanup: Option<TreeReceipt>,
}

pub type TreeReceipt =
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), AppError>> + Send>>;

/// Preserve the distinction across compatibility APIs which only carry AppError.
pub fn unconfirmed_tree(mut cause: AppError) -> AppError {
    if !tree_unconfirmed(&cause) {
        cause.detail = Some(serde_json::json!({
            "cleanupUnconfirmed": true, "causeCode": cause.code, "causeDetail": cause.detail,
        }));
    }
    if matches!(
        cause.code,
        ErrorCode::CancelledByUser | ErrorCode::RunNotActive | ErrorCode::ProcessTimeout
    ) {
        cause.code = ErrorCode::ProcessSpawnFailed;
        cause.message = "Process tree cleanup was not confirmed".into();
    }
    cause
}

pub fn tree_unconfirmed(error: &AppError) -> bool {
    error
        .detail
        .as_ref()
        .and_then(|d| d["cleanupUnconfirmed"].as_bool())
        == Some(true)
}

pub type EventSink = mpsc::Sender<Result<RunnerEvent, AppError>>;

pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(1800);
pub const MAX_OUTPUT_CHUNK_BYTES: usize = 16 * 1024 * 1024;
pub const VERIFY_OUTPUT_CHUNK_BYTES: usize = 64 * 1024;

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
    /// Deliver bounded byte chunks rather than newline-delimited records.
    pub raw_output: bool,
    /// Resolved executable paths that the caller prohibits for this spawn.
    pub deny_programs: Vec<PathBuf>,
    /// Require the already resolved program to remain a direct verifier executable.
    pub verify_direct: bool,
    /// For proxies such as Cargo via Rustup. This changes argv[0], never
    /// the checked executable path.
    pub verifier_argv0: Option<OsString>,
    /// Maximum size of a pipe record, including its newline if present.
    pub output_chunk_bytes: usize,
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
            raw_output: false,
            deny_programs: Vec::new(),
            verify_direct: false,
            verifier_argv0: None,
            output_chunk_bytes: MAX_OUTPUT_CHUNK_BYTES,
        }
    }
}

pub trait ProcessControl: Send + Sync {
    fn cancel(&self);
}

#[async_trait]
pub trait ProcessHandle: Send {
    fn lines(&mut self) -> Option<mpsc::Receiver<Result<RawLine, AppError>>>;
    fn cancel_handle(&self) -> Arc<dyn ProcessControl>;
    async fn wait(&mut self) -> Result<ExitInfo, AppError>;
    async fn kill_tree(&mut self) -> Result<(), AppError> {
        self.cancel_handle().cancel();
        self.wait().await.map(|_| ())
    }
}

/// Dropping the reader must release the underlying duplex process.
pub struct ProcessPipes {
    pub stdout: Box<dyn AsyncRead + Unpin + Send>,
    pub stdin: Box<dyn AsyncWrite + Unpin + Send>,
}

pub struct PipeSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
    pub remove_env: Vec<OsString>,
    pub set_env: Vec<(OsString, OsString)>,
}

#[async_trait]
pub trait ProcessLauncher: Send + Sync {
    /// Resolve a program for launch, rejecting batch paths that cannot be passed safely to cmd.exe.
    fn resolve_program(&self, program: &Path) -> Result<(PathBuf, ProgramKind), AppError>;
    async fn spawn(&self, spec: SpawnSpec) -> Result<Box<dyn ProcessHandle>, AppError>;
    fn open_pipes(&self, spec: PipeSpec) -> Result<ProcessPipes, AppError>;
}

/// Parser support, independent of which fields were present in an individual run.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ParserCapabilities {
    /// The frozen capability flags persisted with the span and exposed via IPC.
    pub span: SpanCapabilities,
    pub has_tool_events: bool,
    pub has_remote_job: bool,
}

impl ParserCapabilities {
    pub const fn has_structured_usage(&self) -> bool {
        self.span.usage
    }
}

/// Emitted agy write tools verified in stream-json captures, not init.tools.
pub const AGY_WRITE_TOOL_NAMES: &[&str] = &["write_file", "edit_file"];

pub enum ToolOperand {
    Command(String),
    WritePath(String),
}

pub trait StreamParser: Send {
    fn capabilities(&self) -> ParserCapabilities {
        ParserCapabilities::default()
    }

    fn set_work_dir(&mut self, _path: &std::path::Path) {}

    /// Return the original operands from the last record before preview redaction.
    fn take_tool_operands(&mut self) -> Vec<ToolOperand> {
        Vec::new()
    }

    /// Normalize one stdout line, including its original terminator when present.
    fn parse_line(&mut self, bytes: &[u8]) -> Vec<AgentEvent>;

    /// Call after archiving the raw line. Stderr is diagnostic, never stdout JSONL.
    fn feed(&mut self, line: &RawLine) -> Vec<AgentEvent> {
        match line.stream {
            TranscriptStream::Stdout => self.parse_line(&line.bytes),
            TranscriptStream::Stderr | TranscriptStream::Meta => vec![AgentEvent::Unknown],
        }
    }

    /// Emit a fallback Result at EOF if none was reported. Repeated calls are inert.
    /// Process exit, cancellation and timeout are handled by the runner.
    fn finish(&mut self) -> Vec<AgentEvent>;
}

#[async_trait]
pub trait DriverRegistry: Send + Sync {
    fn launch_plan(&self, _path: &Path, kind: ProgramKind) -> LaunchPlan {
        conservative_plan(kind)
    }
    fn drivers(&self) -> Result<std::collections::BTreeMap<String, serde_json::Value>, AppError>;
    fn parser(&self, id: ParserId) -> Box<dyn StreamParser>;
    fn successful_reply(&self, id: ParserId, lines: &[RawLine]) -> bool;
    async fn probe(
        &self,
        launcher: &dyn ProcessLauncher,
        spec: SpawnSpec,
        hints: &[ErrorHint],
    ) -> Result<Vec<RawLine>, AppError>;
    async fn probe_caps(
        &self,
        _launcher: &dyn ProcessLauncher,
        _spec: SpawnSpec,
    ) -> Result<arr_types::ExeCaps, AppError> {
        Err(AppError::not_implemented("drivers.probe_caps"))
    }
}

fn conservative_plan(kind: ProgramKind) -> LaunchPlan {
    match kind {
        ProgramKind::Cmd | ProgramKind::Bat => LaunchPlan::BatchFallback,
        ProgramKind::Exe | ProgramKind::Other => LaunchPlan::Direct,
    }
}

#[derive(Clone, Default)]
pub struct ExecServices {
    process: Option<Arc<dyn ProcessLauncher>>,
    drivers: Option<Arc<dyn DriverRegistry>>,
    assembler: Option<Arc<dyn crate::ContextAssembler>>,
}

impl ExecServices {
    pub fn context_assembler(&self) -> Option<Arc<dyn crate::ContextAssembler>> {
        self.assembler.clone()
    }

    pub fn launch_plan(&self, path: &Path, kind: ProgramKind) -> LaunchPlan {
        self.drivers.as_ref().map_or_else(
            || conservative_plan(kind),
            |drivers| drivers.launch_plan(path, kind),
        )
    }

    pub fn new(process: Arc<dyn ProcessLauncher>, drivers: Arc<dyn DriverRegistry>) -> Self {
        Self {
            process: Some(process),
            drivers: Some(drivers),
            assembler: None,
        }
    }
    pub async fn probe(
        &self,
        spec: SpawnSpec,
        hints: &[ErrorHint],
    ) -> Result<Vec<RawLine>, AppError> {
        self.drivers()?
            .probe(self.process()?.as_ref(), spec, hints)
            .await
    }
    pub fn from_capabilities(lookup: &dyn CapabilityLookup) -> Self {
        Self {
            process: get_capability(lookup, CAP_PROCESS),
            drivers: get_capability(lookup, CAP_DRIVERS),
            assembler: crate::ContextServices::from_capabilities(lookup)
                .map(|context| context.assembler.clone()),
        }
    }
    pub fn process(&self) -> Result<&Arc<dyn ProcessLauncher>, AppError> {
        self.process.as_ref().ok_or_else(|| {
            AppError::new(
                ErrorCode::NodeUnavailable,
                "PROCESS_LAUNCHER_UNAVAILABLE: ProcessLauncher not installed",
            )
        })
    }
    pub fn drivers(&self) -> Result<&Arc<dyn DriverRegistry>, AppError> {
        self.drivers.as_ref().ok_or_else(|| {
            AppError::new(
                ErrorCode::NodeUnavailable,
                "DRIVER_UNAVAILABLE: DriversModule not installed",
            )
        })
    }
}
fn get_capability<T: Clone + 'static>(
    lookup: &dyn CapabilityLookup,
    id: CapabilityId,
) -> Option<T> {
    let capability = lookup.get(id)?;
    let typed = capability.downcast_ref::<T>().cloned();
    if typed.is_none() {
        tracing::warn!(
            capability = id,
            expected = std::any::type_name::<T>(),
            "Execution capability has the wrong type"
        );
    }
    typed
}

/// Host lookup only. Preserve the directory entry for no-follow launch checks;
/// the result is not a validated executable.
pub fn which_program_entry(program: &Path) -> Option<PathBuf> {
    let command = program.to_str()?;
    if !plain_program_text(command)
        || (command.contains(['/', '\\', ':']) && !program.is_absolute())
    {
        return None;
    }
    which::which_global(program).ok()
}

/// Find a configured executable on the host, never relative to the project.
/// For diagnostics this also returns batch shims that cannot be launched safely.
pub fn which_program(program: &Path) -> Option<(PathBuf, ProgramKind)> {
    let path = dunce::canonicalize(which_program_entry(program)?).ok()?;
    absolute_program_path_ok(&path).then(|| {
        let kind = program_kind(&path);
        (path, kind)
    })
}

fn plain_program_text(text: &str) -> bool {
    !text.is_empty()
        && !text.chars().any(char::is_control)
        && !text.split(['/', '\\']).any(|part| part == "..")
}

fn absolute_program_path_ok(path: &Path) -> bool {
    let path = dunce::simplified(path);
    path.is_absolute() && path.to_str().is_some_and(plain_program_text)
}

pub fn launch_path_ok(path: &Path, kind: ProgramKind) -> bool {
    absolute_program_path_ok(path)
        && (!matches!(kind, ProgramKind::Cmd | ProgramKind::Bat)
            || arr_types::template::check_path(dunce::simplified(path), &LaunchPlan::BatchFallback)
                .is_ok())
}

pub fn validate_launch_path(path: &Path, kind: ProgramKind) -> Result<(), AppError> {
    if launch_path_ok(path, kind) {
        Ok(())
    } else {
        Err(AppError::new(
            ErrorCode::UnsafeArgument,
            "Executable path is unsafe to launch",
        ))
    }
}

pub fn validate_verifier_argv(argv: &[String]) -> Result<(), AppError> {
    let Some(program) = argv.first() else {
        return Err(invalid("Verification run must contain an executable"));
    };
    if argv.iter().any(|arg| {
        arg.trim().is_empty()
            || arg.chars().any(char::is_control)
            || arg.contains([
                '&', '|', ';', '<', '>', '$', '`', '%', '^', '!', '"', '\'', '(', ')',
            ])
    }) {
        return Err(invalid(
            "Verification argv contains an empty argument or shell syntax",
        ));
    }
    let path = program.replace('\\', "/");
    let name = path.rsplit('/').next().unwrap_or_default();
    if name.is_empty()
        || name.trim() != name
        || name.ends_with('.')
        || (path == name && name.contains(char::is_whitespace))
        || path.split('/').any(|part| part == "..")
        || (path.contains(':')
            && !path.as_bytes().get(..3).is_some_and(|prefix| {
                prefix[0].is_ascii_alphabetic() && &prefix[1..] == b":/" && !path[2..].contains(':')
            }))
    {
        return Err(invalid("Invalid verification executable path"));
    }
    if path != name && !Path::new(program).is_absolute() && !path.starts_with("./") {
        return Err(invalid(
            "Relative verification executables must start with ./",
        ));
    }
    validate_verifier_name(name)
}

fn validate_verifier_name(name: &str) -> Result<(), AppError> {
    let name = name.to_ascii_lowercase();
    let base = name
        .strip_suffix(".exe")
        .or_else(|| name.strip_suffix(".com"))
        .unwrap_or(&name);
    if [".cmd", ".bat", ".ps1"]
        .iter()
        .any(|ext| name.ends_with(ext))
        || matches!(
            base,
            "sh" | "bash"
                | "dash"
                | "ash"
                | "zsh"
                | "ksh"
                | "fish"
                | "csh"
                | "tcsh"
                | "mksh"
                | "cmd"
                | "command"
                | "powershell"
                | "pwsh"
                | "powershell_ise"
                | "wsl"
                | "env"
                | "busybox"
                | "toybox"
                | "nu"
                | "xonsh"
        )
    {
        return Err(invalid(
            "Shell executables are not allowed in verification argv",
        ));
    }
    Ok(())
}

fn invalid(message: &'static str) -> AppError {
    AppError::new(ErrorCode::ConfigInvalid, message)
}

/// Check the actual launch target, including PATH/PATHEXT and filesystem aliases.
pub fn validate_verifier_program(path: &Path, kind: ProgramKind) -> Result<(), AppError> {
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| invalid("Verification executable has an invalid name"))?;
    validate_verifier_name(name)?;
    if matches!(kind, ProgramKind::Cmd | ProgramKind::Bat)
        || (cfg!(windows) && kind != ProgramKind::Exe)
        || !path.is_absolute()
        || !std::fs::symlink_metadata(path).is_ok_and(|meta| {
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if meta.file_attributes() & 0x400 != 0 {
                    return false;
                }
            }
            meta.is_file()
        })
    {
        return Err(invalid(
            "Verification requires a direct executable (on Windows, use an .exe, not npm.cmd)",
        ));
    }
    Ok(())
}

pub struct VerifierProgram {
    pub path: PathBuf,
    pub argv0: Option<OsString>,
}

/// Resolve explicit ./ paths against the card root, never against the host cwd.
pub fn resolve_verifier_program(
    process: &dyn ProcessLauncher,
    argv: &[String],
    worktree: &Path,
) -> Result<VerifierProgram, AppError> {
    validate_verifier_argv(argv)?;
    let raw = argv[0].replace('\\', "/");
    let (requested, root) = if let Some(relative) = raw.strip_prefix("./") {
        if relative
            .split('/')
            .any(|part| part.is_empty() || part == "." || part.eq_ignore_ascii_case(".git"))
        {
            return Err(invalid("Invalid card-relative verification executable"));
        }
        let root = dunce::canonicalize(worktree)
            .map_err(|_| invalid("Verification worktree is unavailable"))?;
        (root.join(relative), Some(root))
    } else {
        (PathBuf::from(&argv[0]), None)
    };
    let (path, kind) = process.resolve_program(&requested)?;
    let path =
        dunce::canonicalize(path).map_err(|_| invalid("Verification executable is unavailable"))?;
    if root.as_ref().is_some_and(|root| !path.starts_with(root)) {
        return Err(invalid("Verification executable escapes the card worktree"));
    }
    validate_verifier_program(&path, kind)?;
    validate_verifier_program(&path, program_kind(&path))?;
    let argv0 = if requested.file_stem() != path.file_stem() {
        requested.file_name().map(|name| name.to_owned())
    } else {
        None
    };
    Ok(VerifierProgram { path, argv0 })
}

pub fn program_kind(path: &Path) -> ProgramKind {
    let ext = path
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or_default();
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

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn windows_metacharacters_are_forbidden_only_for_batch_launches() -> std::io::Result<()> {
        let native = std::env::current_exe()?;
        let dir = native.parent().ok_or(std::io::ErrorKind::NotFound)?;
        let exe = dir.join("R&D-fixture.exe");
        let batch = dir.join("R&D-fixture.cmd");
        assert!(launch_path_ok(&exe, ProgramKind::Exe));
        assert!(!launch_path_ok(&batch, ProgramKind::Cmd));
        assert!(!launch_path_ok(
            &batch.with_extension("bat"),
            ProgramKind::Bat
        ));
        assert!(!launch_path_ok(
            &dir.join("..\\unsafe.exe"),
            ProgramKind::Exe
        ));
        assert!(!launch_path_ok(
            &dir.join("control\n.exe"),
            ProgramKind::Exe
        ));
        assert!(!launch_path_ok(&dir.join("nul\0.exe"), ProgramKind::Exe));
        assert!(validate_verifier_argv(&[exe.to_string_lossy().into_owned()]).is_err());
        Ok(())
    }
}
