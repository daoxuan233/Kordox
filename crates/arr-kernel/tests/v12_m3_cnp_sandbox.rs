use std::time::Duration;

use arr_cnp::{
    node::{self, *},
    rpc::{
        CnpRequest, LEGACY_PROTOCOL_VERSION as V1, PROTOCOL_VERSION as V2,
        SANDBOX_PROTOCOL_VERSION as V3,
    },
};
use arr_kernel::{
    storage::repo::spans::SessionBinding,
    transport::{
        cnp::{decode_run_event, probe_live, start_run, verify_run},
        wire::wire::{value, Session, Wire},
    },
};
use arr_types::{error::ErrorCode, execution::AgentEvent};
use serde_json::json;

type Result = std::result::Result<(), Box<dyn std::error::Error>>;

fn duplex(protocol: &'static str) -> (Session, Wire) {
    let (client, peer) = tokio::io::duplex(8192);
    let (r, w) = tokio::io::split(client);
    let mut session = Session::new(Wire::new(r, w));
    session.set_stdio_protocol(protocol);
    let (r, w) = tokio::io::split(peer);
    (session, Wire::new(r, w))
}

fn sandbox() -> SandboxRequest {
    SandboxRequest {
        policy_sha256: "a".repeat(64),
        min_fs: "standard".into(),
        net_need: WireNetNeed::Offline {},
        local_sockets: false,
        attempt: "attempt".into(),
        nonce: "nonce".into(),
    }
}

fn run() -> RunStart {
    RunStart {
        span_id: "span".into(),
        driver_id: "driver".into(),
        model: "model".into(),
        effort: arr_cnp::types::Effort::Low,
        prompt: "prompt".into(),
        write_scope: WriteScope::ReadOnly,
        allowed_paths: None,
        workspace_ref: None,
    }
}

fn verify() -> VerifyJob {
    VerifyJob {
        verify_job_id: "verify".into(),
        profile: json!({"version":1,"check":[{"id":"fmt","level":"fmt","run":["fixture"]}]}),
        harvest_sha256: "b".repeat(64),
        checks: vec!["fmt".into()],
        sandbox: sandbox(),
    }
}

#[tokio::test(start_paused = true)]
async fn verify_allows_the_node_to_reply_after_its_check_deadline() -> Result {
    for (timeout_secs, reply_after) in [(None, 901), (Some(1200), 1201), (Some(1), 99)] {
        let (mut client, mut peer) = duplex(V3);
        let mut job = verify();
        job.profile["check"][0]["timeout_secs"] = json!(timeout_secs);
        let (result, served) = tokio::join!(verify_run(&mut client, job), async {
            let req: CnpRequest = peer.reader.required().await?;
            assert_eq!(req.method, VERIFY_RUN);
            tokio::time::sleep(Duration::from_secs(reply_after)).await;
            peer.writer
                .response(req.id, Ok(json!({"checks":[{"checkId":"fmt","status":"timed_out","exitCode":null}],
                    "receipt":{
                        "nodeId":"fixture","verifyJobId":"verify","attempt":"attempt","nonce":"nonce",
                        "fs":"strong","net":"deny_all","policySha256":"p","profileSha256":"q","signature":"unverified"
                    }})))
                .await
        });
        served?;
        assert_eq!(result?.checks[0].status, "timed_out");
    }
    Ok(())
}

#[tokio::test]
async fn launch_uses_one_payload_family_per_session() -> Result {
    for (protocol, method, required) in [
        (V1, RUN_START, false),
        (V2, JOB_CREATE, false),
        (V3, JOB_CREATE, false),
        (V3, JOB_CREATE, true),
    ] {
        let (mut client, mut peer) = duplex(protocol);
        let (result, served) = tokio::join!(
            start_run(&mut client, run(), required.then(sandbox)),
            async {
                let req: CnpRequest = peer.reader.required().await?;
                assert_eq!(req.method, method);
                let span_id = if protocol == V3 {
                    assert!(serde_json::from_value::<RunStart>(req.params.clone()).is_err());
                    let request: RunStartV3 = serde_json::from_value(req.params).unwrap();
                    assert_eq!(
                        request.sandbox.as_ref().map(|s| s.nonce.as_str()),
                        required.then_some("nonce")
                    );
                    request.span_id
                } else {
                    assert!(serde_json::from_value::<RunStartV3>(req.params.clone()).is_err());
                    serde_json::from_value::<RunStart>(req.params)
                        .unwrap()
                        .span_id
                };
                peer.writer
                    .response(
                        req.id,
                        value(RunStatus {
                            span_id,
                            state: RunState::Running,
                            error: None,
                        }),
                    )
                    .await
            }
        );
        served?;
        result?;
    }
    Ok(())
}

