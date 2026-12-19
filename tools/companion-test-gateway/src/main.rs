#![forbid(unsafe_code)]

mod fixtures;
mod http;
mod observe;
mod scenario;

use std::{
    io::{self, BufRead, Write},
    net::SocketAddr,
    path::PathBuf,
    time::Duration,
};

use anyhow::{anyhow, bail, ensure, Result};
use arr_kernel::companion::{admin, pairing, session::RpConfig};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine as _};
use companion_test_gateway::{
    fixture_ip, fixture_relay, paths, tls, Gateway, DEFAULT_ORIGIN, DEFAULT_RP,
};
use rustls::{pki_types::CertificateDer, RootCertStore};
use serde_json::json;
use tokio::{net::TcpListener, sync::mpsc};
use tokio_tungstenite::tungstenite::http::StatusCode;

use http::Port;
use scenario::Scenario;

const HELP: &str = r#"Usage: test_gateway [--listen ADDR] [--relay-url URL] [--seed N] [--fixtures DIR]
                    [--tls | --wss] [--rp-id <ID>] [--allowed-origin <ORIGIN>]...
Default listener: 127.0.0.1:0. Only loopback and RFC 5737 addresses are accepted.
--rp-id defaults to pwa-preview.example.com. --allowed-origin is repeatable;
default https://pwa-preview.example.com. Include the HTTPS port if nonstandard.
Use a disposable fixture directory. Supply tailnet.cert.der and tailnet.key.der
for WSS or generate an ephemeral ECDSA P-256 identity with --tls (alias --wss).
--relay-url ws://127.0.0.1:PORT enables TLS automatically. Both relay roles
forward to the real upstream; only a loopback WSS endpoint is advertised.
Optional relay.cert.der + relay.key.der replace the generated proxy identity;
relay-ca.der trusts the fixture CA for a WSS upstream.
Pins are SHA-256 of DER SPKI, standard base64, for Chromium
--ignore-certificate-errors-spki-list. Unused pins and relayWssUrl are null.

First stdout line (JSON):
{"ready":true,"tailnetUrl":"wss://127.0.0.1:PORT/ccp","seed":N,"pairingOffer":{"v":1,"id":string,"psk":string,"exp":ms,"candidates":[{"proto":"wss"|"relay","url":string}]},"controlUrl":"http://127.0.0.1:PORT","observeUrl":"http://127.0.0.1:PORT","relayWssUrl":"wss://127.0.0.1:PORT","certs":{"tailnetSpki":string|null,"relaySpki":string|null}}
Without TLS tailnetUrl uses ws://. pairingOffer is a one-use QR payload.
Do not log it. Compare the SAS on stderr with the phone and enter the matching
six digits on stdin. Keep stdin open; EOF shuts down the gateway.

Independent loopback HTTP/1.1 ports (no Origin). JSON errors: {"error":string}.
Invalid requests return 400; unknown GET /observe/... routes return 404.
controlUrl (POST JSON only):
POST /control/revoke {"deviceId":string} or {"all":true} -> {"ok":true}
POST /control/device {"allowTaskDispatch":bool,"deviceId"?:string} -> {"ok":true,"deviceId":string,"allowTaskDispatch":bool}
POST /control/decision {"kind":"worktree"} -> {"ok":true,"projectId":string,"runId":string,"worktreeId":string,"state":"worktree"}
POST /control/decision {"kind":"interruptedApplying"|"interrupted_applying"} -> {"ok":true,"projectId":string,"runId":string,"taskCardId":string,"mergeId":string,"interruptedMergeId":string,"state":"interrupted_applying"}
POST /control/decision {"kind":"budgetWarn"|"budgetExceeded"} -> {"ok":true,"projectId":string,"runId":string,"state":kind,"consumedTokens":N,"maxTokens":N,"decisionId"?:string,"rev"?:N}
POST /control/decision {} or {"kind":"decision"} -> {"ok":true,"projectId":string,"runId":string,"decisionId":string,"state":"pending","rev":0}
POST /control/decision {"decisionId":string,"choice"?:"stop","rev"?:N} -> {"ok":true,"decisionId":string,"runId":string,"requestId":string,"state":"resolved"}
POST /control/decision {"kind":"pendingMerge"|"merged","outOfScopeCount"?:0..256 (pendingMerge only)} -> {"ok":true,"projectId":string,"runId":string,"taskCardId":string,"state":kind,"mergeId"?:string}
POST /control/tailnet {"mode":"normal"|"blackhole"|"close"} -> {"ok":true,"mode":string}
POST /control/relay {"enabled":bool,"relayUrl"?:string} -> {"ok":true,"enabled":bool,"relayWssUrl":string|null,"certs":{tailnetSpki,relaySpki}}
POST /control/relay/reset-counters {} -> {"ok":true,"round":N}
POST /control/clock/advance {"deltaMs":nonnegative safe integer} -> {"ok":true,"nowMs":N}
Advances only the gateway clock for sessions, nonces, challenges, pairing, outbox,
settings and merge windows. Signed session ts must stay within +/-120s of nowMs.
Relay::start uses system_clock() so role proofs stay aligned with the real relay
and browser (+/-1 min), regardless of the gateway clock offset.

