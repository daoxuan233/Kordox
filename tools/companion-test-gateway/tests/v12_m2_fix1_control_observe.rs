mod support;

use anyhow::{anyhow, ensure, Result};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine as _,
};
use companion_test_gateway::tls;
use ring::digest::{digest, SHA256};
use rustls::RootCertStore;
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Write},
    net::SocketAddr,
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};
use support::{pair, socket, Phone, RelayProcess, IO};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    time::timeout,
};

const BIN: &str = env!("CARGO_BIN_EXE_test_gateway");

fn assert_mailbox_tag<'a>(stats: &'a Value, id: &str) -> &'a str {
    let rows = stats["byMailboxHash"].as_array().unwrap();
    assert_eq!(rows.len(), 1);
    let tag = rows[0]["mailboxHash"].as_str().unwrap();
    assert_eq!(tag.len(), 64);
    assert!(tag.bytes().all(|b| b.is_ascii_hexdigit()));
    let roles = stats["byRole"].as_array().unwrap();
    assert_eq!(roles.len(), 2);
    assert_eq!(roles[0]["mailboxHash"], tag);
    assert_eq!(roles[1]["mailboxHash"], tag);

    let unkeyed = digest(&SHA256, id.as_bytes())
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    assert_ne!(tag, unkeyed);
    let output = stats.to_string();
    assert!(!output.contains(id));
    assert!(!output.contains(&unkeyed));
    assert!(!output.contains("proof"));
    tag
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn transparent_proxy_preserves_admission_and_counts_only_matched_frames() -> Result<()> {
    use arr_ccp::{
        frame::{self, FrameKind},
        kdf::{self, Role},
    };
    use companion_test_gateway::proxy::{Counters, Proxy};
    use futures_util::{SinkExt, StreamExt};
    use std::sync::Arc;
    use tokio_tungstenite::{
        connect_async,
        tungstenite::{client::IntoClientRequest, Message},
    };

    let relay = RelayProcess::start(None).await?;
    let dir = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR"))?;
    let (cert, key) = tls::generate()?;
    let mut roots = RootCertStore::empty();
    roots.add(cert.clone())?;
    std::fs::write(dir.path().join("relay.cert.der"), cert)?;
    std::fs::write(dir.path().join("relay.key.der"), key.secret_der())?;
    let identity = tls::load(dir.path(), "relay", false)?.unwrap();
    assert_eq!(STANDARD.decode(identity.spki)?.len(), 32);
    let stats = Arc::new(tokio::sync::Mutex::new(Counters::new(1)?));
    let proxy = Proxy::start(
        &format!("ws://{}", relay.addr).parse()?,
        identity.server,
        None,
        stats.clone(),
    )
    .await?;
    let addr = url::Url::parse(&proxy.browser)?.socket_addrs(|| None)?[0];
    let id = URL_SAFE_NO_PAD.encode([17; 16]);
    let minute = arr_kernel::clock::now_utc_ms() as u64 / 60_000;
    let registration = kdf::mailbox_auth_key(&[1; 32]);
    let proof = |role| URL_SAFE_NO_PAD.encode(kdf::role_proof(&registration, role, minute));
    let path = format!("/v1/mailbox/{id}");
    let mut request = format!(
        "{}{path}?role=gw&minute={minute}&proof={}",
        proxy.gateway,
        proof(Role::Gateway)
    )
    .into_client_request()?;
    request
        .headers_mut()
        .insert("sec-websocket-protocol", "kordox-relay.v1".parse()?);
    request.headers_mut().insert(
        "kordox-relay-register",
        URL_SAFE_NO_PAD.encode(registration).parse()?,
    );
    let (mut gw, _) = timeout(IO, connect_async(request)).await??;
    gw.send(Message::Ping(vec![9].into())).await?;
    ensure!(matches!(
        timeout(IO, gw.next()).await,
        Ok(Some(Ok(Message::Pong(_))))
    ));
    let path = format!(
        "{path}?role=dev&minute={minute}&proof={}",
        proof(Role::Device)
    );
    let mut app = socket(addr, roots, &path, true).await?;
    let payload =
        frame::encode(FrameKind::NoiseHandshake, &[42; 48]).map_err(|_| anyhow!("frame"))?;
    let msg = Message::Binary(payload.into());
    for _ in 0..3 {
        app.send(msg.clone()).await?;
        ensure!(timeout(IO, gw.next()).await.unwrap().unwrap()? == msg);
        gw.send(msg.clone()).await?;
        ensure!(timeout(IO, app.next()).await.unwrap().unwrap()? == msg);
    }
    let actual = stats.lock().await.snapshot();
    assert_eq!(actual["connections"], 2);
    assert_eq!(actual["forwardedFrames"], 6);
    assert_eq!(actual["byRole"][0]["forwardedFrames"], 3);
    assert_eq!(actual["byRole"][1]["forwardedFrames"], 3);
    assert_mailbox_tag(&actual, &id);
    stats.lock().await.reset()?;
    assert_eq!(stats.lock().await.snapshot()["connections"], 0);
    Ok(())
}

