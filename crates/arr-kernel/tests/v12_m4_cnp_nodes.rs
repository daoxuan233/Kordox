#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

#[path = "common/cnp_relay.rs"]
mod cnp_relay;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;

use std::{
    io,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use arr_cnp::{
    error::ErrorCode,
    execution::{AbortReason, AgentEvent, EnvPlan, ProgramKind, PromptDelivery},
    node::{NodeHello, NODE_HELLO},
    rpc::{PROTOCOL_VERSION, SANDBOX_PROTOCOL_VERSION},
    types::{
        Effort, RemoteJobCancelReq, RemoteJobMergeReq, RemoteJobReq, RemoteJobReviewReq,
        RemoteReviewDecision, Role,
    },
};
use arr_kernel::transport::wire as controller_wire;
use arr_kernel::transport::wire::wire::{Session, Wire};
use arr_kernel::{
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
        #[path = "common/nested_target.rs"]
        mod nested_target;
        let target = nested_target::directory()?;
        let node = target
            .join("debug")
            .join(format!("asnode{}", std::env::consts::EXE_SUFFIX));
        {
            let status = Command::new(env!("CARGO"))
                .args(["build", "--locked", "--offline", "-p", "asnode"])
                .env("CARGO_TARGET_DIR", &target)
                .arg("--target-dir")
                .arg(&target)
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
        let mut node_cmd = Command::new(&self.node);
        #[cfg(target_os = "macos")]
        if let Some(path) = std::env::var_os("PATH") {
            // GitHub macos-latest puts Homebrew's symlinked git ahead of /usr/bin/git.
            let mut dirs = vec![PathBuf::from("/usr/bin")];
            dirs.extend(std::env::split_paths(&path));
            node_cmd.env("PATH", std::env::join_paths(dirs)?);
        }
        let mut child = node_cmd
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

#[tokio::test]
async fn lan_git_bundle_reconnects_at_v02_and_sends_only_missing_chunks() -> TestResult {
    use arr_kernel::storage::repo::devices::DeviceEndpoint;
    use cnp_relay::Trace;

    let setup = Fixture::new().await?;
    let scenario = tempfile::tempdir()?;
    let (_child, address, pin) = setup.listen(scenario.path()).await?;
    let lan = LanNodeTransport::new(setup.storage.clone(), &setup.paths.data_dir)
        .with_exec(fake_exec::fixtures(None));
    let mut device = lan
        .pair_device(DevicePairLanReq {
            address: address.clone(),
            pair_code: "654321".into(),
            fingerprint: Some(pin.clone()),
        })
        .await?;

    // Incompressible committed data makes the Git bundle exceed one 4 MiB chunk.
    let mut state = 0x333e_4612_65f6_9771u64;
    let mut blob = Vec::with_capacity(5 * 1024 * 1024);
    for _ in 0..(5 * 1024 * 1024 / 8) {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        blob.extend_from_slice(&state.to_le_bytes());
    }
    tokio::fs::write(setup.repo.join("blob.bin"), blob).await?;
    git(&setup.repo, &["add", "blob.bin"]).await?;
    git(
        &setup.repo,
        &[
            "-c",
            "user.email=m4@example.invalid",
            "-c",
            "user.name=M4 test",
            "-c",
            "commit.gpgSign=false",
            "commit",
            "-m",
            "add test blob",
        ],
    )
    .await?;

    let identity =
        controller_wire::load_identity(&setup.paths.data_dir.join("cnp/controller.pkcs8"))?;
    let (relay, trace) =
        cnp_relay::relay(address.parse()?, &setup.work, identity, pin.clone(), None).await?;
    device.endpoint = DeviceEndpoint::Lan {
        address: relay.to_string(),
    };
    setup.storage.upsert_device(device, None).await?;
    assert_success(
        &lan,
        lan.invoke(setup.request("m4-resume", pin, "lan", "claude", RunProfile::ReadOnlyChat))
            .await?,
    )
    .await?;
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(20), trace).await???,
        [
            Trace::Protocol(SANDBOX_PROTOCOL_VERSION),
            Trace::Bitmap(vec![false, false]),
            Trace::Part("0".into()),
            Trace::Dropped("1".into()),
            Trace::Protocol(SANDBOX_PROTOCOL_VERSION),
            Trace::Bitmap(vec![true, false]),
            Trace::Part("1".into()),
        ]
    );
    Ok(())
}

#[tokio::test]
async fn lan_session_refuses_paired_v02_node_now_offering_only_v01() -> TestResult {
    use arr_cnp::rpc::LEGACY_PROTOCOL_VERSION;
    use arr_kernel::storage::repo::devices::DeviceEndpoint;
    use arr_kernel::transport::wire::wire::AuthStatus;
    use std::sync::Arc;
    use tokio::net::TcpListener;

    let setup = Fixture::new().await?;
    let scenario = tempfile::tempdir()?;
    let (_child, address, pin) = setup.listen(scenario.path()).await?;
    let lan = LanNodeTransport::new(setup.storage.clone(), &setup.paths.data_dir);
    let mut device = lan
        .pair_device(DevicePairLanReq {
            address: address.clone(),
            pair_code: "654321".into(),
            fingerprint: Some(pin.clone()),
        })
        .await?;
    let identity =
        controller_wire::load_identity(&setup.paths.data_dir.join("cnp/controller.pkcs8"))?;
    let (_, peer) = Wire::connect(address.parse()?, &identity, Some(&pin)).await?;
    let mut config =
        controller_wire::tls::server_config(std::fs::read(setup.work.join("node.pkcs8"))?)?;
    Arc::make_mut(&mut config).alpn_protocols = vec![LEGACY_PROTOCOL_VERSION.as_bytes().to_vec()];
    let tcp = TcpListener::bind("127.0.0.1:0").await?;
    let endpoint = tcp.local_addr()?;
    let old = tokio::spawn(async move {
        let (first, _) = tcp.accept().await?;
        let (mut wire, _) = Wire::accept(first, config.clone(), &peer.node).await?;
        wire.writer.send(&AuthStatus { paired: true }).await?;
        let (second, _) = tcp.accept().await?;
        assert!(Wire::accept(second, config, &peer.node).await.is_err());
        Ok::<_, Box<dyn std::error::Error + Send + Sync>>(())
    });
    // Same key and ALPN work without a recorded floor.
    let (wire, _) = Wire::connect(endpoint, &identity, Some(&pin)).await?;
    assert_eq!(wire.protocol(), LEGACY_PROTOCOL_VERSION);
    drop(wire);
    device.endpoint = DeviceEndpoint::Lan {
        address: endpoint.to_string(),
    };
    setup.storage.upsert_device(device, None).await?;
    let reopened = LanNodeTransport::new(Storage::init(&setup.paths)?, &setup.paths.data_dir);
    let result = reopened
        .invoke(setup.request(
            "m4-downgrade",
            pin,
            "lan",
            "codex",
            RunProfile::ReadOnlyChat,
        ))
        .await;
    assert_eq!(
        result
            .err()
            .ok_or_else(|| io::Error::other("accepted a downgrade"))?
            .code,
        ErrorCode::CnpVersionUnsupported
    );
    tokio::time::timeout(Duration::from_secs(20), old)
        .await??
        .map_err(io::Error::other)?;
    Ok(())
}

async fn assert_success(transport: &dyn Transport, mut stream: AgentEventStream) -> TestResult {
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
    // Exit and EOF before stop: the original attempt still owns its receipt.
    transport
        .abort(&stream.handle, AbortReason::UserCancel)
        .await?;
    stream
        .cleanup
        .ok_or_else(|| io::Error::other("missing CNP receipt"))?
        .await?;
    Ok(())
}

#[tokio::test]
async fn harvested_context_diff_is_lossless_past_the_preview_limit() -> TestResult {
    let setup = Fixture::new().await?;
    let scenario = tempfile::tempdir()?;
    let mut payload =
        b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789\n".repeat(150_000);
    payload.extend_from_slice(b"raw byte: \xff\n");
    tokio::fs::write(scenario.path().join("large.txt"), payload).await?;
    tokio::fs::write(scenario.path().join("tail.txt"), b"last remote hunk\n").await?;
    tokio::fs::write(
        scenario.path().join("codex.1.ops"),
        b"write\ta-large.txt\tlarge.txt\nwrite\tzzz.txt\ttail.txt\n",
    )
    .await?;
    tokio::fs::write(scenario.path().join("codex.1.jsonl"), REPLY).await?;
    let (_child, address, pin) = setup.listen(scenario.path()).await?;
    let (_, _, lan) = arr_kernel::runner::local_with_exec(fake_exec::fixtures(None))
        .with_devices(setup.storage.clone(), &setup.paths.data_dir)?;
    let device = lan
        .pair_device(DevicePairLanReq {
            address,
            pair_code: "654321".into(),
            fingerprint: Some(pin),
        })
        .await?;
    let id = "m4-full-patch";
    assert_success(
        lan.as_ref(),
        lan.invoke(setup.request(id, device.id, "lan", "codex", RunProfile::SandboxWrite))
            .await?,
    )
    .await?;
    let patch = lan.context_diff(id).await?.ok_or("missing raw patch")?;
    assert!(patch.len() > 8 * 1024 * 1024);
    assert!(patch.ends_with(b"+last remote hunk\n"));
    assert!(patch
        .windows(b"+raw byte: \xff\n".len())
        .any(|part| part == b"+raw byte: \xff\n"));
    let ext = lan.remote_ext().ok_or("missing remote jobs")?;
    let preview = ext
        .diff(RemoteJobReq { task_id: id.into() })
        .await?
        .patch
        .ok_or("missing preview")?;
    assert!(preview.contains("preview truncated at 8 MiB"));
    assert!(!preview.contains("last remote hunk"));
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
    let controller = controller_wire::load_identity(&setup.paths.data_dir.join("version.pkcs8"))?;
    let (wire, peer) = Wire::connect(address.parse()?, &controller, Some(&fingerprint)).await?;
    assert_eq!(peer.node.protocol_version, SANDBOX_PROTOCOL_VERSION);
    let hello: NodeHello = Session::new(wire).call(NODE_HELLO, ()).await?;
    assert_eq!(hello.protocol, SANDBOX_PROTOCOL_VERSION);
    assert_ne!(hello.agent_version, hello.protocol);

    let (registry, _, lan) = arr_kernel::runner::local_with_exec(fake_exec::fixtures(None))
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
        ErrorCode::RemoteAuthFailed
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
    let config = arr_kernel::policy::PolicyEngine::runtime_config(&setup.storage, &config).await?;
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
        lan.as_ref(),
        lan.invoke(setup.request(id, device.id, "lan", "codex", RunProfile::SandboxWrite))
            .await?,
    )
    .await?;
    let ext = lan
        .remote_ext()
        .ok_or_else(|| io::Error::other("Remote jobs unavailable"))?;
    let req = || RemoteJobReq { task_id: id.into() };
    let merge = |confirmed| RemoteJobMergeReq {
        task_id: id.into(),
        confirmed,
    };
    assert!(ext.merge(merge(true)).await.is_err());
    let patch = lan.context_diff(id).await?.ok_or("missing context diff")?;
    assert!(patch
        .windows(b"+node result".len())
        .any(|part| part == b"+node result"));
    assert_eq!(ext.inspect(req()).await?.task.state, "succeeded");
    assert_eq!(
        ext.diff(req()).await?.patch.as_deref().map(str::as_bytes),
        Some(patch.as_slice())
    );
    assert_eq!(ext.inspect(req()).await?.task.state, "reviewable");
    ext.review(RemoteJobReviewReq {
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
    let ssh = SshTransport::new(setup.storage.clone(), &setup.paths.data_dir)
        .with_exec(fake_exec::fixtures(Some(proxy.clone())))
        .with_ssh_program(proxy);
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
        &ssh,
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
        &ssh,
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
    assert_eq!(version, 14);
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
    let lan = LanNodeTransport::new(setup.storage.clone(), &setup.paths.data_dir)
        .with_exec(fake_exec::fixtures(None));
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
                .ok_or_else(|| io::Error::other("No remote jobs"))?
                .cancel(RemoteJobCancelReq { span_id: id })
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
        // Stop before the terminal event: cancellation is a model error,
        // not a negative tree receipt once the node confirmed termination.
        stream
            .cleanup
            .ok_or_else(|| io::Error::other("missing CNP receipt"))?
            .await?;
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

#[tokio::test]
async fn stop_before_local_exit_uses_the_already_terminated_cnp_attempt() -> TestResult {
    let setup = Fixture::new().await?;
    let scenario = tempfile::tempdir()?;
    let (_node, address, fingerprint) = setup.listen(scenario.path()).await?;
    let lan = LanNodeTransport::new(setup.storage.clone(), &setup.paths.data_dir)
        .with_exec(fake_exec::fixtures(None));
    let device = lan
        .pair_device(DevicePairLanReq {
            address,
            pair_code: "654321".into(),
            fingerprint: Some(fingerprint),
        })
        .await?;
    let owner = controller_wire::load_identity(&setup.paths.data_dir.join("cnp/controller.pkcs8"))?;
    let id = "exit-already-on-wire";
    let mut req = setup.request(id, device.id, "lan", "claude", RunProfile::ReadOnlyChat);
    req.cwd = scenario.path().to_owned();
    let sql = rusqlite::Connection::open(&setup.paths.db_path)?;
    let mut stream = lan.invoke(req).await?;
    // On this current-thread runtime the newly spawned event producer has
    // not run yet. Hold its terminal state write (and hence Exited delivery).
    sql.execute_batch("BEGIN IMMEDIATE")?;
    let status = setup
        .work
        .join("tasks")
        .join(owner.fingerprint())
        .join(id)
        .join("status.json");
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            if tokio::fs::read(&status)
                .await
                .ok()
                .and_then(|b| serde_json::from_slice::<arr_cnp::node::RunStatus>(&b).ok())
                .is_some_and(|s| s.state == arr_cnp::node::RunState::Succeeded)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await?;
    // Even before Exited can be delivered, stop can use the independent
    // receipt for a peer that has already exited naturally.
    let stopped = lan.abort(&stream.handle, AbortReason::UserCancel).await;
    sql.execute_batch("ROLLBACK")?;
    stopped?;
    let mut exit = None;
    while let Some(event) =
        tokio::time::timeout(Duration::from_secs(10), stream.events.recv()).await?
    {
        if let RunnerEvent::Exited(info) = event? {
            exit = info.code;
        }
    }
    assert_eq!(exit, Some(0));
    stream
        .cleanup
        .ok_or_else(|| io::Error::other("missing CNP receipt"))?
        .await?;
    Ok(())
}

#[tokio::test]
async fn lost_cnp_stream_is_not_a_remote_stop_receipt() -> TestResult {
    let setup = Fixture::new().await?;
    let scenario = tempfile::tempdir()?;
    tokio::fs::write(scenario.path().join("codex.1.ops"), b"wait\trelease\n").await?;
    tokio::fs::write(scenario.path().join("codex.1.jsonl"), REPLY).await?;
    let (_node, address, fingerprint) = setup.listen(scenario.path()).await?;
    let lan = LanNodeTransport::new(setup.storage.clone(), &setup.paths.data_dir)
        .with_exec(fake_exec::fixtures(None));
    let device = lan
        .pair_device(DevicePairLanReq {
            address,
            pair_code: "654321".into(),
            fingerprint: Some(fingerprint),
        })
        .await?;
    let req = setup.request(
        "lost-stream",
        device.id,
        "lan",
        "codex",
        RunProfile::SandboxWrite,
    );
    let stream = lan.invoke(req).await?;
    drop(stream.events);
    let receipt = stream
        .cleanup
        .ok_or_else(|| io::Error::other("missing CNP receipt"))?;
    let result = tokio::time::timeout(Duration::from_secs(10), receipt).await;
    tokio::fs::write(scenario.path().join("release"), b"done").await?;
    let error = result?
        .err()
        .ok_or_else(|| io::Error::other("disconnect authorized a replacement"))?;
    assert!(arr_kernel_api::exec::tree_unconfirmed(&error));
    Ok(())
}

#[tokio::test]
async fn invalid_model_rejected_before_spawn_has_no_cleanup_fence() -> TestResult {
    let setup = Fixture::new().await?;
    let scenario = tempfile::tempdir()?;
    let (_node, address, fingerprint) = setup.listen(scenario.path()).await?;
    let lan = LanNodeTransport::new(setup.storage.clone(), &setup.paths.data_dir)
        .with_exec(fake_exec::fixtures(None));
    let device = lan
        .pair_device(DevicePairLanReq {
            address,
            pair_code: "654321".into(),
            fingerprint: Some(fingerprint),
        })
        .await?;
    let id = "rejected-before-spawn";
    let mut req = setup.request(id, device.id, "lan", "codex", RunProfile::ReadOnlyChat);
    req.cwd = scenario.path().to_owned();
    req.resolved.cli_model = "invalid model".into();
    let error = lan
        .invoke(req)
        .await
        .err()
        .ok_or_else(|| io::Error::other("invalid model accepted"))?;
    assert_eq!(error.code, ErrorCode::InvalidArgument);
    assert!(!arr_kernel_api::exec::tree_unconfirmed(&error));
    let sql = rusqlite::Connection::open(&setup.paths.db_path)?;
    let record: String =
        sql.query_row("SELECT record_json FROM cnp_tasks WHERE id=?1", [id], |r| {
            r.get(0)
        })?;
    let record: serde_json::Value = serde_json::from_str(&record)?;
    assert_eq!(record["state"], "failed");
    assert!(record["error"]["detail"]["cleanupUnconfirmed"].is_null());
    let owner = controller_wire::load_identity(&setup.paths.data_dir.join("cnp/controller.pkcs8"))?;
    assert!(!setup
        .work
        .join("tasks")
        .join(owner.fingerprint())
        .join(id)
        .join("status.json")
        .exists());
    Ok(())
}

#[tokio::test]
async fn ambiguous_create_rejection_keeps_the_persisted_cleanup_fence() -> TestResult {
    use arr_cnp::{
        error::AppError,
        rpc::{CnpError, CnpResponse},
    };
    use arr_kernel_api::exec::{
        ExecServices, PipeSpec, ProcessHandle, ProcessLauncher, ProcessPipes, SpawnSpec,
    };
    use std::sync::Arc;

    struct ReplyLines(Vec<u8>);

    #[async_trait::async_trait]
    impl ProcessLauncher for ReplyLines {
        fn resolve_program(&self, _: &Path) -> Result<(PathBuf, ProgramKind), AppError> {
            unreachable!("only fixture stdio is used")
        }
        async fn spawn(&self, _: SpawnSpec) -> Result<Box<dyn ProcessHandle>, AppError> {
            unreachable!("only fixture stdio is used")
        }
        fn open_pipes(&self, _: PipeSpec) -> Result<ProcessPipes, AppError> {
            Ok(ProcessPipes {
                stdout: Box::new(io::Cursor::new(self.0.clone())),
                stdin: Box::new(tokio::io::sink()),
            })
        }
    }

    let setup = Fixture::new().await?;
    let identity = controller_wire::load_identity(&setup.work.join("fixture.pkcs8"))?;
    let info = json!({
        "deviceId":identity.fingerprint(), "displayName":"fixture", "pubkey":identity.public_key(),
        "protocolVersion":PROTOCOL_VERSION, "os":"linux","arch":"x86_64",
        "capabilities":{"drivers":[], "workspaceWrite":false,"maxConcurrent":1}
    });
    let hello = json!({
        "deviceId":identity.fingerprint(), "pubkey":identity.public_key(), "protocol":PROTOCOL_VERSION,
        "os":"linux","arch":"x86_64","agentVersion":"fixture"
    });
    let pong = json!({"protocolVersion":PROTOCOL_VERSION, "activeRuns":0});
    let reply = |id, result| json!({"jsonrpc":"2.0","id":id,"result":result});
    let rejection = serde_json::to_string(&CnpError::from(AppError::new(
        ErrorCode::InvalidArgument,
        "invalid fixture model",
    )))?;
    let sql = rusqlite::Connection::open(&setup.paths.db_path)?;
    for (id, extra, preceding_frame) in [
        ("pure-rejection", b"".as_slice(), b"".as_slice()),
        ("ambiguous-rejection", br#""result":null,"result":0,"#, b""),
        ("invalid-utf8-rejection", b"\"ext\":[\"\xff\"],", b""),
        (
            "invalid-utf8-followed-by-rejection",
            b"",
            b"{\"jsonrpc\":\"2.0\",\"id\":4,\"ext\":[\"\xff\"],\"result\":null}\n",
        ),
    ] {
        let create = [
            br#"{"jsonrpc":"2.0","id":4,"#,
            extra,
            br#""error":"#,
            rejection.as_bytes(),
            b"}\n",
        ]
        .concat();
        assert_eq!(
            serde_json::from_slice::<CnpResponse>(&create).is_ok(),
            extra.is_empty(),
            "{id}"
        );
        let mut lines = format!(
            "{}\n{}\n{}\n",
            reply(1, &info),
            reply(2, &hello),
            reply(3, &pong)
        )
        .into_bytes();
        lines.extend_from_slice(preceding_frame);
        lines.extend_from_slice(&create);
        let ssh = SshTransport::new(setup.storage.clone(), &setup.paths.data_dir).with_exec(
            ExecServices::new(
                Arc::new(ReplyLines(lines)),
                Arc::new(fake_exec::FakeDriverRegistry),
            ),
        );
        let device = ssh
            .add_device(DeviceAddSshReq {
                mode: Some(SshMode::Asnode),
                target: "fixture".into(),
                skip_probe: Some(true),
                display_name: None,
                port: None,
                os: None,
                arch: None,
            })
            .await?;
        let mut req = setup.request(id, device.id, "ssh", "codex", RunProfile::ReadOnlyChat);
        req.cwd = setup.work.clone();
        let error = ssh
            .invoke(req)
            .await
            .err()
            .ok_or_else(|| io::Error::other("invalid CREATE accepted"))?;
        let record: String =
            sql.query_row("SELECT record_json FROM cnp_tasks WHERE id=?1", [id], |r| {
                r.get(0)
            })?;
        let record: serde_json::Value = serde_json::from_str(&record)?;
        if extra.is_empty() && preceding_frame.is_empty() {
            assert_eq!(error.code, ErrorCode::InvalidArgument);
            assert!(!arr_kernel_api::exec::tree_unconfirmed(&error));
            assert_eq!(record["state"], "failed");
            assert!(record["error"]["detail"]["cleanupUnconfirmed"].is_null());
        } else {
            assert_eq!(error.code, ErrorCode::RemoteResultUnknown);
            assert!(arr_kernel_api::exec::tree_unconfirmed(&error));
            assert_eq!(record["state"], "result_unknown");
            assert_eq!(record["error"]["detail"]["cleanupUnconfirmed"], true);
        }
    }
    Ok(())
}

#[tokio::test]
async fn accepted_cnp_job_with_failed_running_write_has_negative_startup_receipt() -> TestResult {
    let setup = Fixture::new().await?;
    let scenario = tempfile::tempdir()?;
    let (_child, address, fingerprint) = setup.listen(scenario.path()).await?;
    let lan = LanNodeTransport::new(setup.storage.clone(), &setup.paths.data_dir)
        .with_exec(fake_exec::fixtures(None));
    let device = lan
        .pair_device(DevicePairLanReq {
            address,
            pair_code: "654321".into(),
            fingerprint: Some(fingerprint),
        })
        .await?;
    let sql = rusqlite::Connection::open(&setup.paths.db_path)?;
    sql.execute_batch(
        "CREATE TRIGGER fail_running BEFORE UPDATE ON cnp_tasks
        WHEN json_extract(NEW.record_json,'$.state')='running'
        BEGIN SELECT RAISE(ABORT,'injected running write failure'); END;",
    )?;
    for n in 1..=2 {
        if n == 2 {
            sql.execute_batch(
                "CREATE TRIGGER fail_error_record BEFORE UPDATE ON cnp_tasks
                WHEN json_extract(NEW.record_json,'$.state')='result_unknown'
                BEGIN SELECT RAISE(ABORT,'injected second write failure'); END;",
            )?;
        }
        let id = format!("accepted-write-failure-{n}");
        let mut req = setup.request(
            &id,
            device.id.clone(),
            "lan",
            "claude",
            RunProfile::ReadOnlyChat,
        );
        req.cwd = scenario.path().to_owned();
        let error = lan
            .invoke(req)
            .await
            .err()
            .ok_or_else(|| io::Error::other("accepted failed persistence"))?;
        assert_eq!(error.code, ErrorCode::DbError);
        assert!(arr_kernel_api::exec::tree_unconfirmed(&error), "{error:?}");
        let state: String = sql.query_row(
            "SELECT json_extract(record_json,'$.state') FROM cnp_tasks WHERE id=?1",
            [id],
            |r| r.get(0),
        )?;
        assert_eq!(
            state,
            if n == 1 {
                "result_unknown"
            } else {
                "dispatching"
            }
        );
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
