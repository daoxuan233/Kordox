//! Opt-in execution adapters for arr-kernel integration tests, never linked into the kernel.
#![allow(dead_code)]

use arr_kernel_api::{exec::*, AppError, ErrorCode, KernelModule, ModuleManifest, Registrar};
use arr_types::{
    runner::{
        contract::{AgentEvent, ExitInfo, ParserId, ProgramKind, RawLine},
        probe::ErrorHint,
    },
    types::TranscriptStream,
};
use async_trait::async_trait;
use serde_json::Value;
use std::{
    collections::BTreeMap,
    io,
    path::{Path, PathBuf},
    pin::Pin,
    process::Stdio,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    task::{Context, Poll},
};
use tokio::{
    io::{AsyncRead, AsyncWriteExt, ReadBuf},
    process::{Child, ChildStdout, Command},
    sync::mpsc,
};

fn failed() -> AppError {
    AppError::new(
        ErrorCode::ProcessSpawnFailed,
        "Unexpected fixture process operation",
    )
}

struct Finished {
    lines: Option<mpsc::Receiver<Result<RawLine, AppError>>>,
    code: Option<i32>,
}
impl Finished {
    fn output(bytes: Vec<u8>, code: Option<i32>) -> Box<dyn ProcessHandle> {
        let (tx, rx) = mpsc::channel(1);
        if !bytes.is_empty() {
            tx.try_send(Ok(RawLine {
                stream: TranscriptStream::Stdout,
                bytes,
                received_at: 0,
            }))
            .unwrap_or_else(|_| unreachable!());
        }
        Box::new(Self {
            lines: Some(rx),
            code,
        })
    }
}
struct Noop;
impl ProcessControl for Noop {
    fn cancel(&self) {}
}
#[async_trait]
impl ProcessHandle for Finished {
    fn lines(&mut self) -> Option<mpsc::Receiver<Result<RawLine, AppError>>> {
        self.lines.take()
    }
    fn cancel_handle(&self) -> Arc<dyn ProcessControl> {
        Arc::new(Noop)
    }
    async fn wait(&mut self) -> Result<ExitInfo, AppError> {
        Ok(ExitInfo { code: self.code })
    }
}

#[derive(Default)]
pub struct FakeProcessLauncher {
    pub calls: AtomicUsize,
}
#[async_trait]
impl ProcessLauncher for FakeProcessLauncher {
    fn resolve_program(&self, p: &Path) -> Result<(PathBuf, ProgramKind), AppError> {
        Ok((p.into(), ProgramKind::Other))
    }
    async fn spawn(&self, _: SpawnSpec) -> Result<Box<dyn ProcessHandle>, AppError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let body = "fixture reply\n```json arrangement-review/v1\n{\"verdict\":\"pass\",\"points\":[]}\n```";
        Ok(Finished::output(body.as_bytes().to_vec(), Some(0)))
    }
    fn open_pipes(&self, _: PipeSpec) -> Result<ProcessPipes, AppError> {
        Err(failed())
    }
}

#[derive(Default)]
pub struct FakeDriverRegistry;
struct Parser;
impl StreamParser for Parser {
    fn parse_line(&mut self, bytes: &[u8]) -> Vec<AgentEvent> {
        let json = serde_json::from_slice::<Value>(bytes).unwrap_or_default();
        let text = json["item"]["text"]
            .as_str()
            .or_else(|| json["result"].as_str())
            .map(str::to_owned)
            .unwrap_or_else(|| String::from_utf8_lossy(bytes).into_owned());
        vec![AgentEvent::Result {
            final_text: Some(text),
            is_error: false,
            duration_ms: None,
        }]
    }
    fn finish(&mut self) -> Vec<AgentEvent> {
        vec![]
    }
}
#[async_trait]
impl DriverRegistry for FakeDriverRegistry {
    fn drivers(&self) -> Result<BTreeMap<String, Value>, AppError> {
        arr_types::catalog::builtin_drivers().map_err(|_| failed())
    }
    fn parser(&self, _: ParserId) -> Box<dyn StreamParser> {
        Box::new(Parser)
    }
    fn successful_reply(&self, _: ParserId, _: &[RawLine]) -> bool {
        false
    }
    async fn probe(
        &self,
        launcher: &dyn ProcessLauncher,
        spec: SpawnSpec,
        _: &[ErrorHint],
    ) -> Result<Vec<RawLine>, AppError> {
        let mut child = launcher.spawn(spec).await?;
        let mut rx = child.lines().ok_or_else(failed)?;
        let mut lines = Vec::new();
        while let Some(line) = rx.recv().await {
            lines.push(line?);
        }
        if child.wait().await?.code != Some(0) {
            return Err(failed());
        }
        Ok(lines)
    }
}