observeUrl (read-only GET, no body):
GET /observe/certs -> {"tailnetSpki":string|null,"relaySpki":string|null}
GET /observe/confirm-code -> {"code":string,"requestId":string,"createdAtMs":N} | null
GET /observe/relay -> {"round":N,"connections":N,"forwardedFrames":N,"byMailboxHash":[{"mailboxHash":string,"connections":N,"forwardedFrames":N}],"byRole":[{"round":N,"role":"gw"|"app","mailboxHash":string,"connections":N,"forwardedFrames":N}]}
Connections count upstream upgrades; forwardedFrames counts matched binary messages
once per direction. byMailboxHash and byRole use the same per-round random-keyed HMAC
of the raw mailbox ID (SHA-256, hex). Neither exposes the ID or its unkeyed SHA-256.
GET /observe/audit[?requestId=...&action=...] -> {"counts":{approval_audit,decisions,sandbox_merges,orchestration_runs,companion_devices,project_worktrees,companion_outbox},"committedWrites":{table:N},"records":[{seq,requestId,action,targetId,outcome,code,reason,tier,actorDeviceId,channel,webauthnUsed,occurredAt}],"branches":{reasonOrCode:N},"decisions":[...],"sandbox_merges":[...],"orchestration_runs":[...],"companion_devices":[...]}
Filters select audit and related rows. "businessWrites":N counts filtered
committed decision, merge, rollback, dispatch and discard receipts.
Counts and committedWrites (individual SQL row changes) are global;
only recorded reasons/codes are reported, not inferred nonce classifications.
GET /observe/status -> {"nowMs":N,"status":{gatewayEnabled,tailnetWssEnabled,relayEnabled,relayUrl,sessionCount,pendingCount,...},"sessions":[{id,deviceId,path,createdAt,lastRequestAt}],"transport":{udpPort,dtlsFp,relayConnected},"rpId":string,"allowedOrigins":[string],"pairingPending":bool,"projectId":string}"#;

struct Args {
    bind: SocketAddr,
    relay: Option<url::Url>,
    seed: u64,
    tls: bool,
    rp_id: String,
    origins: Vec<String>,
    fixtures: Option<PathBuf>,
}