#[tokio::test]
async fn required_sandbox_and_verify_refuse_legacy_without_writing_a_frame() -> Result {
    for protocol in [V1, V2] {
        let (mut client, mut peer) = duplex(protocol);
        assert_eq!(
            start_run(&mut client, run(), Some(sandbox()))
                .await
                .unwrap_err()
                .code,
            ErrorCode::CnpVersionUnsupported
        );
        assert_eq!(
            verify_run(&mut client, verify()).await.unwrap_err().code,
            ErrorCode::CnpVersionUnsupported
        );
        drop(client);
        assert!(peer.reader.recv::<CnpRequest>().await?.is_none());
    }
    Ok(())
}

#[tokio::test]
async fn verify_and_explicit_live_probe_use_typed_replies() -> Result {
    let (mut client, mut peer) = duplex(V3);
    let (result, served) = tokio::join!(
        async {
            let result = verify_run(&mut client, verify()).await?;
            let probe = probe_live(
                &mut client,
                LiveProbeRequest {
                    driver_id: "driver".into(),
                    model: "model".into(),
                    confirmed: true,
                },
            )
            .await?;
            Ok::<_, arr_types::error::AppError>((result, probe))
        },
        async {
            let req: CnpRequest = peer.reader.required().await?;
            assert_eq!(req.method, "verify.run");
            assert_eq!(req.params, serde_json::to_value(verify()).unwrap());
            peer.writer.response(req.id, Ok(json!({"checks":[],"receipt":{
            "nodeId":"fixture","spanId":null,"verifyJobId":"verify","attempt":"attempt","nonce":"nonce",
            "fs":"strong","net":"deny_all","policySha256":"p","profileSha256":"q","signature":"unverified"
        }}))).await?;
            let req: CnpRequest = peer.reader.required().await?;
            assert_eq!(req.method, node::PROBE_LIVE);
            assert_eq!(
                req.params,
                json!({"driverId":"driver","model":"model","confirmed":true})
            );
            peer.writer
                .response(req.id, Ok(json!({"ok":true,"probedAt":5})))
                .await
        }
    );
    served?;
    let (result, probe) = result?;
    assert_eq!(result.receipt.verify_job_id.as_deref(), Some("verify"));
    assert!(probe.ok);
    assert_eq!(probe.probed_at, 5);
    Ok(())
}

#[test]
fn provider_evidence_only_crosses_v03() -> Result {
    let input = json!({"spanId":"span","events":[{"kind":"error","code":"limited","message":"limited",
        "provider":{"origin":{"parser":"jsonl-text","parser_version":1,"record":"error","text_source":"none"},
            "http_status":429,"provider_code":null,"retry_after_ms":10,"reset_at_ms":null,"window":null,"rule_id":null}}],
        "raw":null,"exit":null,"error":null});
    for protocol in [V1, V2, V3] {
        let event = decode_run_event(protocol, input.clone())?;
        let AgentEvent::Error { provider, .. } = &event.events[0] else {
            panic!("expected error event");
        };
        assert_eq!(provider.is_some(), protocol == V3);
        if protocol == V3 {
            assert_eq!(
                serde_json::to_value(&event)?["events"][0]["provider"],
                input["events"][0]["provider"]
            );
        }
    }
    let mut malformed = input;
    malformed["events"][0]["provider"] = json!({"kind":"unknown-to-this-client"});
    assert!(decode_run_event(V2, malformed.clone()).is_ok());
    assert!(decode_run_event(V3, malformed).is_err());
    Ok(())
}

#[test]
fn node_account_label_is_hmaced_on_the_controller() -> Result {
    let data = tempfile::tempdir()?;
    let digest = SessionBinding::node_quota_scope(data.path(), "demo", Some(" team "))?;
    let salt = std::fs::read(data.path().join("quota-scope.salt"))?;
    let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, &salt);
    let mac = ring::hmac::sign(&key, b"quota-scope/v1\0demo\0 team ");
    assert_eq!(digest, format!("label:{}", hex::encode(mac)));
    assert_eq!(
        SessionBinding::node_quota_scope(data.path(), "demo", None)?,
        "unknown:demo"
    );
    let forged = "label:abcd";
    assert_ne!(
        SessionBinding::node_quota_scope(data.path(), "demo", Some(forged))?,
        forged
    );
    let error = SessionBinding::node_quota_scope(data.path(), "demo", Some("private\ninvalid"))
        .unwrap_err();
    assert!(!format!("{error:?}").contains("private"));
    Ok(())
}

