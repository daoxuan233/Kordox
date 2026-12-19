use std::{
    path::{Path, PathBuf},
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};

use arr_cnp::{
    crypto::Identity,
    node::*,
    rpc::{CnpRequest, SANDBOX_PROTOCOL_VERSION as V3, SUPPORTED_PROTOCOLS},
};
use arr_kernel::{
    devices::DevicePairLanReq,
    paths::AppPaths,
    storage::{
        repo::spans::{NewSpan, RemoteSandboxTicket},
        Storage,
    },
    transport::{
        cnp::{encode_sandbox_caps, verify_remote_receipt},
        wire::{
            tls,
            wire::{AuthStatus, Wire},
        },
        LanNodeTransport, Transport,
    },
};
use arr_kernel_api::sandbox::{FsStrength, NetEnforce, NetNeed, SandboxCaps, SandboxKind};
use arr_types::{
    execution::*,
    runner::contract::{AgentInvokeRequest, ResolvedInvocation},
    types::{Effort, Role},
    ExeCaps, ExecutionSeat, VerifiedBy,
};
use base64::{prelude::BASE64_STANDARD, Engine};
use serde_json::{json, Value};

#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

fn paths(root: &Path) -> AppPaths {
    AppPaths {
        data_dir: root.into(),
        db_path: root.join("test.db"),
        log_dir: root.join("logs"),
        config_dir: root.join("config"),
        aliases_path: root.join("aliases.json"),
        temp_dir: root.join("temp"),
        sandbox_work_dir: root.join("work"),
    }
}

fn caps() -> SandboxCaps {
    SandboxCaps {
        kind: SandboxKind::Landlock,
        fs: FsStrength::Strong,
        net: NetEnforce::DenyAll,
        local_sockets: false,
        landlock_abi: Some(3),
        userns: true,
        probe_version: 3,
    }
}

#[tokio::test]
async fn invalid_receipts_never_enter_harvest() -> TestResult {
    let directory = tempfile::tempdir()?;
    let db = Storage::init(&paths(directory.path()))?;
    let key = Identity::from_pkcs8(&Identity::generate()?)?;
    let pubkey = key.public_key();
    let ticket = RemoteSandboxTicket::verifier(
        &key.fingerprint(),
        "verify-job",
        caps(),
        FsStrength::Standard,
        NetNeed::Offline,
        false,
    )?;
    db.admit_remote_verifier(&ticket).await?;
    assert!(db.claim_remote_sandbox(&ticket).await.is_err());
    let mut good = SandboxReceipt {
        node_id: key.fingerprint(),
        span_id: None,
        verify_job_id: Some("verify-job".into()),
        attempt: ticket.request().attempt.clone(),
        nonce: ticket.request().nonce.clone(),
        fs: "strong".into(),
        isolation_strength: Some("strong".into()),
        net: "deny_all".into(),
        policy_sha256: ticket.request().policy_sha256.clone(),
        profile_sha256: "a".repeat(64),
        signature: String::new(),
    };
    good.signature = key.sign(&good.signing_bytes()?);
    let harvest = AtomicUsize::new(0);
    let cases: &[fn(&mut SandboxReceipt)] = &[
        |r| {
            let replacement = if r.signature.starts_with('A') {
                "B"
            } else {
                "A"
            };
            r.signature.replace_range(..1, replacement);
        },
        |r| r.node_id = "other".into(),
        |r| r.verify_job_id = Some("other".into()),
        |r| r.policy_sha256 = "b".repeat(64),
        |r| r.isolation_strength = Some("standard".into()),
        |r| {
            r.fs = "standard".into();
            r.isolation_strength = Some("standard".into());
        },
        |r| r.attempt = "other".into(),
        |r| r.nonce = "other".into(),
    ];
    let mut evidence = vec![None];
    for (index, mutate) in cases.iter().enumerate() {
        let mut bad = good.clone();
        mutate(&mut bad);
        if index != 0 {
            bad.signature = key.sign(&bad.signing_bytes()?);
        }
        evidence.push(Some(bad));
    }
    for receipt in evidence {
        let result = verify_remote_receipt(&db, &ticket, &pubkey, receipt.as_ref()).await;
        if result.is_ok() {
            harvest.fetch_add(1, Ordering::Relaxed);
        }
        assert!(result.is_err());
    }
    assert_eq!(harvest.load(Ordering::Relaxed), 0);
    let results = tokio::join!(
        verify_remote_receipt(&db, &ticket, &pubkey, Some(&good)),
        verify_remote_receipt(&db, &ticket, &pubkey, Some(&good)),
    );
    for result in [results.0, results.1] {
        if result.is_ok() {
            harvest.fetch_add(1, Ordering::Relaxed);
        }
    }
    assert_eq!(
        harvest.load(Ordering::Relaxed),
        1,
        "only one receipt may reach harvest"
    );
    assert!(verify_remote_receipt(&db, &ticket, &pubkey, Some(&good))
        .await
        .is_err());
    Ok(())
}

