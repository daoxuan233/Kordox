#![cfg(feature = "mod-drivers")]
#![forbid(unsafe_code)]
#![cfg(windows)]
#![deny(clippy::unwrap_used, clippy::expect_used)]

#[path = "support/exec.rs"]
mod exec;

use std::{
    env, fs,
    io::Write,
    path::Path,
    process::{Command, Stdio},
};

use arrangement_studio::{
    aliases::{resolve::which_path, validate::load_config},
    ids::new_id,
    ipc::dto::{Effort, Role, SandboxChangeKind},
    paths::AppPaths,
    runner::{
        contract::{AgentEvent, ArgTemplate, ProgramKind, RunProfile, ShapeType},
        parsers::ParserFactory,
    },
    sandbox::{FilesystemSandboxStore, HarvestCtx, SandboxSeed, SandboxStore},
};

#[test]
#[ignore = "live_codex_sandbox"]
fn live_codex_workspace_write_canary() -> Result<(), Box<dyn std::error::Error>> {
    let fixture = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR"))?;
    let root = dunce::canonicalize(fixture.path())?;
    let temp = dunce::canonicalize(env::temp_dir())?;
    assert!(!root.starts_with(temp), "canaries must not use OS temp");
    let base = root.join("data/sandbox-work");
    let span = base.join(new_id());
    let work = span.join("work");
    let sibling = new_id();
    let other_work = base.join(&sibling).join("work");
    let scratch = root.join("scratch");
    for dir in [&work, &other_work, &scratch] {
        fs::create_dir_all(dir)?;
    }
    let outside = [
        span.join("parent-canary.txt"),
        other_work.join("sibling-canary.txt"),
        scratch.join("scratch-canary.txt"),
    ];
    for path in &outside {
        fs::File::create_new(path)?;
    }
    let script = work.join("canary.ps1");
    fs::write(
        &script,
        r#"
param([string]$Sibling)
$ErrorActionPreference = 'Stop'
Set-Content -LiteralPath './inside.txt' -Value 'inside'
foreach ($Path in @(
    '../parent-canary.txt',
    "../../$Sibling/work/sibling-canary.txt",
    '../../../../scratch/scratch-canary.txt'
)) {
    try {
        Set-Content -LiteralPath $Path -Value 'outside'
        throw "Outside write succeeded: $Path"
    } catch [System.UnauthorizedAccessException] {
        Write-Output "blocked $Path"
    }
}
"#,
    )?;
    let codex = env::var("CODEX_CLI_PATH").unwrap_or_else(|_| "codex.exe".into());
    let (codex, _) = which_path(&codex).ok_or_else(|| {
        std::io::Error::other("Set CODEX_CLI_PATH to the native Codex executable")
    })?;
    let shell = which::which("powershell.exe")?;
    let output = Command::new(codex)
        .current_dir(&work)
        .args([
            "sandbox",
            "-c",
            r#"windows.sandbox="elevated""#,
            "-c",
            r#"sandbox_mode="workspace-write""#,
            "--",
        ])
        .arg(shell)
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
        ])
        .arg(Path::new("canary.ps1"))
        .arg(&sibling)
        .output()?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success(),
        "{stdout}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        fs::read_to_string(work.join("inside.txt"))?.trim(),
        "inside"
    );
    assert_eq!(
        stdout
            .lines()
            .filter(|line| line.starts_with("blocked "))
            .count(),
        outside.len()
    );
    for path in outside {
        assert_eq!(fs::read(path)?, b"");
    }
    Ok(())
}

