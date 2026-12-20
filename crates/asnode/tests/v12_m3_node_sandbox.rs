use std::{path::Path, sync::Arc};

use arr_cnp::{
    crypto::verify,
    error::{AppError, ErrorCode},
    node::*,
    rpc::{CnpIncoming, PROTOCOL_VERSION, SANDBOX_PROTOCOL_VERSION},
};
use arr_kernel_api::{
    exec::SpawnSpec,
    sandbox::{
        FsStrength, NetEnforce, PreparedSandbox, SandboxCaps, SandboxKind, SandboxPolicy,
        SandboxProvider, SandboxTicket,
    },
};
use asnode::{
    wire::{Session, Wire},
    Node, NodeOptions,
};
use serde_json::json;

type TestResult = Result<(), Box<dyn std::error::Error>>;

struct Fixture {
    strength: FsStrength,
    launched: tokio::sync::mpsc::UnboundedSender<arr_cnp::execution::EnvPlan>,
    hold: Option<std::net::SocketAddr>,
}

#[async_trait::async_trait]
impl SandboxProvider for Fixture {
    fn caps(&self) -> SandboxCaps {
        SandboxCaps {
            kind: SandboxKind::Landlock,
            fs: self.strength,
            net: NetEnforce::DenyAll,
            local_sockets: false,
            landlock_abi: Some(3),
            userns: false,
            probe_version: arr_sandbox::PROBE_VERSION,
        }
    }

    async fn prepare(
        &self,
        policy: &SandboxPolicy,
        attempt: &str,
    ) -> Result<PreparedSandbox, AppError> {
        arr_sandbox::bind_profile(
            &self.caps(),
            policy,
            attempt,
            "host-nonce",
            b"test".to_vec(),
        )
    }

    fn wrap(
        &self,
        mut spec: SpawnSpec,
        prepared: &PreparedSandbox,
        ticket: &SandboxTicket,
    ) -> Result<SpawnSpec, AppError> {
        prepared.validate_ticket(ticket)?;
        if let Some(address) = self.hold {
            spec.program = std::env::current_exe()
                .map_err(|_| AppError::new(ErrorCode::ProcessSpawnFailed, "Missing fixture"))?;
            spec.args = ["--exact", "verifier_wait_child"].map(Into::into).into();
            spec.env
                .set
                .insert("ASNODE_TEST_BARRIER".into(), address.to_string());
        } else if !spec.verify_direct {
            spec.args = ["--exact", "verifier_wait_child"].map(Into::into).into();
            spec.stdin = arr_kernel_api::exec::StdinPlan::CloseImmediately;
        }
        let _ = self.launched.send(spec.env.clone());
        Ok(spec)
    }
}

async fn open(
    root: &Path,
    protocol: &'static str,
    provider: Option<Arc<dyn SandboxProvider>>,
) -> Result<
    (
        Session,
        NodeInfo,
        tokio::task::JoinHandle<Result<(), AppError>>,
    ),
    Box<dyn std::error::Error>,
> {
    let node = Node::with_sandbox_provider(
        NodeOptions {
            work_root: dunce::canonicalize(root)?,
            display_name: "fixture".into(),
            pair_code: None,
        },
        provider,
    )?;
    let (client, node_io) = tokio::io::duplex(65536);
    let (reader, writer) = tokio::io::split(node_io);
    let task = tokio::spawn(node.serve_connection(Wire::new(reader, writer)));
    let (reader, writer) = tokio::io::split(client);
    let mut client = Session::new(Wire::new(reader, writer));
    let info = client
        .call(
            NODE_INFO,
            ProtocolOffer {
                protocols: vec![protocol.into()],
            },
        )
        .await?;
    client.set_stdio_protocol(protocol);
    Ok((client, info, task))
}

fn request() -> SandboxRequest {
    let mut request = SandboxRequest {
        policy_sha256: String::new(),
        min_fs: "strong".into(),
        net_need: WireNetNeed::Offline {},
        local_sockets: false,
        attempt: "attempt".into(),
        nonce: "nonce".into(),
    };
    request.policy_sha256 = request.policy_digest().unwrap();
    request
}

