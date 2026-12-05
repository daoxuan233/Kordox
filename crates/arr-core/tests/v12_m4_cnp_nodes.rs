#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

use std::{
    io,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use arr_cnp::{
    error::ErrorCode,
    execution::{AbortReason, AgentEvent, EnvPlan, ProgramKind, PromptDelivery},
    types::{
        Effort, RemoteReviewDecision, RemoteTaskCancelReq, RemoteTaskMergeReq, RemoteTaskReq,
        RemoteTaskReviewReq, Role,
    },
};
use arr_core::{
    devices::{DeviceAddSshReq, DevicePairLanReq, SshMode},
    paths::AppPaths,
    runner::contract::{
        AgentEventStream, AgentInvokeRequest, ParserId, ResolvedInvocation, RunProfile, RunnerEvent,
    },
    storage::Storage,
    transport::{LanNodeTransport, SshTransport, Transport},
};
use serde_json::json;
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command},
};

type TestResult = Result<(), Box<dyn std::error::Error>>;

struct Fixture {
    _dir: tempfile::TempDir,
    paths: AppPaths,
    storage: Storage,
    node: PathBuf,
    fake: PathBuf,
    work: PathBuf,
    repo: PathBuf,
    prompt: PathBuf,
}

impl Fixture {
    async fn new() -> Result<Self, Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let root = dunce::canonicalize(dir.path())?;
        let paths = AppPaths {
            data_dir: root.join("data"),
            db_path: root.join("data/studio.db"),
            log_dir: root.join("logs"),
            config_dir: root.join("config"),
            aliases_path: root.join("aliases.json"),
            temp_dir: root.join("temp"),
            sandbox_work_dir: root.join("sandbox-work"),
        };
        let storage = Storage::init(&paths)?;
        let node = std::env::current_exe()?
            .parent()
            .and_then(Path::parent)
            .ok_or_else(|| io::Error::other("No target directory"))?
            .join(format!("asnode{}", std::env::consts::EXE_SUFFIX));
        if !node.is_file() {
            let status = Command::new("cargo")
                .args(["build", "--locked", "--offline", "-p", "asnode"])
                .current_dir(env!("CARGO_MANIFEST_DIR"))
                .status()
                .await?;
            assert!(status.success(), "Build the real asnode executable");
        }
        let fake = root.join(format!("fake-cli{}", std::env::consts::EXE_SUFFIX));
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tools/fake-cli/src/main.rs");
        let result = Command::new("rustc")
            .args(["--edition=2021", "--crate-name", "fake_cli"])
            .arg(source)
            .arg("-o")
            .arg(&fake)
            .status()
            .await?;
        assert!(result.success());
        let work = root.join("node");
        tokio::fs::create_dir(&work).await?;
        tokio::fs::write(
            work.join("drivers.json"),
            serde_json::to_vec(&json!({
                "codex": { "command": fake, "listModelsArgs": ["--list-models"] },
                "claude": { "command": fake }
            }))?,
        )
        .await?;
        let repo = root.join("repo");
        tokio::fs::create_dir(&repo).await?;
        git(&repo, &["init"]).await?;
        tokio::fs::write(repo.join("seed.txt"), b"committed baseline\n").await?;
        git(&repo, &["add", "seed.txt"]).await?;
        git(
            &repo,
            &[
                "-c",
                "user.email=m4@example.invalid",
                "-c",
                "user.name=M4 test",
                "-c",
                "commit.gpgSign=false",
                "commit",
                "-m",
                "seed",
            ],
        )
        .await?;
        let prompt = root.join("prompt.txt");
        tokio::fs::write(&prompt, b"Reply with exactly: OK").await?;
        Ok(Self {
            _dir: dir,
            paths,
            storage,
            node,
            fake,
            work,
            repo,
            prompt,
        })
    }

    async fn listen(
        &self,
        scenario: &Path,
    ) -> Result<(Child, String, String), Box<dyn std::error::Error>> {
        let mut child = Command::new(&self.node)
            .args([
                "--listen",
                "127.0.0.1:0",
                "--pair-code",
                "654321",
                "--work-root",
            ])
            .arg(&self.work)
            .env("ARR_FAKE_SCENARIO", scenario)
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()?;
        let pipe = child
            .stdout
            .take()
            .ok_or_else(|| io::Error::other("No readiness pipe"))?;
        let mut line = String::new();
        tokio::time::timeout(
            Duration::from_secs(45),
            BufReader::new(pipe).read_line(&mut line),
        )
        .await??;
        let fields: Vec<_> = line.split_whitespace().collect();
        let ["CNP_LISTEN", addr, fingerprint] = fields.as_slice() else {
            return Err(io::Error::other("Node failed to listen").into());
        };
        Ok((child, (*addr).into(), (*fingerprint).into()))
    }

    fn request(
        &self,
        id: &str,
        key: String,
        runner: &str,
        driver: &str,
        profile: RunProfile,
    ) -> AgentInvokeRequest {
        AgentInvokeRequest {
            span_id: id.into(),
            cwd: self.repo.clone(),
            prompt_file: self.prompt.clone(),
            runtime: Default::default(),
            profile,
            resolved: ResolvedInvocation {
                role: Role::Codex,
                provider: "openai".into(),
                alias: "fixture".into(),
                effort: Effort::Medium,
                executable: driver.into(),
                cli_model: "fixture/primary".into(),
                runner: runner.into(),
                node: key,
                program: PathBuf::new(),
                program_kind: ProgramKind::Other,
                args: Vec::new(),
                prompt_delivery: PromptDelivery::FileRef,
                prompt_suffix: None,
                env: EnvPlan {
                    inherit: false,
                    remove: Vec::new(),
                    set: Default::default(),
                },
                timeout: Duration::from_secs(30),
                parser: ParserId::TransportEvents,
                aliases_revision: "m4".into(),
            },
        }
    }
}

