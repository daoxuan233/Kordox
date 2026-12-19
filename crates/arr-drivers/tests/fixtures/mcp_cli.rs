use arr_drivers::runner::{contract::ProgramKind, supervisor::ProcessSupervisor};
use arr_kernel_api::{exec::*, AppError};
use serde_json::{json, Value};
use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Arc,
};

pub struct Cli(pub &'static str);

pub fn services(mode: &'static str) -> ExecServices {
    ExecServices::new(Arc::new(Cli(mode)), Arc::new(arr_drivers::DriversModule))
}

#[async_trait::async_trait]
impl ProcessLauncher for Cli {
    fn resolve_program(&self, program: &Path) -> Result<(PathBuf, ProgramKind), AppError> {
        Ok((program.into(), program_kind(program)))
    }

    fn open_pipes(&self, _: PipeSpec) -> Result<ProcessPipes, AppError> {
        unreachable!()
    }

    async fn spawn(&self, mut spec: SpawnSpec) -> Result<Box<dyn ProcessHandle>, AppError> {
        assert_eq!(spec.args[0], "--mcp-config");
        let config = Path::new(&spec.args[1]);
        assert!(config.is_absolute() && !config.starts_with(&spec.cwd));
        spec.env.set.insert(
            "FIXTURE_MCP_FILE".into(),
            config.to_string_lossy().into_owned(),
        );
        spec.env
            .set
            .insert("FIXTURE_MCP_CASE".into(), self.0.into());
        // Only translate the test harness arguments. Still go through the real
        // supervisor, cwd, stdin, stdout, timeout and process cleanup.
        spec.args = ["--exact", "mcp_cli::reply", "--nocapture"]
            .map(Into::into)
            .into();
        ProcessLauncher::spawn(&ProcessSupervisor::new()?, spec).await
    }
}

/// Workspace tests exercise the real server. A package-only test can use the
/// deterministic audit double without building a forbidden L3 -> L4 dependency.
pub fn binary() -> std::io::Result<PathBuf> {
    let this = env::current_exe()?;
    let candidate = this
        .parent()
        .and_then(Path::parent)
        .map(|p| p.join(format!("kordox-ctx-mcp{}", env::consts::EXE_SUFFIX)));
    Ok(candidate.filter(|p| p.is_file()).unwrap_or(this))
}

#[test]
fn reply() -> Result<(), Box<dyn std::error::Error>> {
    let Ok(mode) = env::var("FIXTURE_MCP_CASE") else {
        return Ok(());
    };
    let config: Value = serde_json::from_slice(&fs::read(env::var("FIXTURE_MCP_FILE")?)?)?;
    let server = &config["mcpServers"]["kordox"];
    let command = PathBuf::from(server["command"].as_str().ok_or("command")?);
    let args: Vec<String> = serde_json::from_value(server["args"].clone())?;
    assert_eq!(args[0], "--worktree");
    assert_eq!(
        dunce::canonicalize(&args[1])?,
        dunce::canonicalize(env::current_dir()?)?
    );
    assert_eq!(args[2], "--audit");
    assert_eq!(args[4], "--max-response-bytes");
    assert_eq!(args[5], "4096");
    assert_eq!(args.len(), 6);
    let token = fs::read_to_string("probe-fixture.txt")?;
    let prompt = std::io::read_to_string(std::io::stdin())?;
    assert!(prompt.contains("read_range") && prompt.contains("probe-fixture.txt"));
    assert!(!prompt.contains(&token));
    let read = matches!(mode.as_str(), "both" | "audit-only");
    let mut answer = String::new();
    if command != env::current_exe()? {
        let mut child = Command::new(command)
            .args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let mut input = child.stdin.take().ok_or("stdin")?;
        for method in ["initialize", "ping", "tools/list"] {
            writeln!(input, "{}", json!({"jsonrpc":"2.0","id":1,"method":method}))?;
        }
        if read {
            writeln!(
                input,
                "{}",
                json!({"jsonrpc":"2.0","id":2,"method":"tools/call",
                "params":{"name":"read_range","arguments":{"path":"probe-fixture.txt","start":0}}})
            )?;
        }
        drop(input);
        let output = child.wait_with_output()?;
        assert!(output.status.success());
        for line in std::str::from_utf8(&output.stdout)?.lines() {
            let response: Value = serde_json::from_str(line)?;
            assert!(response["error"].is_null());
            if response["id"] == 2 {
                answer = response["result"]["structuredContent"]["content"]
                    .as_str()
                    .ok_or("content")?
                    .into();
            }
        }
    } else if read {
        fs::write(
            &args[3],
            format!(
                "{}\n",
                json!({"tool":"read_range","rel_path":"probe-fixture.txt","status":"ok","status_code":0})
            ),
        )?;
        answer.clone_from(&token);
    }
    match mode.as_str() {
        "both" => println!("{answer}"),
        "token-only" => println!("{token}"),
        "audit-only" | "discovery" => println!("OK"),
        _ => return Err("unknown case".into()),
    }
    Ok(())
}