#[tokio::test]
async fn pre_dispatch_denial_does_not_create_a_worktree() -> TestResult {
    let (tx, mut launched) = tokio::sync::mpsc::unbounded_channel();
    for provider in [
        None,
        Some(Arc::new(Fixture {
            strength: FsStrength::Standard,
            launched: tx,
            hold: None,
        }) as Arc<dyn SandboxProvider>),
    ] {
        let root = tempfile::tempdir()?;
        let (mut session, _, task) = open(root.path(), SANDBOX_PROTOCOL_VERSION, provider).await?;
        let before = std::fs::read_dir(root.path().join("tasks")).map_or(0, Iterator::count);
        let start = RunStartV3::from_start(
            RunStart {
                span_id: "denied".into(),
                driver_id: "never-resolved".into(),
                model: "fixture".into(),
                effort: arr_cnp::types::Effort::Low,
                prompt: "fixture".into(),
                write_scope: WriteScope::ReadOnly,
                allowed_paths: None,
                workspace_ref: None,
            },
            Some(request()),
        );
        let err = session
            .call::<_, RunStatus>(JOB_CREATE, &start)
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::SandboxViolation);
        assert_eq!(err.message, "SANDBOX_UNAVAILABLE");
        let err = session
            .call::<_, RunStatus>(RUN_START, &start)
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::CnpVersionUnsupported);
        assert_eq!(
            std::fs::read_dir(root.path().join("tasks")).map_or(0, Iterator::count),
            before
        );
        assert!(launched.try_recv().is_err());
        drop(session);
        assert_eq!(
            task.await?.unwrap_err().code,
            ErrorCode::CnpVersionUnsupported
        );
    }
    Ok(())
}

#[tokio::test]
async fn verifier_uses_fresh_home_and_signs_the_ticket() -> TestResult {
    let root = tempfile::tempdir()?;
    let (tx, mut launched) = tokio::sync::mpsc::unbounded_channel();
    let (mut session, info, task) = open(
        root.path(),
        SANDBOX_PROTOCOL_VERSION,
        Some(Arc::new(Fixture {
            strength: FsStrength::Strong,
            launched: tx,
            hold: None,
        })),
    )
    .await?;
    for (job, arg, status) in [
        ("verify-pass", "--version", "passed"),
        ("verify-fail", "--invalid", "failed"),
    ] {
        let head = checkout(root.path(), job)?;
        let sandbox = request();
        let result: UnverifiedVerifyResult = session.call(VERIFY_RUN, VerifyJob {
            verify_job_id: job.into(), profile: json!({"version":1,"check":[{"id":"check","level":"unit","run":["git",arg]}]}),
            harvest_sha256: head, checks: vec!["check".into()], sandbox: sandbox.clone(),
        }).await?;
        let spec = launched.try_recv()?;
        assert!(!spec.inherit);
        assert!(!spec.set.contains_key("SSH_AUTH_SOCK"));
        assert!(!spec.set.contains_key("GIT_CONFIG_GLOBAL"));
        let home = Path::new(&spec.set["HOME"]);
        assert!(home.starts_with(root.path().canonicalize()?));
        assert!(!home.exists());
        assert_eq!(result.checks[0].status, status);
        let receipt = result.receipt;
        assert_eq!(receipt.verify_job_id.as_deref(), Some(job));
        assert!(receipt.span_id.is_none());
        assert_eq!(receipt.node_id, info.device_id);
        assert_eq!(receipt.fs, "strong");
        assert_eq!(receipt.isolation_strength.as_deref(), Some("strong"));
        assert_eq!(receipt.net, "deny_all");
        assert_eq!(receipt.attempt, sandbox.attempt);
        assert_eq!(receipt.nonce, sandbox.nonce);
        assert_eq!(receipt.policy_sha256, sandbox.policy_sha256);
        assert_eq!(receipt.profile_sha256, arr_cnp::crypto::sha256(b"test"));
        verify(&info.pubkey, &receipt.signing_bytes()?, &receipt.signature)?;
    }
    drop(session);
    task.await??;
    Ok(())
}

fn checkout(root: &Path, job: &str) -> Result<String, Box<dyn std::error::Error>> {
    let work = root.join("tasks").join("ssh").join(job).join("work");
    std::fs::create_dir_all(&work)?;
    for args in [
        vec!["init"],
        vec![
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "--allow-empty",
            "-m",
            "fixture",
        ],
    ] {
        assert!(std::process::Command::new("git")
            .args(args)
            .current_dir(&work)
            .output()?
            .status
            .success());
    }
    let head = std::process::Command::new("git")
        .args(["rev-parse", "HEAD"])
        .current_dir(&work)
        .output()?;
    assert!(head.status.success());
    let head = String::from_utf8(head.stdout)?.trim().to_owned();
    std::fs::write(work.with_file_name("base"), &head)?;
    Ok(head)
}

#[test]
fn verifier_wait_child() -> TestResult {
    use std::io::Read;
    let Ok(address) = std::env::var("ASNODE_TEST_BARRIER") else {
        return Ok(());
    };
    let home = std::env::var("HOME")?;
    assert!(Path::new(&home).is_dir());
    assert!(std::env::var_os("SSH_AUTH_SOCK").is_none());
    let mut channel = std::net::TcpStream::connect(address)?;
    let mut data = [0];
    let _ = channel.read(&mut data)?;
    Ok(())
}