fn parse(mut args: impl Iterator<Item = std::ffi::OsString>) -> Result<Option<Args>> {
    let mut opts = Args {
        bind: SocketAddr::from(([127, 0, 0, 1], 0)),
        relay: None,
        seed: 1,
        tls: false,
        rp_id: DEFAULT_RP.into(),
        origins: vec![],
        fixtures: None,
    };
    while let Some(flag) = args.next() {
        if flag == "--help" || flag == "-h" {
            return Ok(None);
        }
        if flag == "--tls" || flag == "--wss" {
            opts.tls = true;
            continue;
        }
        let value = args.next().ok_or_else(|| anyhow!("missing option value"))?;
        let string = || {
            value
                .to_str()
                .ok_or_else(|| anyhow!("invalid option value"))
        };
        match flag.to_str() {
            Some("--listen") => {
                opts.bind = string()?
                    .parse()
                    .map_err(|_| anyhow!("invalid listen address"))?;
                ensure!(
                    fixture_ip(opts.bind.ip()),
                    "listener must use loopback or RFC 5737"
                );
            }
            Some("--rp-id") => {
                let id = string()?;
                ensure!(
                    !id.is_empty()
                        && id
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-'),
                    "invalid RP ID"
                );
                opts.rp_id = id.to_owned();
            }
            Some("--allowed-origin") => {
                let origin = url::Url::parse(string()?).map_err(|_| anyhow!("invalid origin"))?;
                ensure!(
                    origin.scheme() == "https"
                        && origin.username().is_empty()
                        && origin.password().is_none()
                        && origin.query().is_none()
                        && origin.fragment().is_none()
                        && origin.path() == "/",
                    "expected an HTTPS origin"
                );
                opts.origins.push(origin.origin().ascii_serialization());
            }
            Some("--relay-url") => opts.relay = Some(fixture_relay(string()?)?),
            Some("--seed") => opts.seed = string()?.parse().map_err(|_| anyhow!("invalid seed"))?,
            Some("--fixtures") => opts.fixtures = Some(PathBuf::from(value)),
            _ => bail!("unknown option (see --help)"),
        }
    }
    if opts.origins.is_empty() {
        opts.origins.push(DEFAULT_ORIGIN.into());
    }
    Ok(Some(opts))
}