#[test]
fn help_documents_the_contract_and_no_test_capabilities_are_linked() -> Result<()> {
    let help = Command::new(BIN).arg("--help").output()?;
    ensure!(help.status.success());
    let help = String::from_utf8(help.stdout)?;
    for word in [
        "--rp-id",
        "--allowed-origin",
        "--listen",
        "--seed",
        "--fixtures",
        "--relay-url",
        "--tls",
        "ready",
        "tailnetUrl",
        "pairingOffer",
        "controlUrl",
        "observeUrl",
        "relayWssUrl",
        "certs",
        "tailnetSpki",
        "relaySpki",
        "POST /control/decision",
        "POST /control/revoke",
        "POST /control/clock/advance",
        "+/-120s",
        "system_clock()",
        "+/-1 min",
        "POST /control/tailnet",
        "POST /control/relay",
        "GET /observe/relay",
        "GET /observe/status",
        "GET /observe/certs",
        "GET /observe/audit",
        "byMailboxHash",
        "byRole",
        "per-round random-keyed HMAC",
        "forwardedFrames",
        "--ignore-certificate-errors-spki-list",
    ] {
        assert!(help.contains(word), "missing {word}");
    }
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    for entry in std::fs::read_dir(dir.join("src"))? {
        let source = std::fs::read_to_string(entry?.path())?;
        assert!(!source.contains(concat!("Test", "Only")));
    }
    assert!(!std::fs::read_to_string(dir.join("Cargo.toml"))?.contains("test-util"));
    Ok(())
}