pub struct FakeModule(pub Arc<FakeProcessLauncher>);
impl KernelModule for FakeModule {
    fn manifest(&self) -> ModuleManifest {
        ModuleManifest {
            id: "fixture",
            version: "1",
            api: arr_kernel_api::API_REQ,
            requires: &[],
            provides: &[CAP_PROCESS, CAP_DRIVERS],
        }
    }
    fn register(&self, r: &mut dyn Registrar) -> Result<(), AppError> {
        let process: Arc<dyn ProcessLauncher> = self.0.clone();
        let drivers: Arc<dyn DriverRegistry> = Arc::new(FakeDriverRegistry);
        r.provide_typed(CAP_PROCESS, Arc::new(process))?;
        r.provide_typed(CAP_DRIVERS, Arc::new(drivers))
    }
}
pub fn fake() -> ExecServices {
    ExecServices::new(
        Arc::new(FakeProcessLauncher::default()),
        Arc::new(FakeDriverRegistry),
    )
}

// Protocol and Git regression tests need real pipes or repository mutations. Limit this
// adapter to Git and the specific fixture binary supplied by the test.
pub struct FixtureLauncher(Option<PathBuf>);
pub fn fixtures(binary: Option<PathBuf>) -> ExecServices {
    ExecServices::new(
        Arc::new(FixtureLauncher(binary)),
        Arc::new(FakeDriverRegistry),
    )
}
struct Reader(ChildStdout, Child);
impl AsyncRead for Reader {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_read(cx, buf)
    }
}
#[async_trait]
impl ProcessLauncher for FixtureLauncher {
    fn resolve_program(&self, p: &Path) -> Result<(PathBuf, ProgramKind), AppError> {
        if p == Path::new("git") {
            return Ok((which::which(p).map_err(|_| failed())?, ProgramKind::Other));
        }
        if self.0.as_deref() == Some(p) {
            return Ok((p.to_owned(), ProgramKind::Other));
        }
        Err(failed())
    }
    async fn spawn(&self, spec: SpawnSpec) -> Result<Box<dyn ProcessHandle>, AppError> {
        let git = which::which("git").ok();
        if self.0.as_ref() != Some(&spec.program)
            && spec.program != Path::new("git")
            && git.as_ref() != Some(&spec.program)
        {
            return Err(failed());
        }
        let mut cmd = Command::new(spec.program);
        cmd.args(spec.args)
            .current_dir(spec.cwd)
            .stdout(Stdio::piped())
            .stdin(Stdio::piped())
            .kill_on_drop(true);
        if !spec.env.inherit {
            cmd.env_clear();
        }
        for key in spec.env.remove {
            cmd.env_remove(key);
        }
        cmd.envs(spec.env.set);
        let mut child = cmd.spawn().map_err(|_| failed())?;
        if let Some(mut stdin) = child.stdin.take() {
            match spec.stdin {
                StdinPlan::WriteAndClose(StdinInput::Bytes(bytes)) => {
                    stdin.write_all(&bytes).await.map_err(|_| failed())?
                }
                StdinPlan::CloseImmediately => (),
                _ => return Err(failed()),
            }
        }
        let out = child.wait_with_output().await.map_err(|_| failed())?;
        Ok(Finished::output(out.stdout, out.status.code()))
    }
    fn open_pipes(&self, spec: PipeSpec) -> Result<ProcessPipes, AppError> {
        if self.0.as_ref() != Some(&spec.program) {
            return Err(failed());
        }
        let mut cmd = Command::new(spec.program);
        cmd.args(spec.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        if let Some(dir) = spec.cwd {
            cmd.current_dir(dir);
        }
        for key in spec.remove_env {
            cmd.env_remove(key);
        }
        let mut child = cmd.envs(spec.set_env).spawn().map_err(|_| failed())?;
        let stdin = child.stdin.take().ok_or_else(failed)?;
        let stdout = child.stdout.take().ok_or_else(failed)?;
        Ok(ProcessPipes {
            stdin: Box::new(stdin),
            stdout: Box::new(Reader(stdout, child)),
        })
    }
}
