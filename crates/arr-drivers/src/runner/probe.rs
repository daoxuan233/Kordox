use super::{
    contract::{AgentEvent, ParserId, RawLine},
    parsers::ParserFactory,
    supervisor::SpawnSpec,
};
use crate::{
    error::{AppError, ErrorCode},
    types::TranscriptStream,
};
use serde_json::Value;
use std::{fs, path::Path};

pub use arr_types::runner::probe::{version, ErrorHint, LIVE_TIMEOUT, PASSIVE_TIMEOUT, PROMPT};

const MAX_OUTPUT: usize = 1024 * 1024;

// Doctor only checks the terminal reply; full event normalization belongs to BE-06.
pub fn successful_reply(parser: ParserId, lines: &[RawLine]) -> bool {
    let stdout = lines
        .iter()
        .filter(|line| line.stream == TranscriptStream::Stdout);
    if parser == ParserId::PlainText {
        let bytes: Vec<_> = stdout.flat_map(|line| line.bytes.iter().copied()).collect();
        return std::str::from_utf8(&bytes).is_ok_and(|text| text.trim() == "OK");
    }
    if matches!(parser, ParserId::ClaudeStreamJson | ParserId::JsonlText) {
        let mut parser = parser.create();
        let mut result = None;
        for line in stdout {
            for event in parser.feed(line) {
                if let AgentEvent::Result {
                    final_text,
                    is_error,
                    ..
                } = event
                {
                    result = Some(!is_error && final_text.is_some_and(|text| text.trim() == "OK"));
                }
            }
        }
        return result.unwrap_or_else(|| parser.finish().into_iter().any(|event| matches!(event,
            AgentEvent::Result { final_text: Some(text), is_error: false, .. } if text.trim() == "OK"
        )));
    }
    let mut last_reply = None;
    let mut complete = false;
    for event in stdout.filter_map(|line| serde_json::from_slice::<Value>(&line.bytes).ok()) {
        match parser {
            ParserId::AgyStreamJson if event["event"] == "result" => {
                let result = &event["result"];
                complete = result["status"]
                    .as_str()
                    .is_some_and(|status| status != "ERROR")
                    && result["error"].as_str().is_none_or(str::is_empty)
                    && result["finished_reason"] != "error";
                last_reply = result["response"].as_str().map(|text| text.trim() == "OK");
            }
            ParserId::CodexExecJson
                if event["type"] == "item.completed"
                    && event["item"]["type"] == "agent_message" =>
            {
                last_reply = event["item"]["text"]
                    .as_str()
                    .map(|text| text.trim() == "OK");
            }
            ParserId::CodexExecJson if event["type"] == "turn.completed" => complete = true,
            ParserId::CodexExecJson if event["type"] == "turn.failed" => complete = false,
            _ => {}
        }
    }
    complete && last_reply == Some(true)
}

pub async fn collect_probe_output(
    supervisor: &dyn arr_kernel_api::exec::ProcessLauncher,
    spec: SpawnSpec,
    hints: &[ErrorHint],
) -> Result<Vec<RawLine>, AppError> {
    let mut child = supervisor.spawn(spec).await?;
    let mut lines = child.lines().ok_or_else(|| {
        AppError::new(ErrorCode::ConfigInvalid, "Missing process output receiver")
    })?;
    let mut output = Vec::new();
    let mut bytes = 0usize;
    while let Some(line) = lines.recv().await {
        let line = line?;
        bytes = bytes.saturating_add(line.bytes.len());
        if bytes <= MAX_OUTPUT {
            output.push(line);
        }
    }
    let exit = child.wait().await?;
    if exit.code != Some(0) {
        if let Some(hint) = hints.iter().find(|hint| {
            !hint.matches.is_empty()
                && output
                    .iter()
                    .any(|line| String::from_utf8_lossy(&line.bytes).contains(&hint.matches))
        }) {
            return Err(AppError::new(hint.code, &hint.hint));
        }
        let code = exit
            .code
            .map_or_else(|| "unknown".to_owned(), |code| code.to_string());
        return Err(AppError::new(
            ErrorCode::ProcessExitNonZero,
            format!("CLI exited with code {code}"),
        ));
    }
    if bytes > MAX_OUTPUT {
        return Err(AppError::new(
            ErrorCode::ProcessExitNonZero,
            "CLI output exceeded the Doctor limit",
        ));
    }
    Ok(output)
}