async fn git(root: &Path, args: &[&str]) -> Result<String, Box<dyn std::error::Error>> {
    let output = Command::new("git")
        .current_dir(root)
        .args(args)
        .output()
        .await?;
    if !output.status.success() {
        return Err(io::Error::other(String::from_utf8_lossy(&output.stderr)).into());
    }
    Ok(String::from_utf8(output.stdout)?)
}

const REPLY: &str = concat!(
    "{\"type\":\"item.completed\",\"item\":{\"type\":\"agent_message\",\"text\":\"OK\"}}\n",
    "{\"type\":\"turn.completed\",\"usage\":{\"input_tokens\":1,\"output_tokens\":1}}\n"
);

async fn assert_success(mut stream: AgentEventStream) -> TestResult {
    let mut text = false;
    let mut exit = None;
    while let Some(item) =
        tokio::time::timeout(Duration::from_secs(90), stream.events.recv()).await?
    {
        match item? {
            RunnerEvent::Parsed { events, .. } => text |= events.iter().any(|event| matches!(event,
                AgentEvent::Message { text } | AgentEvent::TextDelta { text } if text.contains("OK"))
                || matches!(event, AgentEvent::Result { final_text: Some(text), .. } if text.contains("OK"))),
            RunnerEvent::Exited(status) => exit = status.code,
            _ => (),
        }
    }
    assert_eq!(exit, Some(0));
    assert!(text, "expected streamed agent output");
    Ok(())
}