struct Process {
    child: Child,
    ready: Value,
    roots: RootCertStore,
    _dir: tempfile::TempDir,
}
impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Process {
    fn start(relay: Option<SocketAddr>) -> Result<Self> {
        let dir = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR"))?;
        let mut command = Command::new(BIN);
        command
            .args([
                "--listen",
                "127.0.0.1:0",
                "--seed",
                "37",
                "--rp-id",
                "preview.example.com",
                "--allowed-origin",
                "https://preview.example.com:8443",
                "--allowed-origin",
                "https://preview.example.com:9443",
                "--fixtures",
            ])
            .arg(dir.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut roots = RootCertStore::empty();
        if let Some(addr) = relay {
            command.args(["--relay-url", &format!("ws://{addr}")]);
            for name in ["tailnet", "relay"] {
                let (cert, key) = tls::generate()?;
                std::fs::write(dir.path().join(format!("{name}.cert.der")), &cert)?;
                std::fs::write(dir.path().join(format!("{name}.key.der")), key.secret_der())?;
                roots.add(cert)?;
            }
        } else {
            command.arg("--tls");
            let (cert, key) = tls::generate()?;
            std::fs::write(dir.path().join("tailnet.cert.der"), &cert)?;
            std::fs::write(dir.path().join("tailnet.key.der"), key.secret_der())?;
            roots.add(cert)?;
        }
        let mut child = command.spawn()?;
        let mut ready = String::new();
        BufReader::new(child.stdout.take().unwrap()).read_line(&mut ready)?;
        if ready.is_empty() {
            let _ = child.wait();
            let mut err = String::new();
            BufReader::new(child.stderr.take().unwrap()).read_line(&mut err)?;
            return Err(anyhow!("gateway failed to start: {err}"));
        }
        let ready = serde_json::from_str(&ready)?;
        Ok(Self {
            child,
            ready,
            roots,
            _dir: dir,
        })
    }

    fn addr(&self, key: &str) -> Result<SocketAddr> {
        Self::loopback_addr(&self.ready[key])
    }

    fn loopback_addr(value: &Value) -> Result<SocketAddr> {
        let url = url::Url::parse(value.as_str().ok_or_else(|| anyhow!("missing URL"))?)?;
        let addr = url.socket_addrs(|| None)?[0];
        assert!(addr.ip().is_loopback());
        Ok(addr)
    }

    async fn http(&self, key: &str, method: &str, path: &str, body: Value) -> Result<(u16, Value)> {
        let addr = self.addr(key)?;
        let mut stream = TcpStream::connect(addr).await?;
        let data = if body.is_null() {
            String::new()
        } else {
            body.to_string()
        };
        let request=format!("{method} {path} HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{data}",data.len());
        stream.write_all(request.as_bytes()).await?;
        let mut response = String::new();
        timeout(IO, stream.read_to_string(&mut response)).await??;
        let (header, json) = response
            .split_once("\r\n\r\n")
            .ok_or_else(|| anyhow!("invalid HTTP response"))?;
        Ok((
            header.split_whitespace().nth(1).unwrap().parse()?,
            serde_json::from_str(json)?,
        ))
    }

    async fn get(&self, path: &str) -> Result<Value> {
        let (status, json) = self.http("observeUrl", "GET", path, Value::Null).await?;
        ensure!(status == 200, "GET {path} failed");
        Ok(json)
    }

    async fn post(&self, path: &str, body: Value) -> Result<Value> {
        let (status, json) = self.http("controlUrl", "POST", path, body).await?;
        ensure!(status == 200 && json["ok"] == true, "POST {path} failed");
        Ok(json)
    }

    async fn phone(&mut self) -> Result<Phone> {
        let socket = socket(self.addr("tailnetUrl")?, self.roots.clone(), "/ccp", false).await?;
        let offer = &self.ready["pairingOffer"];
        let psk = URL_SAFE_NO_PAD
            .decode(offer["psk"].as_str().unwrap())?
            .try_into()
            .map_err(|_| anyhow!("missing PSK"))?;
        let stderr = self.child.stderr.take().unwrap();
        let input = self.child.stdin.as_mut().unwrap();
        pair(
            socket,
            offer["id"].as_str().unwrap().into(),
            &psk,
            async move |sas| {
                let expected = format!("Pairing SAS: {sas}");
                let matches = timeout(
                    IO,
                    tokio::task::spawn_blocking(move || {
                        let mut line = String::new();
                        BufReader::new(stderr).read_line(&mut line).is_ok()
                            && line.trim() == expected
                    }),
                )
                .await??;
                ensure!(matches, "SAS not shown or incorrect");
                writeln!(input, "{sas}")?;
                Ok(None)
            },
        )
        .await
    }

    fn finish(mut self) -> Result<()> {
        drop(self.child.stdin.take());
        ensure!(
            self.child.wait()?.success(),
            "gateway failed during shutdown"
        );
        Ok(())
    }
}

fn registration(cred: &str) -> Result<Value> {
    use ring::{
        rand::SystemRandom,
        signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_ASN1_SIGNING},
    };
    let rng = SystemRandom::new();
    let alg = &ECDSA_P256_SHA256_ASN1_SIGNING;
    let der = EcdsaKeyPair::generate_pkcs8(alg, &rng).map_err(|_| anyhow!("key"))?;
    let key = EcdsaKeyPair::from_pkcs8(alg, der.as_ref(), &rng).map_err(|_| anyhow!("signer"))?;
    let mut spki = hex::decode("3059301306072a8648ce3d020106082a8648ce3d030107034200")?;
    spki.extend_from_slice(key.public_key().as_ref());
    Ok(
        json!({"alg":-7,"credId":URL_SAFE_NO_PAD.encode(cred),"publicKeySpki":URL_SAFE_NO_PAD.encode(&spki),"transports":[]}),
    )
}