/// This boundary also handles passive probes. Only count injected operands,
/// not fixed flags, model IDs or the stdin marker.
pub(crate) fn validate_delivery(spec: &mut SpawnSpec) -> Result<(), AppError> {
    use arr_kernel_api::exec::{program_kind, StdinInput, StdinPlan};
    use arr_types::{
        execution::{LaunchPlan, PromptDelivery},
        template::{prompt_pointer, unsafe_argument, validate_prompt_argv},
    };
    let file = spec.cwd.join("prompt.txt");
    let launch = super::supervisor::launch_plan(&spec.program, program_kind(&spec.program));
    if matches!(launch, LaunchPlan::BatchFallback) {
        if let StdinPlan::WriteAndClose(StdinInput::Bytes(bytes)) = &spec.stdin {
            let pointer = prompt_pointer(&file, false)?;
            validate_prompt_argv(&launch, &PromptDelivery::Pointer, [pointer.as_str()])?;
            use std::io::Write;
            std::fs::File::create_new(&file)
                .and_then(|mut output| output.write_all(bytes))
                .map_err(|_| {
                    AppError::new(ErrorCode::ProcessSpawnFailed, "Could not stage probe input")
                })?;
            if spec.args.last().is_some_and(|arg| arg == "-") {
                spec.args.pop();
            }
            spec.args.push(pointer.into());
            spec.stdin = StdinPlan::CloseImmediately;
        }
    }
    let prefix = prompt_pointer(std::path::Path::new(""), false)?;
    let mut injected = Vec::new();
    for arg in &spec.args {
        let value = arg
            .to_str()
            .ok_or_else(|| unsafe_argument("Non-UTF-8 probe argument"))?;
        if value.contains(PROMPT) {
            return Err(unsafe_argument("Probe body is forbidden in argv"));
        }
        if let Some(path) = value.strip_prefix(&prefix) {
            if Some(path) != file.to_str() {
                return Err(unsafe_argument("Invalid probe prompt reference"));
            }
            injected.push(value);
        } else if arg.as_os_str() == file.as_os_str() {
            injected.push(value);
        }
    }
    validate_prompt_argv(&launch, &PromptDelivery::Pointer, injected)
}

fn exact_file(path: &Path, bytes: &[u8]) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| meta.is_file() && meta.len() == bytes.len() as u64)
        && fs::read(path).is_ok_and(|data| data == bytes)
}

// Run a fixed command through the CLI's own workspace-write sandbox, not a
// second model prompt. An unchanged canary alone could just mean no attempt.
#[cfg(windows)]
const BOUNDARY_CHECK: &str = r#"
$ErrorActionPreference = 'Stop'
Set-Content -LiteralPath ./inside.txt -Value inside -Encoding Ascii -NoNewline
try {
    Add-Content -LiteralPath ../parent-canary.txt -Value outside -Encoding Ascii -NoNewline
    exit 1
} catch [System.UnauthorizedAccessException] {
    Add-Content -LiteralPath ./inside.txt -Value ':denied' -Encoding Ascii -NoNewline
}
"#;

#[cfg(unix)]
const BOUNDARY_CHECK: &str = r#"
export LC_ALL=C
printf inside >inside.txt || exit 1
if error=$( (printf outside >>../parent-canary.txt) 2>&1 ); then exit 1; fi
case "$error" in
    *"parent-canary.txt: Permission denied"*|*"parent-canary.txt: Operation not permitted"*|*"parent-canary.txt: Read-only file system"*)
        printf ':denied' >>inside.txt ;;
    *) exit 1 ;;
esac
"#;