#[tokio::main]
async fn main() -> Result<()> {
    let Some(args) = parse(std::env::args_os().skip(1))? else {
        println!("{HELP}");
        return Ok(());
    };
    let temp = tempfile::tempdir()?;
    let dir = args.fixtures.as_deref().unwrap_or_else(|| temp.path());
    std::fs::create_dir_all(dir)?;
    let data = std::path::absolute(dir)?;
    let mut paths = paths(&data);
    // The sandbox deliberately rejects work directories under the OS temp root.
    let work = tempfile::tempdir_in(
        std::env::current_exe()?
            .parent()
            .ok_or_else(|| anyhow!("missing executable directory"))?,
    )?;
    paths.sandbox_work_dir = work.path().to_path_buf();
    let identity = tls::load(&data, "tailnet", args.tls || args.relay.is_some())?;
    let trust = data.join("relay-ca.der");
    let roots = if trust.is_file() {
        let mut roots = RootCertStore::empty();
        roots.add(CertificateDer::from(std::fs::read(trust)?))?;
        Some(roots)
    } else {
        None
    };
    let rp = RpConfig {
        rp_id: args.rp_id.clone(),
        allowed_origins: args.origins.clone(),
    };
    let gateway = Gateway::start_with_options(
        &paths,
        args.bind,
        identity.as_ref().map(|i| i.server.clone()),
        roots.clone(),
        rp,
    )
    .await?;
    let bound = gateway
        .transport
        .tailnet_addr()
        .await
        .ok_or_else(|| anyhow!("listener is unavailable"))?;
    let scheme = if identity.is_some() { "wss" } else { "ws" };
    let tailnet = format!("{scheme}://{bound}/ccp");
    admin::gateway_set(&gateway.db, true, true, false, None, (gateway.clock)()).await?;
    let mut scene = Scenario::new(
        gateway,
        paths,
        identity.map(|i| i.spki),
        roots,
        args.rp_id,
        args.origins,
    )
    .await?;
    scene.relay(args.relay.is_some(), args.relay).await?;

    let pending = pairing::begin(
        scene.gateway.db.clone(),
        &scene.paths.data_dir,
        scene.gateway.clock.clone(),
    )
    .await?;
    let id = pending.id().to_owned();
    let mut candidates = vec![json!({"proto":"wss","url":tailnet})];
    if let Some(url) = scene.relay_url() {
        candidates.push(json!({"proto":"relay","url":format!("{url}/v1/mailbox/{id}")}));
    }
    let offer = json!({"v":1,"id":id,"psk":B64.encode(pending.qr_psk()),"exp":pending.expires_at,"candidates":candidates});
    scene.pairing = Some((id.clone(), pending.expires_at));
    scene.gateway.sink.register_pairing(pending).await?;

    let control = TcpListener::bind("127.0.0.1:0").await?;
    let observe = TcpListener::bind("127.0.0.1:0").await?;
    let control_url = format!("http://{}", control.local_addr()?);
    let observe_url = format!("http://{}", observe.local_addr()?);
    let (tx, mut requests) = mpsc::channel(32);
    let controls = tokio::spawn(http::listen(control, Port::Control, tx.clone()));
    let observations = tokio::spawn(http::listen(observe, Port::Observe, tx));
    println!(
        "{}",
        json!({"ready":true,"tailnetUrl":tailnet,"seed":args.seed,"pairingOffer":offer,
        "controlUrl":control_url,"observeUrl":observe_url,"relayWssUrl":scene.relay_url(),"certs":scene.certs()})
    );
    io::stdout().flush()?;
    drop(offer);

    let (input, mut lines) = mpsc::channel(1);
    std::thread::Builder::new()
        .name("fixture-stdin".into())
        .spawn(move || {
            for line in io::stdin().lock().lines().map_while(Result::ok) {
                if input.blocking_send(line).is_err() {
                    break;
                }
            }
        })?;

    let mut tick = tokio::time::interval(Duration::from_millis(50));
    let mut shown = false;
    loop {
        tokio::select! {
            _ = tick.tick(), if scene.pairing.is_some() => {
                scene.expire().await?;
                if !shown {
                    if let Some(sas) = scene.gateway.sink.pairing_sas(&id).await {
                        eprintln!("Pairing SAS: {sas}");
                        shown = true;
                    }
                }
            }
            Some(req) = requests.recv() => {
                let result = match req.port {
                    Port::Control => scene.control(req.uri.path(), &req.body).await.map(Some),
                    Port::Observe => scene.observe(&req.uri).await,
                };
                let response = match result {
                    Ok(Some(body)) => (StatusCode::OK, body),
                    Ok(None) => (StatusCode::NOT_FOUND, json!({"error":"unknown observation"})),
                    Err(_) => (StatusCode::BAD_REQUEST, json!({"error":"request rejected"})),
                };
                let _ = req.response.send(response);
            }
            line = lines.recv() => {
                let Some(line) = line else { break };
                scene.expire().await?;
                if scene.pairing.is_some() && shown {
                    let matches = scene.gateway.sink.pairing_sas(&id).await.as_deref() == Some(line.trim());
                    let result = scene.gateway.sink.confirm_pairing(&id, matches).await;
                    scene.pairing = None;
                    if matches {
                        let confirmed = result?;
                        scene.project.provision(&scene.gateway, &confirmed.device_id).await?;
                        scene.refresh().await?;
                    } else {
                        eprintln!("Pairing rejected");
                    }
                }
            }
        }
    }
    drop(requests);
    controls.await?;
    observations.await?;
    scene.gateway.stop().await
}

#[test]
fn rp_options_replace_defaults_and_preserve_ports() -> Result<()> {
    let defaults = parse(std::iter::empty())?.unwrap();
    assert_eq!(defaults.rp_id, DEFAULT_RP);
    assert_eq!(defaults.origins, [DEFAULT_ORIGIN]);
    let args = parse(
        [
            "--wss",
            "--rp-id",
            "preview.example.com",
            "--allowed-origin",
            "https://preview.example.com:8443",
            "--allowed-origin",
            "https://preview.example.com:9443",
        ]
        .into_iter()
        .map(Into::into),
    )?
    .unwrap();
    assert!(args.tls);
    assert_eq!(args.rp_id, "preview.example.com");
    assert_eq!(
        args.origins,
        [
            "https://preview.example.com:8443",
            "https://preview.example.com:9443"
        ]
    );
    assert!(parse(
        ["--allowed-origin", "https://preview.example.com/path"]
            .into_iter()
            .map(Into::into)
    )
    .is_err());
    Ok(())
}
