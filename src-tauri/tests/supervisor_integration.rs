#![cfg(feature = "mod-drivers")]
#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]
#![cfg(any(unix, windows))]

#[path = "../../tools/test_support/mod.rs"]
mod test_support;
use test_support::AssertValue as _;

use std::{
    env, fs,
    path::PathBuf,
    process::Command,
    sync::{Arc, Mutex, Weak},
    time::Duration,
};

#[cfg(windows)]
use arr_kernel_api::exec::ProcessLauncher;
use arr_kernel_api::exec::{resolve_verifier_program, which_program};
use arrangement_studio::{
    error::ErrorCode,
    ipc::dto::TranscriptStream,
    runner::{
        contract::{EnvPlan, ExitInfo},
        supervisor::{ProcessSupervisor, SpawnSpec, StdinInput, StdinPlan},
    },
};
use sha2::{Digest, Sha256};
use tokio::time::timeout;

fn executable_dir() -> tempfile::TempDir {
    // The supervisor pins each ancestor, so avoid /var aliases and Windows short names.
    tempfile::tempdir_in(dunce::canonicalize(env::temp_dir()).assert_value()).assert_value()
}

#[tokio::test]
async fn verifier_output_chunks_a_multi_megabyte_line_without_losing_bytes() {
    let cli = Fixture::new();
    let file = cli._dir.path().join("long-line.txt");
    let expected = vec![b'x'; 3 * 1024 * 1024 + 5];
    fs::write(&file, &expected).assert_value();
    let supervisor = ProcessSupervisor::new().assert_value();
    let mut spawn = cli.spec(&["--emit", file.to_str().assert_value()]);
    spawn.verify_direct = true;
    let mut child = supervisor.spawn(spawn).await.assert_value();
    let mut lines = child.lines().assert_value();
    let mut bytes = 0;
    let mut chunks = 0;
    while let Some(line) = timeout(Duration::from_secs(15), lines.recv())
        .await
        .assert_value()
    {
        let line = line.assert_value();
        assert_eq!(line.stream, TranscriptStream::Stdout);
        assert!(line.bytes.len() <= arr_kernel_api::exec::VERIFY_OUTPUT_CHUNK_BYTES);
        assert!(line.bytes.iter().all(|&byte| byte == b'x'));
        bytes += line.bytes.len();
        chunks += 1;
    }
    assert_eq!((bytes, chunks), (expected.len(), 49));
    assert_eq!(child.wait().await.assert_value().code, Some(0));
}

#[tokio::test]
async fn verifier_proxy_name_is_argv_zero_not_the_executable_path() {
    let cli = Fixture::new();
    let supervisor = ProcessSupervisor::new().assert_value();
    let mut spawn = cli.spec(&["--print-invocation"]);
    spawn.verify_direct = true;
    spawn.verifier_argv0 = Some("fixture-proxy".into());
    let mut child = supervisor.spawn(spawn).await.assert_value();
    let line = child
        .lines()
        .assert_value()
        .recv()
        .await
        .assert_value()
        .assert_value();
    assert_eq!(
        String::from_utf8(line.bytes).assert_value().trim_end(),
        "fixture-proxy"
    );
    assert_eq!(child.wait().await.assert_value().code, Some(0));
}

#[tokio::test]
async fn normal_cli_preserves_a_structured_record_larger_than_the_verifier_chunk() {
    let cli = Fixture::new();
    let file = cli._dir.path().join("agent-record.jsonl");
    let record = format!("{{\"result\":\"{}\"}}\n", "x".repeat(160 * 1024));
    fs::write(&file, &record).assert_value();
    let supervisor = ProcessSupervisor::new().assert_value();
    let mut child = supervisor
        .spawn(cli.spec(&["--emit", file.to_str().assert_value()]))
        .await
        .assert_value();
    let mut lines = child.lines().assert_value();
    let line = timeout(Duration::from_secs(15), lines.recv())
        .await
        .assert_value()
        .assert_value()
        .assert_value();
    assert_eq!(line.bytes, record.as_bytes());
    assert!(lines.recv().await.is_none());
    assert_eq!(child.wait().await.assert_value().code, Some(0));
}