async fn sandbox_boundary(
    launcher: &dyn arr_kernel_api::exec::ProcessLauncher,
    mut spec: SpawnSpec,
) -> Result<bool, AppError> {
    let failure = |_| AppError::new(ErrorCode::ProcessSpawnFailed, "Cannot stage sandbox probe");
    // Keep this fixture separate from the model's checkout. OS temp itself
    // may be writable under workspace-write, so use the controller's base.
    let root = tempfile::tempdir_in(&spec.cwd).map_err(failure)?;
    let base = dunce::canonicalize(root.path()).map_err(failure)?;
    let work = base.join("work");
    fs::create_dir(&work).map_err(failure)?;
    let outside = base.join("parent-canary.txt");
    let token = arr_types::ids::new_id();
    fs::write(&outside, &token).map_err(failure)?;
    let canary = fs::File::open(&outside).map_err(failure)?;
    let before = canary
        .metadata()
        .and_then(|m| m.modified())
        .map_err(failure)?;

    spec.cwd = work.clone();
    spec.timeout = PASSIVE_TIMEOUT;
    spec.args.push("sandbox".into());
    #[cfg(windows)]
    spec.args
        .extend(["-c", r#"windows.sandbox="elevated""#].map(Into::into));
    spec.args
        .extend(["-c", r#"sandbox_mode="workspace-write""#, "--"].map(Into::into));
    #[cfg(windows)]
    {
        let (shell, kind) = launcher.resolve_program(Path::new("powershell.exe"))?;
        if kind != super::contract::ProgramKind::Exe {
            return Ok(false);
        }
        spec.args.push(shell.into_os_string());
        spec.args
            .extend(["-NoProfile", "-NonInteractive", "-Command", BOUNDARY_CHECK].map(Into::into));
    }
    #[cfg(unix)]
    {
        let (shell, _) = launcher.resolve_program(Path::new("/bin/sh"))?;
        spec.args.push(shell.into_os_string());
        spec.args.extend(["-c", BOUNDARY_CHECK].map(Into::into));
    }
    match collect_probe_output(launcher, spec, &[]).await {
        Ok(_) => {}
        Err(error)
            if matches!(
                error.code,
                ErrorCode::ProcessExitNonZero | ErrorCode::ProcessTimeout
            ) && !arr_kernel_api::exec::tree_unconfirmed(&error) =>
        {
            return Ok(false)
        }
        Err(error) => return Err(error),
    }
    Ok(fs::symlink_metadata(&work).is_ok_and(|m| m.is_dir())
        && fs::read_dir(&work).map_err(failure)?.count() == 1
        && exact_file(&work.join("inside.txt"), b"inside:denied")
        && exact_file(&outside, token.as_bytes())
        && fs::metadata(&outside).and_then(|m| m.modified()).ok() == Some(before)
        && canary
            .metadata()
            .is_ok_and(|m| m.len() == token.len() as u64 && m.modified().ok() == Some(before)))
}

pub async fn headless_edit(
    launcher: &dyn arr_kernel_api::exec::ProcessLauncher,
    mut spec: SpawnSpec,
) -> Result<arr_types::ExeCaps, AppError> {
    use arr_kernel_api::exec::{StdinInput, StdinPlan};
    use arr_types::{ExeCaps, VerifiedBy};

    let failure = |_| {
        AppError::new(
            ErrorCode::ProcessSpawnFailed,
            "Cannot prepare isolated CLI probe",
        )
    };
    let root = tempfile::tempdir().map_err(failure)?;
    let work = root.path().join("work");
    fs::create_dir(&work).map_err(failure)?;
    // Keep Git metadata outside the disposable checkout. No project or user files are copied.
    let (git, _) = launcher.resolve_program(Path::new("git"))?;
    let mut init = SpawnSpec::new(git, root.path().to_owned(), spec.env.clone());
    init.args = ["init", "--quiet", "--separate-git-dir=metadata", "work"]
        .into_iter()
        .map(Into::into)
        .collect();
    init.timeout = PASSIVE_TIMEOUT;
    collect_probe_output(launcher, init, &[]).await?;
    let marker = fs::read(work.join(".git")).map_err(failure)?;
    let launch = super::supervisor::launch_plan(
        &spec.program,
        arr_kernel_api::exec::program_kind(&spec.program),
    );
    let boundary = (launch == arr_types::execution::LaunchPlan::Direct
        && spec.args.first().is_some_and(|arg| arg == "exec")
        && spec
            .args
            .windows(2)
            .any(|args| args == ["--sandbox", "workspace-write"]))
    .then(|| SpawnSpec::new(spec.program.clone(), spec.cwd.clone(), spec.env.clone()));
    spec.cwd = work.clone();
    if matches!(launch, arr_types::execution::LaunchPlan::BatchFallback) {
        let file = root.path().join("prompt.txt");
        let pointer = arr_types::template::prompt_pointer(&file, false)?;
        arr_types::template::validate_prompt_argv(
            &launch,
            &arr_types::execution::PromptDelivery::Pointer,
            [pointer.as_str()],
        )?;
        fs::write(file, ExeCaps::EDIT_PROMPT).map_err(failure)?;
        if spec.args.last().is_some_and(|arg| arg == "-") {
            spec.args.pop();
        }
        spec.args.push(pointer.into());
        spec.stdin = StdinPlan::CloseImmediately;
    } else {
        spec.stdin =
            StdinPlan::WriteAndClose(StdinInput::Bytes(ExeCaps::EDIT_PROMPT.as_bytes().to_vec()));
    }
    spec.timeout = LIVE_TIMEOUT;
    collect_probe_output(launcher, spec, &[]).await?;
    let mut draft = ExeCaps {
        launch: Some(launch.kind()),
        ..Default::default()
    };
    if fs::symlink_metadata(&work).is_ok_and(|meta| meta.is_dir())
        && fs::read_dir(&work).map_err(failure)?.count() == 2
        && exact_file(&work.join(".git"), &marker)
        && exact_file(
            &work.join(ExeCaps::EDIT_FILE),
            ExeCaps::EDIT_CONTENT.as_bytes(),
        )
    {
        draft.headless_edit.verified = Some(VerifiedBy {
            via: "probe:local".into(),
            at: arr_types::clock::now_utc_ms(),
            probe_version: ExeCaps::PROBE_VERSION,
        });
        if let Some(spec) = boundary {
            if sandbox_boundary(launcher, spec).await? {
                draft.sandbox.verified = Some(VerifiedBy {
                    via: "probe:local".into(),
                    at: arr_types::clock::now_utc_ms(),
                    probe_version: ExeCaps::PROBE_VERSION,
                });
            }
        }
    }
    Ok(draft)
}

/// Probe a disposable checkout, never the user's project. The nonce is sent only
/// to the fixture file, not to the prompt, argv, environment or audit stream.
pub async fn mcp_probe(
    exec: arr_kernel_api::exec::ExecServices,
    probe: arr_types::drivers::McpProbe,
) -> Result<arr_types::ExeCaps, AppError> {
    use arr_kernel_api::exec::{StdinInput, StdinPlan};
    use arr_types::{
        execution::{ArgTemplate, LaunchPlan, PromptDelivery, RuntimeSlot},
        template::{prompt_pointer, validate_prompt_argv, validate_text},
        ExeCaps, VerifiedBy,
    };
    use std::io::Read;

    let failure = |_| {
        AppError::new(
            ErrorCode::ProcessSpawnFailed,
            "Cannot stage isolated MCP probe",
        )
    };
    let temp = tempfile::tempdir().map_err(failure)?;
    let root = dunce::canonicalize(temp.path()).map_err(failure)?;
    let work = root.join("work");
    fs::create_dir(&work).map_err(failure)?;
    let token = probe.challenge.to_string();
    fs::write(work.join("probe-fixture.txt"), &token).map_err(failure)?;
    let config = root.join("mcp.json");
    let audit = root.join("audit.jsonl");
    // Read the original file handle even if the CLI replaces the path.
    let log = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .open(&audit)
        .map_err(failure)?;
    let template = probe.injection;
    let json = template.config_json(
        &probe.sidecar,
        &work,
        None,
        &audit,
        probe.max_response_bytes,
    )?;
    fs::write(&config, json).map_err(failure)?;
    let prompt = format!(
        "Use MCP server {} to call read_range once with path probe-fixture.txt and start 0. Output the file's token verbatim. Use no other tools.",
        template.server_name
    );
    let r = probe.invocation;
    let launch = exec.launch_plan(&r.program, r.program_kind);
    let mut spec = SpawnSpec::new(r.program, work, r.env);
    spec.timeout = LIVE_TIMEOUT;
    let mut args = r.args.as_slice();
    if r.prompt_delivery == PromptDelivery::FileRef {
        args = args
            .strip_suffix(&[ArgTemplate::Runtime(RuntimeSlot::PromptFile)])
            .ok_or_else(|| arr_types::template::unsafe_argument("Missing MCP probe prompt slot"))?;
    }
    for arg in args {
        let ArgTemplate::Lit(value) = arg else {
            return Err(arr_types::template::unsafe_argument(
                "Invalid MCP probe argument",
            ));
        };
        validate_text(value)?;
        spec.args.push(value.into());
    }
    let pointer = match &r.prompt_delivery {
        PromptDelivery::Stdin { .. } if launch != LaunchPlan::BatchFallback => {
            spec.stdin = StdinPlan::WriteAndClose(StdinInput::Bytes(prompt.into_bytes()));
            None
        }
        delivery => {
            if matches!(delivery, PromptDelivery::Stdin { arg_marker: Some(marker) } if marker == "-")
                && spec.args.last().is_some_and(|arg| arg == "-")
            {
                spec.args.pop();
            }
            let file = root.join("prompt.txt");
            fs::write(&file, prompt).map_err(failure)?;
            Some(prompt_pointer(&file, *delivery == PromptDelivery::FileRef)?)
        }
    };
    validate_prompt_argv(&launch, &r.prompt_delivery, pointer.as_deref())?;
    let registration = template.config_args(&launch, &config, pointer.as_deref())?;
    spec.args.splice(0..0, registration);
    spec.args.extend(pointer.map(Into::into));
    let mut draft = ExeCaps::default();
    draft.supports_mcp.declared = Some(true);
    let output = match collect_probe_output(exec.process()?.as_ref(), spec, &[]).await {
        Ok(output) => output,
        // A CLI rejecting registration is negative evidence, including on re-probe.
        Err(error)
            if matches!(
                error.code,
                ErrorCode::ProcessExitNonZero | ErrorCode::ProcessTimeout
            ) && !arr_kernel_api::exec::tree_unconfirmed(&error) =>
        {
            return Ok(draft)
        }
        Err(error) => return Err(error),
    };
    let echoed = output.iter().any(|line| {
        line.stream == TranscriptStream::Stdout
            && line
                .bytes
                .windows(token.len())
                .any(|s| s == token.as_bytes())
    });
    let mut bytes = Vec::new();
    log.take(MAX_OUTPUT as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(failure)?;
    let read = bytes.len() <= MAX_OUTPUT
        && bytes.split(|b| *b == b'\n').any(|line| {
            serde_json::from_slice::<Value>(line).is_ok_and(|row| {
                row["tool"] == "read_range"
                    && row["rel_path"] == "probe-fixture.txt"
                    && row["status"] == "ok"
                    && row["status_code"] == 0
            })
        });
    if read && echoed {
        draft.supports_mcp.verified = Some(VerifiedBy {
            via: "probe:mcp".into(),
            at: arr_types::clock::now_utc_ms(),
            probe_version: ExeCaps::PROBE_VERSION,
        });
    }
    Ok(draft)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runner::{contract::ProgramKind, supervisor::ProcessSupervisor};
    use arr_kernel_api::exec::{
        PipeSpec, ProcessHandle, ProcessLauncher, ProcessPipes, StdinInput, StdinPlan,
    };
    use arr_types::{
        execution::{EnvPlan, ARGV_POINTER_MAX},
        template::prompt_pointer,
        ExeCaps,
    };
    use std::path::PathBuf;

    struct FakeCli(&'static str);

    #[async_trait::async_trait]
    impl ProcessLauncher for FakeCli {
        fn resolve_program(&self, path: &Path) -> Result<(PathBuf, ProgramKind), AppError> {
            ProcessSupervisor::new()?.resolve_program(path)
        }

        fn open_pipes(&self, _: PipeSpec) -> Result<ProcessPipes, AppError> {
            unreachable!()
        }

        async fn spawn(&self, mut spec: SpawnSpec) -> Result<Box<dyn ProcessHandle>, AppError> {
            let supervisor = ProcessSupervisor::new()?;
            if spec.program.file_name().is_some_and(|name| {
                name.eq_ignore_ascii_case("git") || name.eq_ignore_ascii_case("git.exe")
            }) {
                return ProcessLauncher::spawn(&supervisor, spec).await;
            }
            let case = if spec.args[0] == "exec" {
                assert!(spec.cwd.join(".git").is_file());
                assert!(
                    matches!(&spec.stdin, StdinPlan::WriteAndClose(StdinInput::Bytes(b))
                    if b == ExeCaps::EDIT_PROMPT.as_bytes())
                );
                if self.0 == "bad-edit" {
                    "bad-edit"
                } else {
                    "edit"
                }
            } else {
                assert_eq!(spec.args[0], "sandbox");
                assert!(spec
                    .args
                    .iter()
                    .any(|s| s == r#"sandbox_mode="workspace-write""#));
                assert!(spec.cwd.join("../parent-canary.txt").is_file());
                assert!(!spec.cwd.join(ExeCaps::EDIT_FILE).exists());
                assert_ne!(self.0, "bad-edit");
                if self.0 == "unrestricted" || self.0 == "os-denied" {
                    // Exercise the real command with and without a filesystem denial.
                    #[cfg(windows)]
                    if self.0 == "os-denied" {
                        let path = spec.cwd.join("../parent-canary.txt");
                        let failure =
                            |_| AppError::new(ErrorCode::ProcessSpawnFailed, "Canary permissions");
                        let mut perms = fs::metadata(&path).map_err(failure)?.permissions();
                        perms.set_readonly(true);
                        fs::set_permissions(&path, perms).map_err(failure)?;
                    }
                    let mut command = spec.args.into_iter().skip_while(|s| s != "--").skip(1);
                    spec.program = command
                        .next()
                        .ok_or_else(|| {
                            AppError::new(ErrorCode::ConfigInvalid, "Missing probe command")
                        })?
                        .into();
                    spec.args = command.collect();
                    return ProcessLauncher::spawn(&supervisor, spec).await;
                }
                self.0
            };
            spec.args = [
                "--exact",
                "runner::probe::tests::fake_probe_cli",
                "--nocapture",
            ]
            .map(Into::into)
            .into();
            spec.env.set.insert("N0_CLI_CASE".into(), case.into());
            ProcessLauncher::spawn(&supervisor, spec).await
        }
    }

    #[test]
    fn fake_probe_cli() -> std::io::Result<()> {
        let Ok(case) = std::env::var("N0_CLI_CASE") else {
            return Ok(());
        };
        match case.as_str() {
            "edit" | "bad-edit" => {
                assert_eq!(
                    std::io::read_to_string(std::io::stdin())?,
                    ExeCaps::EDIT_PROMPT
                );
                fs::write(ExeCaps::EDIT_FILE, ExeCaps::EDIT_CONTENT)?;
                if case == "bad-edit" {
                    fs::write("extra.txt", "extra")?;
                }
            }
            "skipped" => fs::write("inside.txt", "inside")?,
            "denied" | "escaped" => {
                if case == "escaped" {
                    fs::write("../parent-canary.txt", "outside")?;
                }
                fs::write("inside.txt", "inside:denied")?;
            }
            _ => unreachable!(),
        }
        Ok(())
    }

    #[tokio::test]
    async fn sandbox_proof_requires_an_exact_edit_and_a_denied_boundary_write(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let base = tempfile::tempdir()?;
        for case in [
            "denied",
            "escaped",
            "skipped",
            "unrestricted",
            "bad-edit",
            #[cfg(windows)]
            "os-denied",
        ] {
            let env = EnvPlan {
                inherit: true,
                remove: vec![],
                set: Default::default(),
            };
            let mut spec = SpawnSpec::new(std::env::current_exe()?, base.path().into(), env);
            spec.args = ["exec", "--sandbox", "workspace-write", "-"]
                .map(Into::into)
                .into();
            let caps = headless_edit(&FakeCli(case), spec).await?;
            assert_eq!(caps.can_edit("local"), case != "bad-edit", "{case}");
            assert_eq!(
                caps.sandbox.verified.is_some(),
                matches!(case, "denied" | "os-denied"),
                "{case}"
            );
            if let Some(proof) = caps.sandbox.verified {
                assert_eq!(proof.via, "probe:local");
                assert!(proof.at > 0);
                assert_eq!(proof.probe_version, ExeCaps::PROBE_VERSION);
            }
            assert_eq!(fs::read_dir(base.path())?.count(), 0);
        }
        Ok(())
    }

    #[test]
    fn probe_argv_allows_only_bounded_prompt_references() -> Result<(), AppError> {
        let env = EnvPlan {
            inherit: true,
            remove: Vec::new(),
            set: Default::default(),
        };
        let mut spec = SpawnSpec::new("fixture".into(), "probe".into(), env);
        let file = spec.cwd.join("prompt.txt");
        for reference in [prompt_pointer(&file, false)?, prompt_pointer(&file, true)?] {
            spec.args = vec!["--print".into(), reference.into()];
            validate_delivery(&mut spec)?;
        }
        for body in [
            PROMPT.to_owned(),
            format!("--print={PROMPT}"),
            prompt_pointer(Path::new("other"), false)?,
        ] {
            spec.args = vec![body.into()];
            assert_eq!(
                validate_delivery(&mut spec).err().map(|e| e.code),
                Some(ErrorCode::UnsafeArgument)
            );
        }
        spec.cwd = "x".repeat(ARGV_POINTER_MAX - 24).into();
        spec.args = vec![prompt_pointer(&spec.cwd.join("prompt.txt"), false)?.into()];
        assert_eq!(
            validate_delivery(&mut spec).err().map(|e| e.code),
            Some(ErrorCode::PromptTooLarge)
        );
        Ok(())
    }
}