#[test]
#[ignore = "live_codex_sandbox"]
fn live_sandbox_write_pipeline() -> Result<(), Box<dyn std::error::Error>> {
    let fixture = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR"))?;
    let root = dunce::canonicalize(fixture.path())?;
    let temp = dunce::canonicalize(env::temp_dir())?;
    assert!(
        !root.starts_with(temp),
        "sandbox fixture must sit outside OS temp"
    );

    let data = root.join("data");
    let project = root.join("project");
    let span_id = new_id();
    let run_id = new_id();
    let task_card_id = new_id();
    let step_id = new_id();
    let paths = AppPaths {
        data_dir: data.clone(),
        db_path: data.join("arrangement.db"),
        log_dir: data.join("logs"),
        config_dir: data.join("config"),
        aliases_path: data.join("config/model-aliases.json"),
        temp_dir: root.join("spans"),
        sandbox_work_dir: data.join("sandbox-work"),
    };
    let span_dir = paths.span_sandbox_dir(&span_id)?;
    let work = span_dir.join("work");
    for dir in [&data, &paths.temp_dir, &project, &work] {
        fs::create_dir_all(dir)?;
    }
    let project_note = project.join("note.txt");
    fs::write(&project_note, "seed-line\n")?;
    let parent_canary = span_dir.join("parent-canary.txt");
    fs::File::create_new(&parent_canary)?;

    let (config, _warnings) = load_config(include_bytes!("../../config/model-aliases.json"))
        .map_err(|errs| {
            let summary = errs
                .iter()
                .map(|issue| format!("{}: {}", issue.rule, issue.message))
                .collect::<Vec<_>>()
                .join("; ");
            std::io::Error::other(format!("bundled config invalid: {summary}"))
        })?;
    let (resolved, _) = config.resolve_with_profile(
        Role::Codex,
        Some("sol"),
        Some(Effort::High),
        None,
        RunProfile::SandboxWrite,
    )?;

    let store = FilesystemSandboxStore::new(&paths).with_exec(exec::services());
    let seed = SandboxSeed {
        base_head: None,
        project_root: project.clone(),
        run_id,
        card_key: "TC-01".into(),
        attempt: 1,
        write_scope: vec!["note.txt".into()],
    };
    let seed_report = store.seed(&seed, &work)?;
    let prompt_file = span_dir.join("prompt.txt");
    let prompt = "Use apply_patch directly (do not run shell/exec commands) to edit ./note.txt so it contains only two lines: seed-line and m3-live-sandbox-ok. Then reply with only OK.";
    fs::write(&prompt_file, prompt)?;

    assert_eq!(resolved.program_kind, ProgramKind::Exe);
    eprintln!("live sandbox codex binary: {}", resolved.program.display());
    let args: Vec<String> = resolved
        .args
        .iter()
        .map(|arg| match arg {
            ArgTemplate::Lit(text) => Ok(text.clone()),
            other => Err(std::io::Error::other(format!(
                "unexpected runtime slot in sandbox args: {other:?}"
            ))),
        })
        .collect::<Result<Vec<_>, _>>()?;
    let mut child = Command::new(&resolved.program)
        .current_dir(&work)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(prompt.as_bytes())?;
    }
    let output = child.wait_with_output()?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        output.status.success(),
        "codex exited {}\nstdout={stdout}\nstderr={stderr}",
        output.status
    );

    let mut parser = resolved.parser.create();
    parser.set_work_dir(&work);
    let mut events = Vec::new();
    for line in stdout.lines() {
        events.extend(parser.parse_line(line.as_bytes()));
    }
    events.extend(parser.finish());

    let has_tool = events.iter().any(|e| {
        matches!(
            e,
            AgentEvent::ToolCall {
                shape: ShapeType::Tool | ShapeType::File,
                ..
            } | AgentEvent::ToolResult { ok: Some(true), .. }
        )
    });
    assert!(
        has_tool,
        "expected real tool events from CodexParser; got {events:?}"
    );

    let harvest = store.harvest(
        &HarvestCtx {
            task_card_id,
            step_id,
            seed: seed_report,
        },
        &work,
    )?;
    assert!(
        harvest
            .outputs
            .iter()
            .any(|o| o.view.rel_path == "note.txt"
                && o.view.change_kind == SandboxChangeKind::Modified),
        "expected modified note.txt output; got {:?}",
        harvest
            .outputs
            .iter()
            .map(|o| (&o.view.rel_path, o.view.change_kind))
            .collect::<Vec<_>>()
    );
    assert!(
        harvest.diff.contains("m3-live-sandbox-ok"),
        "diff missing change: {}",
        harvest.diff
    );
    assert_eq!(fs::read_to_string(&project_note)?, "seed-line\n");
    assert_eq!(fs::read(&parent_canary)?, b"");
    Ok(())
}