#[cfg(windows)]
#[tokio::test]
async fn native_executable_in_windows_path_with_ampersand_launches_directly() {
    let cli = Fixture::new();
    let dir = cli._dir.path().join("Tools & Utilities");
    fs::create_dir(&dir).assert_value();
    let native = dir.join("fixture.exe");
    fs::copy(&cli.binary, &native).assert_value();
    let supervisor = ProcessSupervisor::new().assert_value();
    let resolved = which_program(&native).assert_value();
    assert_eq!(resolved.0, dunce::canonicalize(&native).assert_value());
    assert_eq!(resolved.1, arrangement_studio::ipc::dto::ProgramKind::Exe);
    assert_eq!(supervisor.resolve_program(&native).assert_value(), resolved);
    let mut child = supervisor
        .spawn(spec(native, &["--version"]))
        .await
        .assert_value();
    assert!(child.lines().assert_value().recv().await.is_some());
    assert_eq!(child.wait().await.assert_value().code, Some(0));
}

#[cfg(windows)]
#[tokio::test]
async fn unsafe_batch_paths_are_discoverable_but_cannot_launch() {
    use arrangement_studio::ipc::dto::ProgramKind;

    let dir = executable_dir();
    let supervisor = ProcessSupervisor::new().assert_value();
    for (extension, kind) in [("cmd", ProgramKind::Cmd), ("bat", ProgramKind::Bat)] {
        for name in ["R&D", "not(safe)!"] {
            let batch = dir.path().join(format!("{name}.{extension}"));
            fs::write(&batch, "@echo started>ran.txt\r\n").assert_value();
            assert_eq!(
                which_program(&batch).assert_value(),
                (dunce::canonicalize(&batch).assert_value(), kind)
            );
            let error = supervisor.resolve_program(&batch).err().assert_value();
            assert_eq!(error.code, ErrorCode::UnsafeArgument);
            let mut spawn = spec(batch, &[]);
            spawn.cwd = dir.path().to_owned();
            let error = supervisor.spawn(spawn).await.err().assert_value();
            assert_eq!(error.code, ErrorCode::UnsafeArgument);
            assert!(!dir.path().join("ran.txt").exists());
        }
    }
}

struct Fixture {
    _dir: tempfile::TempDir,
    binary: PathBuf,
}

impl Fixture {
    fn new() -> Arc<Self> {
        // Cargo does not expose CARGO_BIN_EXE for another workspace package.
        // Share one binary among concurrent tests; the last owner cleans it up.
        static FIXTURE: Mutex<Weak<Fixture>> = Mutex::new(Weak::new());
        let mut shared = FIXTURE.lock().assert_value();
        if let Some(fixture) = shared.upgrade() {
            return fixture;
        }
        let dir = executable_dir();
        let binary = dir
            .path()
            .join(format!("fake-cli{}", env::consts::EXE_SUFFIX));
        let source =
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tools/fake-cli/src/main.rs");
        let output = Command::new(env::var_os("RUSTC").unwrap_or_else(|| "rustc".into()))
            .args(["--edition=2021", "--crate-name", "fake_cli", "-o"])
            .arg(&binary)
            .arg(source)
            .output()
            .assert_value();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let fixture = Arc::new(Self { _dir: dir, binary });
        *shared = Arc::downgrade(&fixture);
        fixture
    }

    fn spec(&self, args: &[&str]) -> SpawnSpec {
        spec(self.binary.clone(), args)
    }
}

fn spec(program: PathBuf, args: &[&str]) -> SpawnSpec {
    let mut spawn = SpawnSpec::new(
        program,
        env::current_dir().assert_value(),
        EnvPlan {
            inherit: false,
            remove: vec![],
            set: Default::default(),
        },
    );
    spawn.args = args.iter().map(|arg| (*arg).into()).collect();
    spawn
}

