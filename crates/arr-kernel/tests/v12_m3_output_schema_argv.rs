#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;

use arr_kernel::{
    aliases::model::AliasConfig,
    ipc::dto::{Effort, Role},
    runner::{
        contract::{AgentInvokeRequest, ArgTemplate, ProgramKind, RunProfile},
        local_cli::{cli_scopes_for_test, LocalTransport, OutputSchemaRef},
    },
};
use arr_kernel_api::{
    exec::{
        AgentEventStream, ExecServices, PipeSpec, ProcessHandle, ProcessLauncher, ProcessPipes,
        SpawnSpec, StdinInput, StdinPlan,
    },
    AppError, ErrorCode, TestOnly,
};
use async_trait::async_trait;
use std::{
    ffi::OsString,
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::sync::mpsc;

type Result<T = (), E = Box<dyn std::error::Error>> = std::result::Result<T, E>;
const BODY: &[u8] = b"Private prompt with shell characters: !%^&\r\n";
const SESSION: &str = "1ef14ec7-38e9-4a70-9f58-6db42e0bc786";

struct Capture(mpsc::UnboundedSender<SpawnSpec>);

#[async_trait]
impl ProcessLauncher for Capture {
    fn resolve_program(&self, path: &Path) -> Result<(PathBuf, ProgramKind), AppError> {
        Ok((path.into(), ProgramKind::Exe))
    }

    async fn spawn(&self, spec: SpawnSpec) -> Result<Box<dyn ProcessHandle>, AppError> {
        self.0
            .send(spec)
            .map_err(|_| AppError::not_implemented("capture receiver"))?;
        Err(AppError::not_implemented("captured spawn"))
    }

    fn open_pipes(&self, _: PipeSpec) -> Result<ProcessPipes, AppError> {
        Err(AppError::not_implemented("pipes"))
    }
}

struct Lab {
    _temp: tempfile::TempDir,
    base: PathBuf,
    config: AliasConfig,
    runner: LocalTransport,
    spawns: mpsc::UnboundedReceiver<SpawnSpec>,
}

impl Lab {
    fn new() -> Result<Self> {
        let temp = tempfile::Builder::new()
            .prefix("schema fixture ")
            .tempdir()?;
        let base = dunce::canonicalize(temp.path())?;
        let mut config: AliasConfig =
            serde_json::from_str(include_str!("../../../config/model-aliases.json"))?;
        let program = std::env::current_exe()?.to_string_lossy().into_owned();
        for id in ["codex", "claude"] {
            config.executables.get_mut(id).ok_or("driver")?.command = Some(program.clone());
        }
        let (tx, spawns) = mpsc::unbounded_channel();
        let runner = LocalTransport::new(ExecServices::new(
            Arc::new(Capture(tx)),
            Arc::new(fake_exec::FakeDriverRegistry),
        ));
        Ok(Self {
            _temp: temp,
            base,
            config,
            runner,
            spawns,
        })
    }

    fn request(&self, role: Role, kind: ProgramKind) -> Result<(AgentInvokeRequest, PathBuf)> {
        let mut resolved = self
            .config
            .resolve(role, None, Some(Effort::High), Some("local"))?;
        resolved.program_kind = kind;
        let span_id = arr_kernel::ids::new_id();
        let dir = self.base.join(&span_id);
        let cwd = dir.join("work");
        let prompt_file = dir.join("prompt.txt");
        fs::create_dir_all(&cwd)?;
        fs::write(&prompt_file, BODY)?;
        Ok((
            AgentInvokeRequest {
                span_id,
                resolved,
                cwd,
                prompt_file,
                runtime: Default::default(),
                profile: RunProfile::ReadOnlyChat,
            },
            dir,
        ))
    }

    async fn invoke(&self, req: AgentInvokeRequest) -> Result<AgentEventStream, AppError> {
        self.runner
            .invoke_native_for_test(TestOnly::new(), req)
            .await
    }

    fn captured(&mut self, result: Result<AgentEventStream, AppError>) -> Result<SpawnSpec> {
        let error = result.err().ok_or("capture launcher unexpectedly ran")?;
        assert_eq!(error.code, ErrorCode::NotImplemented, "{error}");
        Ok(self.spawns.try_recv()?)
    }

    fn rejected(&mut self, result: Result<AgentEventStream, AppError>) -> Result {
        let error = result.err().ok_or("unexpected process launch")?;
        assert_eq!(error.code, ErrorCode::UnsafeArgument, "{error}");
        assert!(self.spawns.try_recv().is_err());
        Ok(())
    }
}

fn resume_args(resumed: bool) -> Option<Vec<OsString>> {
    resumed.then(|| vec!["resume".into(), SESSION.into()])
}

fn codex_argv(req: &AgentInvokeRequest, resumed: bool) -> Vec<OsString> {
    let mut args = [
        "exec",
        "--json",
        "-m",
        "gpt-6.2-sol",
        "-c",
        "model_reasoning_effort=high",
        "--sandbox",
        "read-only",
        "--skip-git-repo-check",
        "--ignore-user-config",
    ]
    .map(OsString::from)
    .to_vec();
    if resumed {
        args.extend([OsString::from("resume"), SESSION.into()]);
    }
    args.push(if req.resolved.program_kind == ProgramKind::Cmd {
        format!(
            "Read and follow the instructions in {}",
            req.prompt_file.display()
        )
        .into()
    } else {
        "-".into()
    });
    args
}

fn assert_prompt(spec: SpawnSpec, args: &[OsString], dir: &Path, kind: ProgramKind) -> Result {
    assert_eq!(spec.args, args);
    assert_eq!(spec.cwd, dir.join("work"));
    match (kind, spec.stdin) {
        (ProgramKind::Exe, StdinPlan::WriteAndClose(StdinInput::File(path))) => {
            assert_eq!(path, dir.join("prompt.txt"));
        }
        (ProgramKind::Cmd, StdinPlan::CloseImmediately) => {}
        _ => return Err("prompt delivery changed".into()),
    }
    Ok(())
}

fn assert_span(dir: &Path, schema: Option<&[u8]>) -> Result {
    let mut names = fs::read_dir(dir)?
        .map(|entry| entry.map(|entry| entry.file_name()))
        .collect::<std::io::Result<Vec<_>>>()?;
    names.sort();
    assert_eq!(fs::read(dir.join("prompt.txt"))?, BODY);
    assert!(fs::read_dir(dir.join("work"))?.next().is_none());
    if let Some(bytes) = schema {
        assert_eq!(names, ["output-schema.json", "prompt.txt", "work"]);
        assert_eq!(fs::read(dir.join("output-schema.json"))?, bytes);
    } else {
        assert_eq!(names, ["prompt.txt", "work"]);
    }
    Ok(())
}

#[tokio::test]
async fn no_schema_preserves_the_full_launch_and_span_bytes() -> Result {
    let mut lab = Lab::new()?;
    let (schema, resume) = cli_scopes_for_test(TestOnly::new());
    for (kind, resumed, explicit_none) in [
        (ProgramKind::Exe, false, false),
        (ProgramKind::Exe, true, false),
        (ProgramKind::Cmd, true, true),
    ] {
        let (req, dir) = lab.request(Role::Codex, kind)?;
        let expected = codex_argv(&req, resumed);
        let launch = resume.scope(resume_args(resumed), lab.invoke(req));
        let result = if explicit_none {
            schema.scope(None, launch).await
        } else {
            launch.await
        };
        assert_prompt(lab.captured(result)?, &expected, &dir, kind)?;
        assert_span(&dir, None)?;
    }
    Ok(())
}

#[tokio::test]
async fn selected_schema_is_a_single_file_operand_for_exec_and_resume() -> Result {
    use OutputSchemaRef::*;

    let mut lab = Lab::new()?;
    let (schema, resume) = cli_scopes_for_test(TestOnly::new());
    for (variant, name, kind, resumed) in [
        (PlanProposal, "plan-proposal", ProgramKind::Exe, false),
        (PlanSynthesis, "plan-synthesis", ProgramKind::Exe, true),
        (ReviewR1R3, "review-r1r3", ProgramKind::Cmd, true),
        (ReviewR2, "review-r2", ProgramKind::Exe, true),
        (Triage, "triage", ProgramKind::Exe, false),
    ] {
        let (req, dir) = lab.request(Role::Codex, kind)?;
        let mut expected = codex_argv(&req, resumed);
        expected.splice(
            1..1,
            [
                "--output-schema".into(),
                dir.join("output-schema.json").into_os_string(),
            ],
        );
        let result = schema
            .scope(
                Some(variant),
                resume.scope(resume_args(resumed), lab.invoke(req)),
            )
            .await;
        assert_prompt(lab.captured(result)?, &expected, &dir, kind)?;
        let bytes = fs::read(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("schemas")
                .join(format!("arrangement-{name}.v1.strict.schema.json")),
        )?;
        assert_span(&dir, Some(&bytes))?;
    }
    Ok(())
}

#[tokio::test]
async fn non_codex_argv_is_unchanged_unscoped_and_rejects_a_misplaced_scope() -> Result {
    let mut lab = Lab::new()?;
    let (schema, _) = cli_scopes_for_test(TestOnly::new());
    let kind = ProgramKind::Exe;
    let (req, dir) = lab.request(Role::Claude, kind)?;
    let expected = [
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--model",
        "claude-opus-5-5",
        "--effort",
        "high",
        "--permission-mode",
        "plan",
        "--tools",
        "Read,Glob,Grep",
        "--strict-mcp-config",
    ]
    .map(OsString::from);
    let result = lab.invoke(req).await;
    assert_prompt(lab.captured(result)?, &expected, &dir, kind)?;
    assert_span(&dir, None)?;

    let (req, dir) = lab.request(Role::Claude, kind)?;
    let result = schema
        .scope(Some(OutputSchemaRef::Triage), lab.invoke(req))
        .await;
    lab.rejected(result)?;
    assert_span(&dir, None)
}

#[tokio::test]
async fn existing_schema_file_is_never_reused_or_overwritten() -> Result {
    let mut lab = Lab::new()?;
    let (schema, _) = cli_scopes_for_test(TestOnly::new());
    let (req, dir) = lab.request(Role::Codex, ProgramKind::Exe)?;
    let existing = b"not the managed schema\n";
    fs::write(dir.join("output-schema.json"), existing)?;
    let result = schema
        .scope(Some(OutputSchemaRef::Triage), lab.invoke(req))
        .await;
    lab.rejected(result)?;
    assert_span(&dir, Some(existing))
}

#[tokio::test]
async fn preexisting_schema_argument_cannot_override_the_managed_file() -> Result {
    let mut lab = Lab::new()?;
    let (schema, _) = cli_scopes_for_test(TestOnly::new());
    for existing in [
        vec!["--output-schema", "other.json"],
        vec!["--output-schema=other.json"],
    ] {
        let (mut req, dir) = lab.request(Role::Codex, ProgramKind::Exe)?;
        req.resolved.args.splice(
            1..1,
            existing.into_iter().map(|arg| ArgTemplate::Lit(arg.into())),
        );
        let result = schema
            .scope(Some(OutputSchemaRef::Triage), lab.invoke(req))
            .await;
        lab.rejected(result)?;
        assert_span(&dir, None)?;
    }
    Ok(())
}
