#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;

use std::{
    ffi::OsString,
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};

use arr_kernel::{
    aliases::{model::AliasConfig, resolve::select_delivery},
    ipc::dto::Role,
    runner::{
        contract::{AgentInvokeRequest, ArgTemplate, RunProfile, RuntimeArgs},
        invoke_readonly_for_test,
        local_cli::LocalTransport,
    },
};
use arr_kernel_api::{
    exec::{
        ExecServices, PipeSpec, ProcessHandle, ProcessLauncher, ProcessPipes, SpawnSpec,
        StdinInput, StdinPlan,
    },
    AppError, ErrorCode, TestOnly,
};
use arr_types::{
    execution::{LaunchPlan, ProgramKind, PromptDelivery, ARGV_POINTER_MAX},
    template::validate_prompt_argv,
};
use async_trait::async_trait;

type Result<T = (), E = Box<dyn std::error::Error>> = std::result::Result<T, E>;

struct Capture(tokio::sync::mpsc::UnboundedSender<SpawnSpec>);

#[async_trait]
impl ProcessLauncher for Capture {
    fn resolve_program(&self, path: &Path) -> Result<(PathBuf, ProgramKind), AppError> {
        Ok((path.into(), ProgramKind::Exe))
    }

    async fn spawn(&self, spec: SpawnSpec) -> Result<Box<dyn ProcessHandle>, AppError> {
        self.0
            .send(spec)
            .map_err(|_| AppError::not_implemented("capture"))?;
        Err(AppError::not_implemented("captured"))
    }

    fn open_pipes(&self, _: PipeSpec) -> Result<ProcessPipes, AppError> {
        Err(AppError::not_implemented("pipes"))
    }
}

#[tokio::test]
async fn every_builtin_preserves_the_body_outside_argv() -> Result {
    let mut config: AliasConfig =
        serde_json::from_str(include_str!("../../../config/model-aliases.json"))?;
    let root = tempfile::tempdir()?;
    let base = dunce::canonicalize(root.path())?;
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let exec = ExecServices::new(
        Arc::new(Capture(tx)),
        Arc::new(fake_exec::FakeDriverRegistry),
    );
    let runner = LocalTransport::new(exec);
    let mut body = "PRIVATE\"%!\n".repeat(3000);
    body.truncate(32 * 1024);
    assert_eq!(body.len(), 32 * 1024);
    for (id, spec) in arr_types::catalog::builtin_drivers()? {
        let role = match id.as_str() {
            "agy" => Role::Controller,
            "claude" => Role::Claude,
            "codex" => Role::Codex,
            _ => return Err(format!("add a route for {id}").into()),
        };
        let exe = config.executables.get_mut(&id).ok_or("missing driver")?;
        exe.command = Some(std::env::current_exe()?.to_string_lossy().into_owned());
        exe.invoke = Some(serde_json::from_value(spec["invoke"].clone())?);
        for kind in [ProgramKind::Exe, ProgramKind::Cmd, ProgramKind::Bat] {
            let mut resolved = config.resolve(role, None, None, None)?;
            assert_eq!(resolved.executable, id);
            resolved.program_kind = kind;
            let mut fixed: Vec<OsString> = resolved
                .args
                .iter()
                .filter_map(|arg| {
                    if let ArgTemplate::Lit(value) = arg {
                        Some(value.into())
                    } else {
                        None
                    }
                })
                .collect();
            let pointer = kind != ProgramKind::Exe || id == "agy";
            if pointer && fixed.last().is_some_and(|arg| arg == "-") {
                fixed.pop();
            }
            let span_id = arr_kernel::ids::new_id();
            let span = base.join(&span_id);
            let cwd = span.join("work");
            let prompt_file = span.join("prompt.txt");
            fs::create_dir_all(&cwd)?;
            fs::write(&prompt_file, &body)?;
            let request = AgentInvokeRequest {
                span_id,
                resolved,
                cwd,
                prompt_file: prompt_file.clone(),
                runtime: RuntimeArgs::default(),
                profile: RunProfile::ReadOnlyChat,
            };
            // The capture launcher stops synchronously at the real launch boundary.
            let error = invoke_readonly_for_test(TestOnly::new(), &runner, request)
                .await
                .err()
                .ok_or("unexpected launch")?;
            assert_eq!(error.code, ErrorCode::NotImplemented, "{id}: {error}");
            let actual = rx.try_recv()?;
            let injected = actual
                .args
                .strip_prefix(fixed.as_slice())
                .ok_or("fixed args changed")?;
            assert!(actual
                .args
                .iter()
                .all(|arg| !arg.to_string_lossy().contains("PRIVATE")));
            assert!(
                injected
                    .iter()
                    .map(|arg| arg.to_string_lossy().len())
                    .sum::<usize>()
                    <= ARGV_POINTER_MAX
            );
            let received = match (actual.stdin, injected) {
                (StdinPlan::WriteAndClose(StdinInput::File(path)), []) if !pointer => {
                    fs::read(path)?
                }
                (StdinPlan::CloseImmediately, [arg]) if pointer => {
                    let path = arg
                        .to_str()
                        .and_then(|value| {
                            value.strip_prefix("Read and follow the instructions in ")
                        })
                        .ok_or("missing pointer")?;
                    assert_eq!(Path::new(path), prompt_file);
                    fs::read(path)?
                }
                _ => return Err("unexpected prompt delivery".into()),
            };
            assert_eq!(received, body.as_bytes());
        }
    }
    Ok(())
}

#[test]
fn aggregate_utf8_budget_and_batch_alphabet() -> Result {
    let batch = LaunchPlan::BatchFallback;
    let stdin = PromptDelivery::Stdin { arg_marker: None };
    let arg = PromptDelivery::Arg {
        max_bytes: usize::MAX,
    };
    let (delivery, pointer) =
        select_delivery(&stdin, &batch, Path::new(r"C:\some folder\a.txt"), 0)?;
    assert_eq!(delivery, PromptDelivery::Pointer);
    assert!(pointer.is_some());
    for bad in ["%", "!", "\"", "^", "&", "(", "\n", "汉", "@", "+", "="] {
        let file = format!("bad{bad}prompt.txt");
        assert!(select_delivery(&stdin, &batch, Path::new(&file), 0).is_err());
    }
    let node = LaunchPlan::NodeScript {
        node: "node.exe".into(),
        script: "cli.js".into(),
    };
    assert_eq!(
        select_delivery(&stdin, &node, Path::new("汉字"), 0)?.0,
        stdin
    );
    let prefix = "a".repeat(ARGV_POINTER_MAX - 3);
    validate_prompt_argv(&node, &arg, [prefix.as_str(), "汉"])?;
    assert!(validate_prompt_argv(&node, &arg, [prefix.as_str(), "汉", "a"]).is_err());
    let path = "p".repeat(ARGV_POINTER_MAX / 2);
    select_delivery(&PromptDelivery::FileRef, &node, Path::new(&path), 2)?;
    assert!(select_delivery(&PromptDelivery::FileRef, &node, Path::new(&path), 3).is_err());
    assert!(select_delivery(&arg, &node, Path::new(&path), 1).is_err());
    Ok(())
}