#[tokio::test]
async fn real_lan_node_pairs_probes_reviews_and_merges_without_touching_index() -> TestResult {
    let setup = Fixture::new().await?;
    let scenario = tempfile::tempdir()?;
    tokio::fs::write(scenario.path().join("payload.txt"), b"node result\n").await?;
    tokio::fs::write(
        scenario.path().join("codex.1.ops"),
        b"write\tresult.txt\tpayload.txt\n",
    )
    .await?;
    tokio::fs::write(scenario.path().join("codex.1.jsonl"), REPLY).await?;
    let (_child, address, fingerprint) = setup.listen(scenario.path()).await?;
    let (registry, _, lan) = arr_core::runner::local_only()
        .with_devices(setup.storage.clone(), &setup.paths.data_dir)?;
    assert!(registry.contains("lan") && registry.contains("ssh"));
    let pair = |code: &str, pin: String| DevicePairLanReq {
        address: address.clone(),
        pair_code: code.into(),
        fingerprint: Some(pin),
    };
    assert_eq!(
        lan.pair_device(pair("654321", "0".repeat(64)))
            .await
            .err()
            .ok_or_else(|| io::Error::other("unexpected key accepted"))?
            .code,
        ErrorCode::BridgeAuthFailed
    );
    assert!(lan
        .pair_device(pair("123456", fingerprint.clone()))
        .await
        .is_err());
    let device = lan.pair_device(pair("654321", fingerprint.clone())).await?;
    assert_eq!(device.id, fingerprint);
    let rows = setup.storage.list_device_executors(&device.id).await?;
    assert!(rows
        .iter()
        .any(|row| row.probe.version.as_deref() == Some("1.2.3")
            && row.probe.models.contains(&"fixture/primary".into())));
    assert_eq!(lan.health_check().await?[0].online, Some(true));
    let config = serde_json::from_str(include_str!("../../../config/model-aliases.json"))?;
    let config = arr_core::policy::PolicyEngine::runtime_config(&setup.storage, &config).await?;
    let routed = config.resolve(
        Role::Codex,
        Some("remote/codex/fixture/primary"),
        Some(Effort::High),
        Some(&device.id),
    )?;
    assert_eq!(routed.runner.as_str(), "lan");
    assert_eq!(routed.cli_model, "fixture/primary");

    tokio::fs::write(setup.repo.join("seed.txt"), b"staged local content\n").await?;
    git(&setup.repo, &["add", "seed.txt"]).await?;
    tokio::fs::write(setup.repo.join("seed.txt"), b"unstaged local content\n").await?;
    let index = tokio::fs::read(setup.repo.join(".git/index")).await?;
    let original = git(&setup.repo, &["rev-parse", "HEAD"]).await?;
    let id = "m4-lan-write";
    assert_success(
        lan.invoke(setup.request(id, device.id, "lan", "codex", RunProfile::SandboxWrite))
            .await?,
    )
    .await?;
    let ext = lan
        .remote_ext()
        .ok_or_else(|| io::Error::other("Remote tasks unavailable"))?;
    let req = || RemoteTaskReq { task_id: id.into() };
    let merge = |confirmed| RemoteTaskMergeReq {
        task_id: id.into(),
        confirmed,
    };
    assert!(ext.merge(merge(true)).await.is_err());
    assert!(ext
        .diff(req())
        .await?
        .patch
        .is_some_and(|patch| patch.contains("+node result")));
    assert_eq!(ext.inspect(req()).await?.task.state, "reviewable");
    ext.review(RemoteTaskReviewReq {
        task_id: id.into(),
        decision: RemoteReviewDecision::Approve,
        reason: None,
        confirmed: true,
    })
    .await?;
    assert!(ext.merge(merge(false)).await.is_err());
    let reference = "refs/heads/arrangement/remote/m4-lan-write";
    git(&setup.repo, &["update-ref", reference, original.trim()]).await?;
    assert!(ext.merge(merge(true)).await.is_err());
    assert_eq!(git(&setup.repo, &["rev-parse", reference]).await?, original);
    git(
        &setup.repo,
        &["update-ref", "-d", reference, original.trim()],
    )
    .await?;
    assert_eq!(ext.merge(merge(true)).await?.state, "merged");
    assert_eq!(
        git(
            &setup.repo,
            &[
                "show",
                "refs/heads/arrangement/remote/m4-lan-write:result.txt"
            ]
        )
        .await?,
        "node result\n"
    );
    assert_eq!(git(&setup.repo, &["rev-parse", "HEAD"]).await?, original);
    assert_eq!(tokio::fs::read(setup.repo.join(".git/index")).await?, index);
    assert_eq!(
        tokio::fs::read(setup.repo.join("seed.txt")).await?,
        b"unstaged local content\n"
    );
    assert!(!setup.repo.join("result.txt").exists());
    Ok(())
}