#[tokio::test]
async fn confirmed_but_expired_pairing_cannot_register() -> Result<()> {
    let mut p = Process::start(None)?;
    let phone = p.phone().await?;
    p.post("/control/clock/advance", json!({"deltaMs":120_000}))
        .await?;
    let mut client = phone
        .direct(p.addr("tailnetUrl")?, p.roots.clone(), 0)
        .await?;
    let hello = client.hello(0).await?;
    let method = "device.webauthn_register";
    let signed = phone.signed(
        &hello,
        method,
        registration("late")?,
        "late",
        hello.server_time,
    )?;
    let reply = client.rpc("late", method, signed).await?;
    assert_eq!(
        reply["error"]["data"]["detail"]["reason"],
        "MissingCapability"
    );
    assert!(
        p.get("/observe/audit").await?["companion_devices"][0]["webauthnRegisteredAt"].is_null()
    );
    p.finish()
}

#[tokio::test]
async fn pairing_registration_is_single_use_across_ik_connections() -> Result<()> {
    let mut p = Process::start(None)?;
    let phone = p.phone().await?;
    let addr = p.addr("tailnetUrl")?;
    let register = "device.webauthn_register";
    for (i, cred) in ["first", "replacement"].iter().enumerate() {
        let mut client = phone.direct(addr, p.roots.clone(), 0).await?;
        let hello = client.hello(0).await?;
        assert_eq!(hello.device.webauthn_registered, i == 1);
        let params = registration(cred)?;
        let signed = phone.signed(&hello, register, params, cred, hello.server_time)?;
        let reply = client.rpc(cred, register, signed).await?;
        if i == 0 {
            assert_eq!(reply["result"], json!({}));
        } else {
            assert_eq!(
                reply["error"]["data"]["detail"]["reason"],
                "MissingCapability"
            );
        }
    }
    assert!(p.get("/observe/confirm-code").await?.is_null());
    let tree = p
        .post("/control/decision", json!({"kind":"worktree"}))
        .await?;
    let mut client = phone.direct(addr, p.roots.clone(), 0).await?;
    let hello = client.hello(0).await?;
    let method = "worktree.discard";
    let params = phone.signed(
        &hello,
        method,
        json!({"worktreeId":tree["worktreeId"],"snapshot":true}),
        "discard",
        hello.server_time,
    )?;
    let reply = client.rpc("discard", method, params).await?;
    assert_eq!(reply["error"]["data"]["code"], "CONFIRMATION_REQUIRED");
    let shown = p.get("/observe/confirm-code").await?;
    assert_eq!(shown["requestId"], "discard");
    assert!(shown["code"]
        .as_str()
        .is_some_and(|c| c.len() == 4 && c.bytes().all(|b| b.is_ascii_digit())));
    assert!(p.get("/observe/confirm-code").await? == shown);
    p.post("/control/device", json!({"allowTaskDispatch":false}))
        .await?;
    let mut refreshed = phone.direct(addr, p.roots.clone(), 0).await?;
    assert!(!refreshed.hello(0).await?.device.allow_task_dispatch);
    p.finish()
}