#[tokio::test]
async fn disconnect_reaps_verifier_and_cleans_home() -> TestResult {
    let root = tempfile::tempdir()?;
    let listen = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let (tx, mut launched) = tokio::sync::mpsc::unbounded_channel();
    let (mut session, _, task) = open(
        root.path(),
        SANDBOX_PROTOCOL_VERSION,
        Some(Arc::new(Fixture {
            strength: FsStrength::Strong,
            launched: tx,
            hold: Some(listen.local_addr()?),
        })),
    )
    .await?;
    session.wire.writer.request(101, VERIFY_RUN, VerifyJob {
        verify_job_id: "verify-cancel".into(),
        profile: json!({"version":1,"check":[{"id":"check","level":"unit","run":["git","--version"]}]}),
        harvest_sha256: checkout(root.path(), "verify-cancel")?,
        checks: vec!["check".into()],
        sandbox: request(),
    }).await?;
    let mut control = tokio::select! {
        incoming = listen.accept() => incoming?.0,
        response = session.wire.reader.required::<arr_cnp::rpc::CnpIncoming>() => {
            return Err(format!("verifier exited before cancellation barrier: {:?}", response?).into());
        }
    };
    let spec = launched.try_recv()?;
    let home = Path::new(&spec.set["HOME"]);
    assert!(home.is_dir());
    drop(session);
    task.await??;
    assert!(!home.exists());
    let mut data = [0];
    use tokio::io::AsyncReadExt;
    match control.read(&mut data).await {
        Ok(0) => (),
        Err(error) if error.kind() == std::io::ErrorKind::ConnectionReset => (),
        other => return Err(format!("verifier still has its socket: {other:?}").into()),
    }
    Ok(())
}

#[tokio::test]
async fn accepted_run_wraps_the_driver_and_emits_a_receipt() -> TestResult {
    let root = tempfile::tempdir()?;
    std::fs::write(
        root.path().join("drivers.json"),
        serde_json::to_vec(&json!({"codex":{"command":std::env::current_exe()?}}))?,
    )?;
    let (tx, mut launched) = tokio::sync::mpsc::unbounded_channel();
    let (mut session, info, task) = open(
        root.path(),
        SANDBOX_PROTOCOL_VERSION,
        Some(Arc::new(Fixture {
            strength: FsStrength::Standard,
            launched: tx,
            hold: None,
        })),
    )
    .await?;
    let mut sandbox = request();
    sandbox.min_fs = "standard".into();
    sandbox.policy_sha256 = sandbox.policy_digest()?;
    let started: RunStatus = session
        .call(
            JOB_CREATE,
            RunStartV3::from_start(
                RunStart {
                    span_id: "accepted".into(),
                    driver_id: "codex".into(),
                    model: "fixture".into(),
                    effort: arr_cnp::types::Effort::Low,
                    prompt: "fixture".into(),
                    write_scope: WriteScope::ReadOnly,
                    allowed_paths: None,
                    workspace_ref: None,
                },
                Some(sandbox.clone()),
            ),
        )
        .await?;
    assert_eq!(started.state, RunState::Running);
    let receipt = loop {
        let CnpIncoming::Notification(event) =
            session.wire.reader.required::<CnpIncoming>().await?
        else {
            return Err("unexpected response".into());
        };
        assert_eq!(event.method, JOB_EVENTS);
        assert!(event.params["error"].is_null());
        if event.params["exit"].is_object() {
            assert_eq!(event.params["exit"]["code"], 0);
            break serde_json::from_value::<SandboxReceipt>(event.params["receipt"].clone())?;
        }
    };
    let spec = launched.try_recv()?;
    assert!(!Path::new(&spec.set["HOME"]).exists());
    assert_eq!(receipt.span_id.as_deref(), Some("accepted"));
    assert_eq!(receipt.fs, "standard");
    assert_eq!(receipt.isolation_strength.as_deref(), Some("standard"));
    assert_eq!(receipt.nonce, sandbox.nonce);
    assert_eq!(receipt.policy_sha256, sandbox.policy_sha256);
    verify(&info.pubkey, &receipt.signing_bytes()?, &receipt.signature)?;
    drop(session);
    task.await??;
    Ok(())
}

#[test]
fn provider_evidence_only_leaves_the_node_on_v03() -> TestResult {
    let event: RunEvent = serde_json::from_value(
        json!({"spanId":"span","events":[{"kind":"error",
        "code":"rate_limit","message":"limited","provider":{"origin":{"parser":"jsonl-text","parser_version":1,
        "record":"error","text_source":"none"},"http_status":429}}],"raw":null,"exit":null,"error":null}),
    )?;
    for protocol in [
        arr_cnp::rpc::LEGACY_PROTOCOL_VERSION,
        PROTOCOL_VERSION,
        SANDBOX_PROTOCOL_VERSION,
    ] {
        let encoded = asnode::encode_run_event(protocol, event.clone(), None)?;
        assert_eq!(
            encoded["events"][0].get("provider").is_some(),
            protocol == SANDBOX_PROTOCOL_VERSION
        );
    }
    Ok(())
}