#[tokio::test]
async fn ssh_proxy_runs_stdio_node_and_direct_cli_and_rejects_secret_endpoints() -> TestResult {
    let setup = Fixture::new().await?;
    let proxy = setup
        .work
        .join(format!("ssh-proxy{}", std::env::consts::EXE_SUFFIX));
    let status = Command::new("rustc")
        .args(["--edition=2021", "--crate-name", "ssh_proxy"])
        .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/support/m4_ssh_proxy.rs"))
        .args(["-o"])
        .arg(&proxy)
        .env("M4_ASNODE", &setup.node)
        .env("M4_WORK_ROOT", &setup.work)
        .env("M4_FAKE", &setup.fake)
        .status()
        .await?;
    assert!(status.success());
    let ssh =
        SshTransport::new(setup.storage.clone(), &setup.paths.data_dir).with_ssh_program(proxy);
    let request = |mode, target: &str, skip_probe| DeviceAddSshReq {
        mode: Some(mode),
        target: target.into(),
        skip_probe: Some(skip_probe),
        display_name: None,
        port: None,
        os: None,
        arch: None,
    };
    let full = ssh
        .add_device(request(SshMode::Asnode, "user@fixture", false))
        .await?;
    assert!(full.pubkey.is_some());
    assert_success(
        ssh.invoke(setup.request(
            "m4-ssh-full",
            full.id,
            "ssh",
            "claude",
            RunProfile::ReadOnlyChat,
        ))
        .await?,
    )
    .await?;
    let direct = ssh
        .add_device(request(SshMode::Direct, "direct", false))
        .await?;
    assert_success(
        ssh.invoke(setup.request(
            "m4-ssh-direct",
            direct.id,
            "ssh",
            "claude",
            RunProfile::ReadOnlyChat,
        ))
        .await?,
    )
    .await?;
    assert!(ssh
        .add_device(request(
            SshMode::Direct,
            "user:plaintext-password@fixture",
            true
        ))
        .await
        .is_err());
    let conn = rusqlite::Connection::open(&setup.paths.db_path)?;
    let version: u32 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
    assert_eq!(version, 6);
    let mut stmt = conn.prepare("SELECT endpoint_json FROM devices")?;
    let endpoints: Vec<String> = stmt
        .query_map([], |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    assert_eq!(endpoints.len(), 2);
    for ep in endpoints {
        let json: serde_json::Value = serde_json::from_str(&ep)?;
        assert_eq!(json.as_object().map(|obj| obj.len()), Some(4));
        for term in ["password", "token", "private", "654321"] {
            assert!(!ep.contains(term));
        }
    }
    Ok(())
}

#[tokio::test]
async fn lan_cancel_and_guard_reap_the_driver_and_its_descendants() -> TestResult {
    let setup = Fixture::new().await?;
    let scenario = tempfile::tempdir()?;
    for attempt in 1..=3 {
        tokio::fs::write(
            scenario.path().join(format!("codex.{attempt}.ops")),
            b"children\nwait\trelease\n",
        )
        .await?;
        let fixture = if attempt == 3 {
            concat!(
                r#"{"type":"item.started","item":{"id":"d16","type":"command_execution","command":"rm -rf fixture","status":"in_progress"}}"#,
                "\n"
            )
        } else {
            REPLY
        };
        tokio::fs::write(
            scenario.path().join(format!("codex.{attempt}.jsonl")),
            fixture,
        )
        .await?;
    }
    let (_child, address, fingerprint) = setup.listen(scenario.path()).await?;
    let lan = LanNodeTransport::new(setup.storage.clone(), &setup.paths.data_dir);
    let device = lan
        .pair_device(DevicePairLanReq {
            address,
            pair_code: "654321".into(),
            fingerprint: Some(fingerprint),
        })
        .await?;
    for (attempt, reason, code) in [
        (1, AbortReason::UserCancel, ErrorCode::CancelledByUser),
        (
            2,
            AbortReason::InterruptGuard,
            ErrorCode::InterruptGuardTriggered,
        ),
        (
            3,
            AbortReason::InterruptGuard,
            ErrorCode::InterruptGuardTriggered,
        ),
    ] {
        let id = format!("m4-cancel-{attempt}");
        let mut stream = lan
            .invoke(setup.request(
                &id,
                device.id.clone(),
                "lan",
                "codex",
                RunProfile::SandboxWrite,
            ))
            .await?;
        let pids = tokio::time::timeout(Duration::from_secs(12), async {
            loop {
                let marker = descendants(scenario.path(), attempt);
                if marker.len() >= 4 {
                    break marker;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await?;
        if attempt == 1 {
            lan.remote_ext()
                .ok_or_else(|| io::Error::other("No remote tasks"))?
                .cancel(RemoteTaskCancelReq { span_id: id })
                .await?;
        } else if attempt == 2 {
            lan.abort(&stream.handle, reason).await?;
        } else {
            tokio::fs::write(scenario.path().join("release"), b"go").await?;
        }
        let actual = tokio::time::timeout(Duration::from_secs(8), async {
            while let Some(result) = stream.events.recv().await {
                if let Err(error) = result {
                    return Some(error.code);
                }
            }
            None
        })
        .await?;
        assert_eq!(actual, Some(code));
        let mut sys = sysinfo::System::new();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                sys.refresh_processes(sysinfo::ProcessesToUpdate::Some(&pids), true);
                if pids.iter().all(|pid| sys.process(*pid).is_none()) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await?;
    }
    Ok(())
}

fn descendants(scenario: &Path, attempt: u32) -> Vec<sysinfo::Pid> {
    let parent = std::fs::read_to_string(scenario.join("calls.log"))
        .ok()
        .and_then(|calls| {
            calls
                .lines()
                .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
                .find(|call| call["n"] == attempt)
                .and_then(|call| call["pid"].as_u64())
        });
    let Some(parent) = parent else {
        return Vec::new();
    };
    let parent = sysinfo::Pid::from_u32(parent as u32);
    let mut system = sysinfo::System::new();
    system.refresh_processes_specifics(
        sysinfo::ProcessesToUpdate::All,
        true,
        sysinfo::ProcessRefreshKind::nothing(),
    );
    let mut found = vec![parent];
    let mut cursor = 0;
    while let Some(pid) = found.get(cursor).copied() {
        found.extend(
            system
                .processes()
                .iter()
                .filter(|(_, child)| child.parent() == Some(pid))
                .map(|(pid, _)| *pid),
        );
        cursor += 1;
    }
    found
}

#[tokio::test]
async fn embedded_share_consumes_the_pairing_code_and_stops_listening() -> TestResult {
    use arr_core::local_share::{LocalNodeShareService, LocalShareToggleReq};
    let fixture = Fixture::new().await?;
    let service = LocalNodeShareService::new(fixture.work.clone());
    assert!(!service.status().await?.enabled);
    let status = service
        .toggle(LocalShareToggleReq {
            enabled: true,
            address: Some("127.0.0.1:0".into()),
        })
        .await?;
    let address = status
        .address
        .ok_or_else(|| io::Error::other("Missing listener address"))?;
    let code = status
        .pair_code
        .ok_or_else(|| io::Error::other("Missing pairing code"))?;
    assert!(arr_cnp::crypto::valid_pair_code(&code));
    let lan = LanNodeTransport::new(fixture.storage.clone(), &fixture.paths.data_dir);
    lan.pair_device(DevicePairLanReq {
        address: address.clone(),
        pair_code: code,
        fingerprint: status.fingerprint,
    })
    .await?;
    let status = service.status().await?;
    assert_eq!(status.paired_controllers, 1);
    assert!(status.pair_code.is_none());
    service.stop().await?;
    let status = service.status().await?;
    assert!(!status.enabled);
    assert_eq!(status.paired_controllers, 1);
    assert!(tokio::net::TcpStream::connect(&address).await.is_err());
    Ok(())
}