#[tokio::test]
async fn verifier_program_resolution_is_root_relative_and_refuses_batch_lookup() {
    let cli = Fixture::new();
    let dir = executable_dir();
    let file = format!("card-tool{}", env::consts::EXE_SUFFIX);
    let path = dir.path().join(&file);
    fs::copy(&cli.binary, &path).assert_value();
    let supervisor = ProcessSupervisor::new().assert_value();
    let resolved =
        resolve_verifier_program(&supervisor, &[format!("./{file}")], dir.path()).assert_value();
    assert_eq!(resolved.path, dunce::canonicalize(path).assert_value());
    assert!(resolved.argv0.is_none());
    let mut spawn = spec(resolved.path, &["--version"]);
    spawn.verify_direct = true;
    let mut child = supervisor.spawn(spawn).await.assert_value();
    assert!(child.lines().assert_value().recv().await.is_some());
    assert_eq!(child.wait().await.assert_value().code, Some(0));
    assert!(resolve_verifier_program(&supervisor, &["./../card-tool".into()], dir.path()).is_err());
    assert!(resolve_verifier_program(&supervisor, &["sub/card-tool".into()], dir.path()).is_err());
    #[cfg(windows)]
    {
        fs::write(dir.path().join("batch-tool.cmd"), "@echo off\r\n").assert_value();
        assert!(
            resolve_verifier_program(&supervisor, &["./batch-tool".into()], dir.path()).is_err()
        );
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&cli.binary, dir.path().join("linked-tool")).assert_value();
        assert!(
            resolve_verifier_program(&supervisor, &["./linked-tool".into()], dir.path()).is_err()
        );
        std::os::unix::fs::symlink("/bin/sh", dir.path().join("linked-shell")).assert_value();
        assert!(
            resolve_verifier_program(&supervisor, &["./linked-shell".into()], dir.path()).is_err()
        );
    }
}

#[tokio::test]
async fn invalid_program_is_not_resolved_from_the_child_checkout() {
    let fixture = Fixture::new();
    let checkout = fixture.binary.parent().assert_value();
    let relative = PathBuf::from(".").join(fixture.binary.file_name().assert_value());
    let missing = checkout.join("missing-executable");
    let supervisor = ProcessSupervisor::new().assert_value();
    for program in [relative, missing] {
        assert!(which_program(&program).is_none());
        let mut request = spec(program, &[]);
        request.cwd = checkout.into();
        let error = supervisor.spawn(request).await.err().assert_value();
        assert_eq!(error.code, ErrorCode::ExecutableNotFound);
    }
}

#[tokio::test]
async fn stdin_eof_bytes_file_and_empty() {
    let fixture = Fixture::new();
    let input: Vec<u8> = (0..128 * 1024).map(|index| index as u8).collect();
    let file = tempfile::NamedTempFile::new().assert_value();
    fs::write(file.path(), &input).assert_value();
    let supervisor = ProcessSupervisor::new().assert_value();
    for (plan, expected) in [
        (
            StdinPlan::WriteAndClose(StdinInput::Bytes(input.clone())),
            input.as_slice(),
        ),
        (
            StdinPlan::WriteAndClose(StdinInput::File(file.path().into())),
            input.as_slice(),
        ),
        (StdinPlan::CloseImmediately, &[]),
    ] {
        let mut spec = fixture.spec(&["--read-stdin-until-eof"]);
        spec.stdin = plan;
        let mut child = supervisor.spawn(spec).await.assert_value();
        let mut lines = child.lines().assert_value();
        let (exit, line) = timeout(Duration::from_secs(1), async {
            (
                child.wait().await.assert_value(),
                lines.recv().await.assert_value().assert_value(),
            )
        })
        .await
        .assert_value();
        assert_eq!(exit, ExitInfo { code: Some(0) });
        assert_eq!(line.stream, TranscriptStream::Stdout);
        let result: serde_json::Value = serde_json::from_slice(&line.bytes).assert_value();
        assert_eq!(result["bytes"], expected.len());
        assert_eq!(result["sha256"], hex::encode(Sha256::digest(expected)));
        assert!(lines.recv().await.is_none());
    }
}