fn git(cwd: &Path, args: &[&str]) -> TestResult<String> {
    let out = std::process::Command::new("git")
        .args(args)
        .current_dir(cwd)
        .output()?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).into_owned().into());
    }
    Ok(String::from_utf8(out.stdout)?.trim().into())
}

struct Peer {
    identity: Identity,
    base: String,
    head: String,
    bundle: Vec<u8>,
    harvests: AtomicUsize,
}

impl Peer {
    fn receipt(
        &self,
        id: String,
        verify: bool,
        request: SandboxRequest,
    ) -> TestResult<SandboxReceipt> {
        assert_eq!(request.policy_digest()?, request.policy_sha256);
        let mut receipt = SandboxReceipt {
            node_id: self.identity.fingerprint(),
            span_id: (!verify).then(|| id.clone()),
            verify_job_id: verify.then_some(id),
            attempt: request.attempt,
            nonce: request.nonce,
            fs: "strong".into(),
            isolation_strength: Some("strong".into()),
            net: "deny_all".into(),
            policy_sha256: request.policy_sha256,
            profile_sha256: "a".repeat(64),
            signature: String::new(),
        };
        receipt.signature = self.identity.sign(&receipt.signing_bytes()?);
        Ok(receipt)
    }

    async fn serve(&self, wire: &mut Wire, finish: &str, include_receipt: bool) -> TestResult {
        let mut completed = false;
        loop {
            let req = match wire.reader.recv::<CnpRequest>().await {
                Ok(Some(req)) => req,
                Ok(None) if completed => break,
                Err(error)
                    if completed
                        && error.code == arr_types::error::ErrorCode::RemoteNodeOffline =>
                {
                    break
                }
                other => return Err(format!("session closed before {finish}: {other:?}").into()),
            };
            let mut terminal = None;
            let reply = match req.method.as_str() {
                NODE_HELLO => json!({"protocol":V3,"protocols":SUPPORTED_PROTOCOLS,
                    "deviceId":self.identity.fingerprint(),"pubkey":self.identity.public_key(),
                    "os":"linux","arch":"x86_64","agentVersion":"fixture"}),
                HEALTH_PING => {
                    json!({"protocolVersion":V3,"protocols":SUPPORTED_PROTOCOLS,"activeRuns":0})
                }
                CONSENT_DESCRIBE | CONSENT_GRANT => {
                    json!({"pathLookup":true,"envNames":[],"directories":[],"granted":true})
                }
                CAPS_REPORT => {
                    let driver = DriverProbeResult {
                        driver_id: "codex".into(),
                        resolved_path: "/fixture/codex".into(),
                        version: None,
                        models: vec!["fixture".into()],
                        providers: vec!["openai".into()],
                        last_probed_at: 1,
                    };
                    json!({"deviceId":self.identity.fingerprint(),"drivers":[driver],"sandbox":encode_sandbox_caps(caps())?})
                }
                BUNDLE_PUT | WORKSPACE_DISCARD => Value::Null,
                BUNDLE_ACK => {
                    let manifest: BundleManifest = serde_json::from_value(req.params)?;
                    let expected = if manifest.span_id == "verify-fixture" {
                        &self.head
                    } else {
                        &self.base
                    };
                    assert_eq!(&manifest.base, expected);
                    json!({"received":vec![true; manifest.sha256.len()],"ready":true})
                }
                BUNDLE_COMMIT => json!({"nextOffset":req.params["bytes"],"ready":true}),
                JOB_CREATE => {
                    let start: RunStartV3 = serde_json::from_value(req.params)?;
                    assert_eq!(start.driver_id, "codex");
                    assert_eq!(start.workspace_ref.as_deref(), Some(start.span_id.as_str()));
                    let receipt = self.receipt(
                        start.span_id.clone(),
                        false,
                        start.sandbox.ok_or("missing ticket")?,
                    )?;
                    let mut event = json!({"spanId":start.span_id,"events":[],"raw":null,"exit":{"code":0},"error":null});
                    if include_receipt {
                        event["receipt"] = serde_json::to_value(receipt)?;
                    }
                    terminal = Some(event);
                    json!({"spanId":start.span_id,"state":"running","error":null})
                }
                HARVEST_BUNDLE => {
                    assert!(
                        include_receipt,
                        "invalid receipt must not send a harvest request"
                    );
                    self.harvests.fetch_add(1, Ordering::Relaxed);
                    json!({"offset":0,"base":self.base,"head":self.head,"data":BASE64_STANDARD.encode(&self.bundle),"done":true})
                }
                VERIFY_RUN => {
                    let job: VerifyJob = serde_json::from_value(req.params)?;
                    assert_eq!(job.harvest_sha256, self.head);
                    assert_eq!(job.checks, ["fmt"]);
                    json!({"checks":[{"checkId":"fmt","status":"passed","exitCode":0}],
                        "receipt":self.receipt(job.verify_job_id, true, job.sandbox)?})
                }
                other => return Err(format!("unexpected RPC: {other}").into()),
            };
            wire.writer.response(req.id, Ok(reply)).await?;
            if let Some(event) = terminal {
                wire.writer.notify(JOB_EVENTS, event).await?;
            }
            completed |= req.method == finish;
        }
        Ok(())
    }
}