#[tokio::test]
async fn signed_dispatch_reaches_real_services() -> Result<()> {
    let mut p = Process::start(None)?;
    let phone = p.phone().await?;
    let status = p.get("/observe/status").await?;
    let project = &status["projectId"];
    let mut client = phone
        .direct(p.addr("tailnetUrl")?, p.roots.clone(), 0)
        .await?;
    let hello = client.hello(0).await?;
    let mut results = vec![];
    for (method, action, params) in [
        (
            "run.start",
            "run.start",
            json!({"projectId":project,"prompt":"demo raw ask","refs":[]}),
        ),
        (
            "orch.start",
            "run.dispatch",
            json!({"mode":"plan_only","projectId":project,"sessionId":null,"templateId":null,"prompt":"demo raw plan","refs":[],"maxBudgetTokens":100_000}),
        ),
    ] {
        let rid = arr_kernel::ids::new_id();
        let signed = phone.signed(
            &hello,
            method,
            params,
            &rid,
            arr_kernel::clock::now_utc_ms(),
        )?;
        let reply = client.rpc(&rid, method, signed).await?;
        let audit = p.get(&format!("/observe/audit?requestId={rid}")).await?;
        results.push((action, reply, audit["records"].clone()));
    }
    for (action, reply, records) in &results {
        assert!(reply["result"]["runId"].is_string(), "{results:?}");
        assert_eq!(records.as_array().unwrap().len(), 1);
        assert_eq!(records[0]["action"], *action);
        assert_eq!(records[0]["outcome"], "succeeded");
        assert_eq!(records[0]["webauthnUsed"], false);
    }
    p.finish()
}