#[tokio::test]
async fn early_exit_does_not_fail_stdin_delivery() {
    let fixture = Fixture::new();
    let mut spec = fixture.spec(&["--exit-code", "42"]);
    spec.stdin = StdinPlan::WriteAndClose(StdinInput::Bytes(vec![0; 128 * 1024]));
    let mut child = ProcessSupervisor::new()
        .assert_value()
        .spawn(spec)
        .await
        .assert_value();
    assert_eq!(
        timeout(Duration::from_secs(1), child.wait())
            .await
            .assert_value()
            .assert_value()
            .code,
        Some(42)
    );
}

#[tokio::test]
async fn backpressure_preserves_all_bytes_and_streams() {
    let cli = Fixture::new();
    let file = tempfile::NamedTempFile::new().assert_value();
    let mut fixture = b"{\"n\":1}\r\n".repeat(4096);
    fixture.extend_from_slice(b"{\"last\":true}");
    fs::write(file.path(), &fixture).assert_value();
    let mut child = ProcessSupervisor::new()
        .assert_value()
        .spawn(cli.spec(&[
            "--emit",
            file.path().to_str().assert_value(),
            "--stderr-bytes",
            "ff000d0afefe",
        ]))
        .await
        .assert_value();
    let mut lines = child.lines().assert_value();
    assert_eq!(lines.max_capacity(), 1024);
    timeout(Duration::from_secs(10), async {
        while lines.capacity() != 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        while let Some(line) = lines.recv().await {
            let line = line.assert_value();
            match line.stream {
                TranscriptStream::Stdout => stdout.extend(line.bytes),
                TranscriptStream::Stderr => stderr.extend(line.bytes),
                _ => panic!("unexpected stream"),
            }
        }
        assert_eq!(stdout, fixture);
        assert_eq!(stderr, b"\xff\x00\r\n\xfe\xfe");
        assert_eq!(child.wait().await.assert_value().code, Some(0));
    })
    .await
    .assert_value();
}

#[tokio::test]
async fn idle_timeout_is_independent_of_total_timeout() {
    let cli = Fixture::new();
    let mut spec = cli.spec(&["--sleep", "10"]);
    spec.idle_timeout = Some(Duration::from_millis(150));
    let mut child = ProcessSupervisor::new()
        .assert_value()
        .spawn(spec)
        .await
        .assert_value();
    let err = timeout(Duration::from_secs(2), child.wait())
        .await
        .assert_value()
        .err()
        .assert_value();
    assert_eq!(err.code, ErrorCode::ProcessTimeout);
    assert!(err.message.contains("idle"));
}

#[tokio::test]
async fn l6_rejects_a_canonical_match() {
    let cli = Fixture::new();
    let mut spec = cli.spec(&[]);
    spec.deny_programs = vec![spec
        .program
        .parent()
        .assert_value()
        .join(".")
        .join(spec.program.file_name().assert_value())];
    let err = ProcessSupervisor::new()
        .assert_value()
        .spawn(spec)
        .await
        .err()
        .assert_value();
    assert_eq!(err.code, ErrorCode::ExecutionModeForbidden);
    assert_eq!(
        serde_json::to_value(err).assert_value()["code"],
        "EXECUTION_MODE_FORBIDDEN"
    );
}

#[cfg(windows)]
mod windows {
    use super::*;
    use arrangement_studio::runner::contract::ProgramKind;
    use std::ffi::OsStr;
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
    use tokio::time::{sleep, Instant};
    use uuid::Uuid;

    const CRASH_MARKER: &str = "ARR_BE04_CRASH_MARKER";
    const CRASH_FIXTURE: &str = "ARR_BE04_CRASH_FIXTURE";
    const STARTUP_WAIT: Duration = Duration::from_secs(15);
    const TREE_WAIT: Duration = Duration::from_secs(2);

    #[tokio::test]
    async fn cancel_kills_tree() {
        let cli = Fixture::new();
        let iterations = env::var("ARR_BE04_ZOMBIE_ITERATIONS")
            .map(|n| n.parse::<u32>().assert_value())
            .unwrap_or(20);
        assert!(iterations > 0);
        let supervisor = ProcessSupervisor::new().assert_value();
        let mut system = System::new();
        for _ in 0..iterations {
            let marker = marker();
            let mut child = supervisor
                .spawn(tree_spec(cli.binary.clone(), &marker))
                .await
                .assert_value();
            wait_until(
                |pids| is_three_level_tree(pids, child.pid()),
                &mut system,
                &marker,
                STARTUP_WAIT,
            )
            .await;
            timeout(TREE_WAIT, child.kill_tree())
                .await
                .assert_value()
                .assert_value();
            assert_no_processes(&mut system, &marker).await;
        }
    }