#[tokio::test]
async fn paired_v03_caps_are_typed_cached_and_labels_are_not_persisted() -> Result {
    use arr_cnp::crypto::Identity;
    use arr_kernel::{
        devices::DevicePairLanReq,
        paths::AppPaths,
        storage::Storage,
        transport::{
            wire::{tls, wire::AuthStatus},
            LanNodeTransport, Transport,
        },
    };
    use arr_kernel_api::sandbox::{FsStrength, NetEnforce, SandboxCaps, SandboxKind};

    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let paths = AppPaths {
        data_dir: root.into(),
        db_path: root.join("test.db"),
        log_dir: root.join("logs"),
        config_dir: root.join("config"),
        aliases_path: root.join("aliases.json"),
        temp_dir: root.join("temp"),
        sandbox_work_dir: root.join("work"),
    };
    let storage = Storage::init(&paths)?;
    let lan = LanNodeTransport::new(storage.clone(), root);
    let key = Identity::generate()?;
    let id = Identity::from_pkcs8(&key)?;
    let node = NodeInfo {
        device_id: id.fingerprint(),
        pubkey: id.public_key(),
        protocol_version: V3.into(),
        protocols: vec![V3.into(), V2.into(), V1.into()],
        display_name: "fixture".into(),
        os: "linux".into(),
        arch: "x86_64".into(),
        capabilities: NodeFeatures {
            drivers: vec!["driver".into()],
            workspace_write: false,
            max_concurrent: 1,
        },
    };
    let tls = tls::server_config(key)?;
    let private = "lab-private-account";
    let caps = SandboxCaps {
        kind: SandboxKind::Landlock,
        fs: FsStrength::Strong,
        net: NetEnforce::ProxyOnly,
        local_sockets: true,
        landlock_abi: Some(3),
        userns: true,
        probe_version: 1,
    };
    let wire_caps = node::WireSandboxCaps {
        kind: "landlock".into(),
        fs: "strong".into(),
        net: "proxy_only".into(),
        local_sockets: true,
        landlock_abi: Some(3),
        userns: true,
        probe_version: 1,
    };
    for good_hello in [false, true] {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let (record, served) = tokio::join!(
            lan.pair_device(DevicePairLanReq {
                address: listener.local_addr()?.to_string(),
                pair_code: "123456".into(),
                fingerprint: Some(node.device_id.clone()),
            }),
            async {
                let (socket, _) = listener.accept().await?;
                let (mut peer, _) = Wire::accept(socket, tls.clone(), &node).await?;
                peer.writer.send(&AuthStatus { paired: true }).await?;
                let hello: CnpRequest = peer.reader.required().await?;
                assert_eq!(hello.method, NODE_HELLO);
                peer.writer
                    .response(
                        hello.id,
                        value(NodeHello {
                            protocol: if good_hello { V3 } else { V2 }.into(),
                            protocols: node.protocols.clone(),
                            device_id: node.device_id.clone(),
                            pubkey: node.pubkey.clone(),
                            os: node.os.clone(),
                            arch: node.arch.clone(),
                            agent_version: "fixture".into(),
                        }),
                    )
                    .await?;
                if !good_hello {
                    return Ok::<_, Box<dyn std::error::Error>>(());
                }
                for (method, reply) in [
                    (
                        HEALTH_PING,
                        json!({"protocolVersion":V3,"protocols":node.protocols,"activeRuns":0}),
                    ),
                    (
                        CONSENT_DESCRIBE,
                        json!({"pathLookup":true,"envNames":[],"directories":[],"granted":false}),
                    ),
                    (
                        CONSENT_GRANT,
                        json!({"pathLookup":true,"envNames":[],"directories":[],"granted":true}),
                    ),
                    (
                        CAPS_REPORT,
                        json!({"deviceId":node.device_id,
                    "drivers":[{"driverId":"driver","resolvedPath":"/cli","version":null,"models":[],"providers":["demo"],"lastProbedAt":1}],
                    "sandbox":wire_caps,"accountLabels":[{"driverId":"driver","alias":"seat","provider":"demo","label":private}]}),
                    ),
                ] {
                    let req: CnpRequest = peer.reader.required().await?;
                    assert_eq!(req.method, method);
                    peer.writer.response(req.id, Ok(reply)).await?;
                }
                Ok(())
            }
        );
        served?;
        if good_hello {
            assert_eq!(record?.id, node.device_id);
        } else {
            assert_eq!(record.unwrap_err().code, ErrorCode::CnpVersionUnsupported);
            assert_eq!(storage.cnp_protocol_floor(&node.device_id).await?, V1);
            assert!(lan.cached_sandbox_caps(&node.device_id).is_none());
        }
    }
    assert_eq!(storage.cnp_protocol_floor(&node.device_id).await?, V3);
    assert_eq!(lan.cached_sandbox_caps(&node.device_id), Some(caps));
    let label = SessionBinding::node_quota_scope(root, "demo", Some(private))?;
    assert_eq!(
        lan.cached_node_quota_scope(&node.device_id, "driver", "seat", "demo"),
        Some(label)
    );
    assert!(lan
        .cached_node_quota_scope(&node.device_id, "driver", "other", "demo")
        .is_none());
    let drivers = storage.list_device_executors(&node.device_id).await?;
    assert_eq!(drivers.len(), 1);
    assert!(!format!("{:?}", drivers[0].probe).contains(private));
    let sql = rusqlite::Connection::open(&paths.db_path)?;
    let raw: i64 = sql.query_row(
        "SELECT count(*) FROM app_settings WHERE instr(value_json, ?1) > 0",
        [private],
        |r| r.get(0),
    )?;
    assert_eq!(raw, 0);
    Ok(())
}