#[tokio::test]
async fn loopback_contract_clock_real_desktop_and_read_only_audit() -> Result<()> {
    let p = Process::start(None)?;
    assert_eq!(p.ready["ready"], true);
    assert_eq!(p.ready["seed"], 37);
    assert_ne!(p.addr("controlUrl")?, p.addr("observeUrl")?);
    let certs = p.get("/observe/certs").await?;
    assert_eq!(certs, p.ready["certs"]);
    assert_eq!(
        STANDARD
            .decode(certs["tailnetSpki"].as_str().unwrap())?
            .len(),
        32
    );
    assert!(certs["relaySpki"].is_null());
    let status = p.get("/observe/status").await?;
    assert_eq!(status["rpId"], "preview.example.com");
    assert_eq!(
        status["allowedOrigins"],
        json!([
            "https://preview.example.com:8443",
            "https://preview.example.com:9443"
        ])
    );
    assert_eq!(status["pairingPending"], true);
    let baseline = p.get("/observe/audit").await?;
    assert_eq!(
        p.http("observeUrl", "GET", "/observe/missing", Value::Null)
            .await?
            .0,
        404
    );
    for (port, method, path, data) in [
        ("controlUrl", "GET", "/observe/audit", Value::Null),
        ("observeUrl", "POST", "/control/decision", json!({})),
        ("observeUrl", "GET", "/control/revoke", Value::Null),
        ("observeUrl", "GET", "/observe/status?bad=1", Value::Null),
        ("observeUrl", "GET", "/observe/audit?bad=1", Value::Null),
        ("controlUrl", "POST", "/observe/status", json!({})),
        (
            "controlUrl",
            "POST",
            "/control/decision",
            json!({"unexpected":true}),
        ),
        (
            "controlUrl",
            "POST",
            "/control/clock/advance",
            json!({"deltaMs":-1}),
        ),
        (
            "controlUrl",
            "POST",
            "/control/clock/advance",
            json!({"deltaMs":1.5}),
        ),
        (
            "controlUrl",
            "POST",
            "/control/clock/advance",
            json!({"deltaMs":9007199254740992u64}),
        ),
        (
            "controlUrl",
            "POST",
            "/control/relay",
            json!({"enabled":true,"relayUrl":"ws://192.0.2.1:80"}),
        ),
    ] {
        assert_eq!(p.http(port, method, path, data).await?.0, 400);
    }
    assert_eq!(baseline, p.get("/observe/audit").await?);
    let advanced = p
        .post("/control/clock/advance", json!({"deltaMs":120001}))
        .await?;
    assert!(advanced["nowMs"].as_i64() >= p.ready["pairingOffer"]["exp"].as_i64());
    assert_eq!(p.get("/observe/status").await?["pairingPending"], false);
    let pending = p.post("/control/decision", json!({})).await?;
    let decision = json!({"decisionId":pending["decisionId"]});
    let resolved = p.post("/control/decision", decision.clone()).await?;
    assert_eq!(
        p.http("controlUrl", "POST", "/control/decision", decision)
            .await?
            .0,
        400
    );
    let audit = p
        .get(&format!(
            "/observe/audit?requestId={}",
            resolved["requestId"].as_str().unwrap()
        ))
        .await?;
    assert_eq!(audit["decisions"][0]["state"], "resolved");
    assert_eq!(audit["records"][0]["outcome"], "succeeded");
    assert_eq!(audit["committedWrites"]["decisions"], 3);
    assert_eq!(
        p.get("/observe/audit?action=missing").await?["records"],
        json!([])
    );
    p.post(
        "/control/decision",
        json!({"kind":"pendingMerge","outOfScopeCount":51}),
    )
    .await?;
    let merged = p
        .post("/control/decision", json!({"kind":"merged"}))
        .await?;
    let audit = p.get("/observe/audit").await?;
    assert_eq!(audit["sandbox_merges"][0]["id"], merged["mergeId"]);
    assert_eq!(audit["sandbox_merges"][0]["state"], "applied");
    assert!(audit["counts"]["companion_outbox"].as_i64().unwrap() >= 3);
    p.finish()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn relay_reconnect_uses_wall_time_after_gateway_clock_advance() -> Result<()> {
    let relay = RelayProcess::start(None).await?;
    let mut p = Process::start(Some(relay.addr))?;
    let phone = p.phone().await?;
    let before = p.get("/observe/status").await?;
    assert_eq!(before["transport"]["relayConnected"], true);

    let advanced = p
        .post("/control/clock/advance", json!({"deltaMs":120001}))
        .await?;
    let now = advanced["nowMs"].as_i64().unwrap();
    assert!(now >= before["nowMs"].as_i64().unwrap() + 120_001);
    p.post("/control/relay", json!({"enabled":false})).await?;
    assert_eq!(
        p.get("/observe/status").await?["transport"]["relayConnected"],
        false
    );
    let enabled = p.post("/control/relay", json!({"enabled":true})).await?;
    assert_eq!(
        p.get("/observe/status").await?["transport"]["relayConnected"],
        true
    );

    let addr = Process::loopback_addr(&enabled["relayWssUrl"])?;
    let mut app = phone.relay_at(addr, p.roots.clone(), 0).await?;
    let hello = app.hello(0).await?;
    assert!(hello.features.relay);
    assert!(hello.server_time >= now);
    let status = p.get("/observe/status").await?;
    assert_eq!(status["sessions"][0]["id"], hello.session_id);
    assert_eq!(status["sessions"][0]["path"], "relay");
    p.finish()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn wss_real_relay_both_directions_faults_and_revocation() -> Result<()> {
    let relay = RelayProcess::start(None).await?;
    let mut p = Process::start(Some(relay.addr))?;
    let url = p.ready["relayWssUrl"].as_str().unwrap();
    assert!(url.starts_with("wss://127.0.0.1:"));
    let candidate = &p.ready["pairingOffer"]["candidates"][1];
    assert_eq!(candidate["proto"], "relay");
    let id = p.ready["pairingOffer"]["id"].as_str().unwrap().to_owned();
    ensure!(candidate["url"] == format!("{url}/v1/mailbox/{id}"));
    assert_eq!(p.get("/observe/relay").await?["connections"], 0);
    let phone = p.phone().await?;
    let addr = p.addr("tailnetUrl")?;
    let mut direct = phone.direct(addr, p.roots.clone(), 0).await?;
    let hello = direct.hello(0).await?;
    assert!(hello.features.relay && hello.device.require_webauthn_t2);
    p.post("/control/tailnet", json!({"mode":"blackhole"}))
        .await?;
    assert!(timeout(Duration::from_millis(180), direct.hello(0))
        .await
        .is_err());
    assert_eq!(
        p.get("/observe/status").await?["sessions"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    p.post("/control/tailnet", json!({"mode":"normal"})).await?;
    let mut fresh = phone.direct(addr, p.roots.clone(), 0).await?;
    fresh.hello(0).await?;
    p.post("/control/tailnet", json!({"mode":"close"})).await?;
    fresh.disconnected().await?;
    direct.disconnected().await?;
    let mut app = phone
        .relay_at(p.addr("relayWssUrl")?, p.roots.clone(), 0)
        .await?;
    assert!(app.hello(0).await?.features.relay);
    let stats = p.get("/observe/relay").await?;
    assert_eq!(stats["connections"], 2);
    assert_eq!(stats["forwardedFrames"], 4);
    let original_tag = assert_mailbox_tag(&stats, &id);
    for role in stats["byRole"].as_array().unwrap() {
        assert_eq!(role["connections"], 1);
        assert_eq!(role["forwardedFrames"], 2);
    }
    let reset = p.post("/control/relay/reset-counters", json!({})).await?;
    assert_eq!(p.get("/observe/relay").await?["connections"], 0);
    // An existing connection sends first in the new round, before any upgrade.
    assert!(app.hello(0).await?.features.relay);
    let continued = p.get("/observe/relay").await?;
    assert_eq!(continued["round"], reset["round"]);
    assert_eq!(continued["connections"], 0);
    let current_tag = assert_mailbox_tag(&continued, &id);
    assert_ne!(current_tag, original_tag);
    p.post("/control/relay", json!({"enabled":false})).await?;
    assert_eq!(
        p.get("/observe/status").await?["transport"]["relayConnected"],
        false
    );
    let next = p.post("/control/relay", json!({"enabled":true})).await?;
    assert!(next["relayWssUrl"].as_str().unwrap().starts_with("wss://"));
    let reconnected = p.get("/observe/relay").await?;
    assert_eq!(reconnected["round"], reset["round"]);
    assert_eq!(reconnected["connections"], 1);
    let new_tag = assert_mailbox_tag(&reconnected, &id);
    assert_ne!(new_tag, original_tag);
    assert_eq!(new_tag, current_tag);
    p.post("/control/tailnet", json!({"mode":"normal"})).await?;
    let mut client = phone.direct(addr, p.roots.clone(), 0).await?;
    let old = client.hello(0).await?.server_time;
    p.post("/control/clock/advance", json!({"deltaMs":120010}))
        .await?;
    assert!(client.hello(0).await?.server_time >= old + 120010);
    let start = Instant::now();
    p.post("/control/revoke", json!({"deviceId":phone.device_id}))
        .await?;
    assert_eq!(
        client.receive().await?["params"]["reason"],
        "DEVICE_REVOKED"
    );
    client.disconnected().await?;
    assert!(start.elapsed() < Duration::from_secs(1));
    let audit = p.get("/observe/audit").await?;
    assert_eq!(audit["companion_devices"][0]["revokeReason"], "desktop");
    assert_eq!(p.get("/observe/status").await?["sessions"], json!([]));
    p.post("/control/revoke", json!({"all":true})).await?;
    p.finish()
}