    #[tokio::test]
    async fn parent_crash_kills_descendants() {
        let cli = Fixture::new();
        let marker = marker();
        let mut parent = tokio::process::Command::new(env::current_exe().assert_value())
            .args(["--exact", "windows::crash_host", "--ignored", "--nocapture"])
            .env(CRASH_MARKER, &marker)
            .env(CRASH_FIXTURE, &cli.binary)
            .kill_on_drop(true)
            .spawn()
            .assert_value();
        let mut system = System::new();
        wait_until(
            |pids| {
                pids.iter()
                    .any(|(pid, ppid)| ppid.is_some() && is_three_level_tree(pids, pid.as_u32()))
            },
            &mut system,
            &marker,
            STARTUP_WAIT,
        )
        .await;
        parent.start_kill().assert_value();
        let started = Instant::now();
        assert_no_processes(&mut system, &marker).await;
        assert!(started.elapsed() <= TREE_WAIT);
        assert!(!parent.wait().await.assert_value().success());
    }

    #[tokio::test]
    #[ignore = "auxiliary process; started by parent_crash_kills_descendants"]
    async fn crash_host() {
        let Ok(marker) = env::var(CRASH_MARKER) else {
            return;
        };
        let binary = PathBuf::from(env::var_os(CRASH_FIXTURE).assert_value());
        let _child = ProcessSupervisor::new()
            .assert_value()
            .spawn(tree_spec(binary, &marker))
            .await
            .assert_value();
        std::future::pending::<()>().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn total_timeout_kills_tree() {
        let cli = Fixture::new();
        let marker = marker();
        let mut spec = cli.spec(&[
            "--spawn-children",
            "1",
            "--marker",
            &marker,
            "--sleep",
            "10",
        ]);
        spec.timeout = Duration::from_secs(1);
        let mut child = ProcessSupervisor::new()
            .assert_value()
            .spawn(spec)
            .await
            .assert_value();
        let err = timeout(TREE_WAIT, child.wait())
            .await
            .assert_value()
            .err()
            .assert_value();
        assert_eq!(err.code, ErrorCode::ProcessTimeout);
        assert!(err.message.contains("total"));
        assert_no_processes(&mut System::new(), &marker).await;
    }

    #[tokio::test]
    async fn cmd_and_bat_resolution_and_argument_guard() {
        let cli = Fixture::new();
        let dir = executable_dir();
        let supervisor = ProcessSupervisor::new().assert_value();
        for (extension, kind) in [("CMD", ProgramKind::Cmd), ("BAT", ProgramKind::Bat)] {
            let stem = dir.path().join("fake launcher");
            let script = stem.with_extension(extension);
            fs::write(&script, b"@echo off\r\necho %~1\r\n").assert_value();
            let (resolved, resolved_kind) = which_program(&stem).assert_value();
            assert_eq!(resolved, dunce::canonicalize(&script).assert_value());
            assert_eq!(resolved_kind, kind);
            for meta in ['%', '^', '&', '|', '<', '>', '"', '!', '\r', '\n'] {
                let mut spawn = spec(script.clone(), &[]);
                spawn.args = vec![format!("bad{meta}arg").into()];
                assert_eq!(
                    supervisor.spawn(spawn).await.err().assert_value().code,
                    ErrorCode::UnsafeArgument
                );
            }
            let spawn = spec(stem.clone(), &["legitimate"]);
            let mut child = supervisor.spawn(spawn).await.assert_value();
            let line = child
                .lines()
                .assert_value()
                .recv()
                .await
                .assert_value()
                .assert_value();
            assert_eq!(line.bytes, b"legitimate\r\n");
            assert_eq!(child.wait().await.assert_value().code, Some(0));
            fs::remove_file(stem.with_extension(extension)).assert_value();
        }
        assert_eq!(
            which_program(&cli.binary).assert_value().1,
            ProgramKind::Exe
        );
    }

    #[tokio::test]
    async fn env_is_cleared_or_inherited_then_removed_then_set() {
        assert!(env::var_os("USERPROFILE").is_some());
        let dir = executable_dir();
        let program = dir.path().join("env-probe.cmd");
        fs::write(
            &program,
            b"@echo off\r\nif defined USERPROFILE (echo PROFILE-present) else (echo PROFILE-absent)\r\nif \"%ARR_BE04_TEST_KEY%\"==\"replacement\" echo REPLACEMENT-present\r\n",
        )
        .assert_value();
        let supervisor = ProcessSupervisor::new().assert_value();
        for (inherit, remove, expected) in [
            (true, "USER*", "PROFILE-present\r\n"),
            (true, "USERPROFILE", "PROFILE-absent\r\n"),
            (false, "USER*", "PROFILE-absent\r\n"),
        ] {
            let mut spawn = spec(program.clone(), &[]);
            spawn.env.inherit = inherit;
            spawn.env.remove = vec!["ARR_BE04_TEST_KEY".into(), remove.into()];
            spawn
                .env
                .set
                .insert("ARR_BE04_TEST_KEY".into(), "replacement".into());
            let mut child = supervisor.spawn(spawn).await.assert_value();
            let mut lines = child.lines().assert_value();
            let profile = lines.recv().await.assert_value().assert_value();
            assert_eq!(profile.bytes, expected.as_bytes());
            assert_eq!(
                lines.recv().await.assert_value().assert_value().bytes,
                b"REPLACEMENT-present\r\n"
            );
            assert_eq!(child.wait().await.assert_value().code, Some(0));
        }
    }

    fn marker() -> String {
        format!("arr-be04-{}", Uuid::now_v7())
    }

    fn tree_spec(binary: PathBuf, marker: &str) -> SpawnSpec {
        spec(
            binary,
            &["--spawn-children", "1", "--marker", marker, "--sleep", "30"],
        )
    }

    type TreeSnapshot = Vec<(Pid, Option<Pid>)>;

    fn marked_processes(system: &mut System, marker: &str) -> TreeSnapshot {
        system.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing(),
        );
        let candidates: Vec<_> = system
            .processes()
            .iter()
            .filter_map(|(&pid, process)| {
                process
                    .name()
                    .eq_ignore_ascii_case("fake-cli.exe")
                    .then_some(pid)
            })
            .collect();
        if candidates.is_empty() {
            return Vec::new();
        }
        system.refresh_processes_specifics(
            ProcessesToUpdate::Some(&candidates),
            true,
            ProcessRefreshKind::nothing().with_cmd(UpdateKind::OnlyIfNotSet),
        );
        candidates
            .into_iter()
            .filter_map(|pid| {
                let process = system.process(pid)?;
                process
                    .cmd()
                    .windows(2)
                    .any(|pair| pair[0] == "--marker" && pair[1] == OsStr::new(marker))
                    .then_some((pid, process.parent()))
            })
            .collect()
    }

    fn is_three_level_tree(processes: &TreeSnapshot, root: u32) -> bool {
        let mut pid = Pid::from_u32(root);
        if processes.len() != 4 || !processes.iter().any(|(p, _)| *p == pid) {
            return false;
        }
        for _ in 0..3 {
            let Some((child, _)) = processes.iter().find(|(_, parent)| *parent == Some(pid)) else {
                return false;
            };
            pid = *child;
        }
        true
    }

    async fn assert_no_processes(system: &mut System, marker: &str) {
        wait_until(Vec::is_empty, system, marker, TREE_WAIT).await;
    }

    async fn wait_until(
        matches: impl Fn(&TreeSnapshot) -> bool,
        system: &mut System,
        marker: &str,
        limit: Duration,
    ) {
        let deadline = Instant::now() + limit;
        loop {
            let processes = marked_processes(system, marker);
            if matches(&processes) {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "{marker}: {} marked processes: {processes:?}",
                processes.len()
            );
            sleep(Duration::from_millis(15)).await;
        }
    }
}