#[tokio::test]
async fn controller_without_local_sandbox_dispatches_and_harvests_over_paired_v03() -> TestResult {
    let directory = tempfile::tempdir()?;
    let root = directory.path();
    let source = root.join("source");
    std::fs::create_dir(&source)?;
    git(&source, &["init"])?;
    let commit = [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "fixture",
    ];
    git(&source, &commit)?;
    let base = git(&source, &["rev-parse", "HEAD"])?;
    git(root, &["clone", "source", "result"])?;
    let result = root.join("result");
    git(&result, &commit)?;
    let head = git(&result, &["rev-parse", "HEAD"])?;
    git(
        &result,
        &["bundle", "create", "--version=3", "out.bundle", "HEAD"],
    )?;
    let key = Identity::generate()?;
    let peer = Peer {
        identity: Identity::from_pkcs8(&key)?,
        base,
        head,
        bundle: std::fs::read(result.join("out.bundle"))?,
        harvests: AtomicUsize::new(0),
    };
    let tls = tls::server_config(key)?;
    let node = NodeInfo {
        device_id: peer.identity.fingerprint(),
        pubkey: peer.identity.public_key(),
        display_name: "fixture".into(),
        os: "linux".into(),
        arch: "x86_64".into(),
        protocol_version: V3.into(),
        protocols: SUPPORTED_PROTOCOLS.iter().map(|p| (*p).into()).collect(),
        capabilities: NodeFeatures {
            drivers: vec!["codex".into()],
            workspace_write: true,
            max_concurrent: 1,
        },
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let db = Storage::init(&paths(root))?;
    let lan = LanNodeTransport::new(db.clone(), root).with_exec(fake_exec::fixtures(None));

    let serve = async {
        for (finish, include_receipt) in [
            (CAPS_REPORT, true),
            (HARVEST_BUNDLE, true),
            (JOB_CREATE, false),
            (VERIFY_RUN, true),
        ] {
            let (socket, _) = listener.accept().await?;
            let (mut wire, _) = Wire::accept(socket, tls.clone(), &node).await?;
            wire.writer.send(&AuthStatus { paired: true }).await?;
            peer.serve(&mut wire, finish, include_receipt).await?;
        }
        Ok::<_, Box<dyn std::error::Error>>(())
    };
    let controller = async {
        let device = lan
            .pair_device(DevicePairLanReq {
                address: address.to_string(),
                pair_code: "123456".into(),
                fingerprint: Some(node.device_id.clone()),
            })
            .await?;
        assert_eq!(db.cnp_protocol_floor(&device.id).await?, V3);
        assert_eq!(lan.cached_sandbox_caps(&device.id), Some(caps()));
        let seat = ExecutionSeat {
            executable_id: "codex".into(),
            alias_id: "fixture".into(),
            effort: Effort::Low,
            device_id: device.id.clone(),
        };
        let sql = rusqlite::Connection::open(&paths(root).db_path)?;
        let proof = VerifiedBy {
            via: format!("probe:remote:{}", device.id),
            at: 1,
            probe_version: ExeCaps::PROBE_VERSION,
        };
        // This fixture exercises ticket consumption below admission, for a
        // Wrappable seat rather than a driver's native sandbox.
        assert_eq!(
            sql.execute(
                "UPDATE exe_caps SET caps_json=json_set(caps_json,
                    '$.sandbox.declared',json_object('kind','wrappable'),
                    '$.sandbox.verified',json(?1),'$.headlessEdit.verified',json(?1)),
                    verified_via=?2,verified_at=?3 WHERE executable_id=?4 AND device_id=?5",
                rusqlite::params![
                    serde_json::to_string(&proof)?,
                    proof.via,
                    proof.at,
                    seat.executable_id,
                    seat.device_id
                ],
            )?,
            1
        );
        let project = db
            .create_project("fixture".into(), source.to_string_lossy().into_owned())
            .await?;
        let session = db.create_session(&project.id, "remote".into()).await?;
        let prompt = root.join("prompt.txt");
        std::fs::write(&prompt, "fixture")?;
        for should_harvest in [true, false] {
            let turn = db
                .append_turn(&session.id, "fixture".into(), vec![])
                .await?;
            let span = db
                .create_span(NewSpan {
                    turn_id: turn.id,
                    parent_span_id: None,
                    role: Role::Codex,
                    slot: None,
                    seat: Some(serde_json::to_value(&seat)?),
                    provider: "openai".into(),
                    executable: seat.executable_id.clone(),
                    model_alias: seat.alias_id.clone(),
                    cli_model: "fixture".into(),
                    effort: Effort::Low,
                    exec_node: device.id.clone(),
                    runner: "lan".into(),
                    aliases_revision: "fixture".into(),
                    parser_caps: Default::default(),
                })
                .await?;
            let id = span.view.id;
            let ticket = RemoteSandboxTicket::run(&device.id, &id, caps(), NetNeed::Offline)?;
            assert!(db.admit_remote_run(&id, None, ticket.clone()).await?);
            let req = AgentInvokeRequest {
                span_id: id.clone(),
                cwd: source.clone(),
                prompt_file: prompt.clone(),
                runtime: RuntimeArgs {
                    remote_project: None,
                    task_id: None,
                },
                profile: RunProfile::SandboxWrite,
                resolved: ResolvedInvocation {
                    role: Role::Codex,
                    provider: "openai".into(),
                    alias: seat.alias_id.clone(),
                    effort: Effort::Low,
                    cli_model: "fixture".into(),
                    executable: seat.executable_id.clone(),
                    runner: "lan".into(),
                    node: device.id.clone(),
                    program: PathBuf::new(),
                    program_kind: ProgramKind::Other,
                    args: vec![],
                    prompt_delivery: PromptDelivery::Stdin { arg_marker: None },
                    prompt_suffix: None,
                    env: EnvPlan {
                        inherit: false,
                        remove: vec![],
                        set: Default::default(),
                    },
                    timeout: Duration::from_secs(30),
                    parser: serde_json::from_value(json!("plain-text"))?,
                    aliases_revision: "fixture".into(),
                },
            };
            let mut stream = lan.invoke(req).await?;
            let mut exited = false;
            let mut invalid = false;
            while let Some(event) = stream.events.recv().await {
                match event {
                    Ok(RunnerEvent::Exited(exit)) => exited = exit.code == Some(0),
                    Err(error) => {
                        invalid = error.code == arr_types::error::ErrorCode::SandboxViolation
                    }
                    _ => (),
                }
            }
            stream.cleanup.ok_or("missing cleanup")?.await?;
            assert_eq!(exited, should_harvest);
            assert_eq!(invalid, !should_harvest);
            assert!(db.claim_remote_sandbox(&ticket).await.is_err());
            let head: Option<String> = sql.query_row(
                "SELECT json_extract(record_json,'$.head') FROM cnp_tasks WHERE id=?1",
                [&id],
                |row| row.get(0),
            )?;
            assert_eq!(
                head.as_deref(),
                should_harvest.then_some(peer.head.as_str())
            );
        }
        let ticket = RemoteSandboxTicket::verifier(
            &device.id,
            "verify-fixture",
            caps(),
            FsStrength::Standard,
            NetNeed::Offline,
            false,
        )?;
        let checks = lan
            .dispatch_verifier(
                &ticket,
                &peer.head,
                json!({"version":1,"check":[{"id":"fmt","level":"fmt","run":["fixture"]}]}),
                "fmt".into(),
                &result,
            )
            .await?;
        assert_eq!(checks[0].status, "passed");
        Ok::<_, Box<dyn std::error::Error>>(())
    };
    tokio::try_join!(serve, controller)?;
    assert_eq!(peer.harvests.load(Ordering::Relaxed), 1);
    Ok(())
}
