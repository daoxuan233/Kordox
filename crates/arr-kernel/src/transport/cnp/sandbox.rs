use std::{collections::HashMap, path::Path, time::Duration};

use arr_cnp::{
    node::{
        CapsReportV3, DriverProbeResult, LiveProbeRequest, LiveProbeResult, RunEvent,
        SandboxReceipt, UnverifiedVerifyResult, VerifyJob, WireSandboxCaps, PROBE_LIVE, VERIFY_RUN,
    },
    rpc::{version_unsupported, SANDBOX_PROTOCOL_VERSION},
};
use arr_kernel_api::{
    sandbox::{FsStrength, NetEnforce, NetNeed, SandboxCaps},
    verify::VerifyProfileSpec,
};
use serde::Deserialize;
use serde_json::Value;

use super::{capability_report, grant, wire, AppError, CapabilityReport, CnpTransport, Session};
use crate::storage::{
    repo::spans::{RemoteSandboxTicket, SessionBinding},
    Storage,
};

pub async fn verify_remote_receipt(
    storage: &Storage,
    ticket: &RemoteSandboxTicket,
    pubkey: &str,
    receipt: Option<&SandboxReceipt>,
) -> Result<(), AppError> {
    let receipt = receipt.ok_or_else(crate::runner::denied)?;
    let request = ticket.request();
    let ids = if ticket.verifier {
        receipt.span_id.is_none() && receipt.verify_job_id.as_deref() == Some(&ticket.job_id)
    } else {
        receipt.verify_job_id.is_none() && receipt.span_id.as_deref() == Some(&ticket.job_id)
    };
    let fs: FsStrength = wire::parse(Value::String(receipt.fs.clone()))?;
    let net: NetEnforce = wire::parse(Value::String(receipt.net.clone()))?;
    let min_fs: FsStrength = wire::parse(Value::String(request.min_fs.clone()))?;
    let net_need: NetNeed = wire::parse(wire::value(&request.net_need)?)?;
    if !ids
        || receipt.node_id != ticket.node_id
        || arr_cnp::crypto::fingerprint(pubkey)? != ticket.node_id
        || receipt.attempt != request.attempt
        || receipt.nonce != request.nonce
        || receipt.policy_sha256 != request.policy_sha256
        || fs != ticket.fs
        || receipt.isolation_strength.as_deref() != Some(receipt.fs.as_str())
        || fs < min_fs.max(FsStrength::Standard)
        || net != ticket.net
        || net != net_need.required()
        || receipt.profile_sha256.len() != 64
        || !receipt
            .profile_sha256
            .bytes()
            .all(|b| b.is_ascii_hexdigit())
    {
        return Err(crate::runner::denied());
    }
    arr_cnp::crypto::verify(pubkey, &receipt.signing_bytes()?, &receipt.signature)?;
    storage.consume_remote_sandbox(ticket).await
}

impl crate::runs::RemoteSandboxCaps for CnpTransport {
    fn caps(&self, device: &str) -> Option<SandboxCaps> {
        self.cached_sandbox_caps(device)
    }
}

impl crate::runs::RemoteSandboxCaps for crate::transport::LanNodeTransport {
    fn caps(&self, device: &str) -> Option<SandboxCaps> {
        self.0.caps(device)
    }
}

impl crate::runs::RemoteSandboxCaps for crate::transport::SshTransport {
    fn caps(&self, device: &str) -> Option<SandboxCaps> {
        self.0.caps(device)
    }
}

impl crate::transport::LanNodeTransport {
    pub async fn dispatch_verifier(
        &self,
        ticket: &RemoteSandboxTicket,
        harvest: &str,
        profile: Value,
        check: String,
        checkout: &Path,
    ) -> Result<Vec<arr_cnp::node::VerifyCheckResult>, AppError> {
        let transport = &self.0;
        let device = transport.device(&ticket.node_id).await?;
        let pubkey = device.pubkey.as_deref().ok_or_else(crate::runner::denied)?;
        if !ticket.verifier || arr_cnp::crypto::fingerprint(pubkey)? != ticket.node_id {
            return Err(crate::runner::denied());
        }
        let mut session = transport.session(&device).await?;
        if session.protocol() != SANDBOX_PROTOCOL_VERSION {
            return Err(version_unsupported());
        }
        let stage = tempfile::tempdir_in(&transport.root)
            .map_err(super::io_error("Could not stage verifier input"))?;
        let base = super::prepare_bundle(&transport.git(), checkout, stage.path(), None).await?;
        if base != harvest {
            return Err(crate::runner::denied());
        }
        let bundle = stage.path().join("input.bundle");
        let manifest = super::bundle_manifest(&bundle, &ticket.job_id, &base).await?;
        super::send_bundle(&mut session, &bundle, &manifest).await?;
        let job = VerifyJob {
            verify_job_id: ticket.job_id.clone(),
            profile,
            harvest_sha256: base,
            checks: vec![check],
            sandbox: ticket.request().clone(),
        };
        transport.storage.admit_remote_verifier(ticket).await?;
        let result = async {
            let reply = verify_run(&mut session, job).await?;
            verify_remote_receipt(&transport.storage, ticket, pubkey, Some(&reply.receipt)).await?;
            Ok(reply.checks)
        }
        .await;
        if result.is_err() {
            transport.storage.reject_remote_sandbox(ticket).await?;
        }
        result
    }
}

pub fn decode_sandbox_caps(caps: WireSandboxCaps) -> Result<SandboxCaps, AppError> {
    wire::parse(wire::value(caps)?)
}

pub fn encode_sandbox_caps(caps: SandboxCaps) -> Result<WireSandboxCaps, AppError> {
    wire::parse(wire::value(caps)?)
}

pub fn decode_run_event(protocol: &str, mut params: Value) -> Result<RunEvent, AppError> {
    if protocol != SANDBOX_PROTOCOL_VERSION {
        // Do not even decode evidence on legacy sessions: it is not authoritative
        // and a legacy peer may send a shape unknown to this controller.
        if let Some(events) = params.get_mut("events").and_then(Value::as_array_mut) {
            for event in events.iter_mut().filter_map(Value::as_object_mut) {
                if event.get("kind").and_then(Value::as_str) == Some("error") {
                    event.remove("provider");
                }
            }
        }
    }
    wire::parse(params)
}

/// Explicit client call. Decoding this reply does not validate the sandbox
/// receipt; the admission/receipt lifecycle must do so before using any result.
pub async fn verify_run(
    session: &mut Session,
    job: VerifyJob,
) -> Result<UnverifiedVerifyResult, AppError> {
    if session.protocol() != SANDBOX_PROTOCOL_VERSION {
        return Err(version_unsupported());
    }
    let profile =
        VerifyProfileSpec::deserialize(&job.profile).map_err(|_| wire::protocol_error())?;
    // The node runs checks sequentially. Leave time for checkout, sandbox
    // setup, and cleanup before the signed reply can be sent.
    const CHECK_HEADROOM: Duration = Duration::from_secs(30);
    let mut limit = Duration::ZERO;
    for id in &job.checks {
        let check = profile
            .checks
            .iter()
            .find(|check| &check.id == id)
            .ok_or_else(wire::protocol_error)?;
        let secs = check.timeout_secs.unwrap_or(profile.defaults.timeout_secs);
        limit = limit.saturating_add(Duration::from_secs(u64::from(secs)) + CHECK_HEADROOM);
    }
    session
        .call_with_timeout(VERIFY_RUN, job, limit.max(wire::REQUEST_LIMIT))
        .await
}

pub async fn probe_live(
    session: &mut Session,
    request: LiveProbeRequest,
) -> Result<LiveProbeResult, AppError> {
    if session.protocol() != SANDBOX_PROTOCOL_VERSION {
        return Err(wire::protocol_error());
    }
    session.call(PROBE_LIVE, request).await
}

pub(super) struct RemoteCaps {
    sandbox: SandboxCaps,
    accounts: HashMap<(String, String, String), String>,
}

impl CnpTransport {
    pub(in crate::transport) async fn refresh_probe(
        &self,
        session: &mut Session,
        device_id: &str,
        peer_id: &str,
    ) -> Result<Vec<DriverProbeResult>, AppError> {
        grant(session).await?;
        let CapsReportV3 {
            drivers,
            sandbox,
            account_labels,
            ..
        } = match capability_report(session, peer_id).await? {
            CapabilityReport::Sandbox(report) => report,
            CapabilityReport::Legacy(drivers) => {
                if let Ok(mut cache) = self.sandbox_caps.write() {
                    cache.remove(device_id);
                }
                return Ok(drivers);
            }
        };
        let sandbox = decode_sandbox_caps(sandbox)?;
        let data = self.root.parent().ok_or_else(wire::protocol_error)?;
        let mut accounts = HashMap::new();
        for account in account_labels {
            if account.alias.is_empty()
                || !drivers.iter().any(|driver| {
                    driver.driver_id == account.driver_id
                        && driver.providers.contains(&account.provider)
                })
            {
                return Err(wire::protocol_error());
            }
            let digest =
                SessionBinding::node_quota_scope(data, &account.provider, Some(&account.label.0))?;
            if accounts
                .insert((account.driver_id, account.alias, account.provider), digest)
                .is_some()
            {
                return Err(wire::protocol_error());
            }
        }
        if let Ok(mut cache) = self.sandbox_caps.write() {
            cache.insert(device_id.into(), RemoteCaps { sandbox, accounts });
        }
        Ok(drivers)
    }

    pub(super) fn cached_sandbox_caps(&self, device: &str) -> Option<SandboxCaps> {
        self.sandbox_caps
            .read()
            .ok()?
            .get(device)
            .map(|caps| caps.sandbox)
    }

    pub(super) fn cached_node_quota_scope(
        &self,
        device: &str,
        driver: &str,
        alias: &str,
        provider: &str,
    ) -> Option<String> {
        self.sandbox_caps
            .read()
            .ok()?
            .get(device)?
            .accounts
            .get(&(driver.into(), alias.into(), provider.into()))
            .cloned()
    }

    pub(super) async fn probe_live(
        &self,
        device: &str,
        request: LiveProbeRequest,
    ) -> Result<LiveProbeResult, AppError> {
        let device = self.device(device).await?;
        let mut session = self.session(&device).await?;
        grant(&mut session).await?;
        probe_live(&mut session, request).await
    }
}

#[cfg(test)]
#[tokio::test]
async fn ssh_stdio_proxy_ticket_is_node_scoped() -> Result<(), Box<dyn std::error::Error>> {
    use crate::{paths::AppPaths, runs::RemoteSandboxCaps, transport::TransportRegistry};
    use arr_cnp::{
        node::{
            RunStart, RunStartV3, WriteScope, CAPS_REPORT, CONSENT_DESCRIBE, CONSENT_GRANT,
            JOB_CREATE,
        },
        rpc::CnpRequest,
        types::Effort,
    };
    use arr_kernel_api::sandbox::SandboxKind;
    use serde_json::json;

    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let db = Storage::init(&AppPaths {
        data_dir: root.into(),
        db_path: root.join("test.db"),
        log_dir: root.join("logs"),
        config_dir: root.join("config"),
        aliases_path: root.join("aliases.json"),
        temp_dir: root.join("temp"),
        sandbox_work_dir: root.join("work"),
    })?;
    let (runners, ssh, lan) = TransportRegistry::default().with_devices(db, root)?;
    let caps = SandboxCaps {
        kind: SandboxKind::Seatbelt,
        fs: FsStrength::Standard,
        net: NetEnforce::ProxyOnly,
        local_sockets: false,
        landlock_abi: None,
        userns: false,
        probe_version: 3,
    };
    let (client, peer) = tokio::io::duplex(8192);
    let (read, write) = tokio::io::split(client);
    let mut session = Session::new(wire::Wire::new(read, write));
    session.set_stdio_protocol(SANDBOX_PROTOCOL_VERSION);
    let (read, write) = tokio::io::split(peer);
    let mut peer = wire::Wire::new(read, write);
    let consent = json!({"pathLookup":true,"envNames":[],"directories":[],"granted":true});
    let report = json!({"deviceId":"node","drivers":[],"sandbox":encode_sandbox_caps(caps)?});
    let (observed, served) =
        tokio::join!(ssh.0.refresh_probe(&mut session, "node", "node"), async {
            for (method, reply) in [
                (CONSENT_DESCRIBE, consent.clone()),
                (CONSENT_GRANT, consent),
                (CAPS_REPORT, report),
            ] {
                let req: CnpRequest = peer.reader.required().await?;
                assert_eq!(req.method, method);
                peer.writer.response(req.id, Ok(reply)).await?;
            }
            Ok::<_, AppError>(())
        });
    served?;
    observed?;
    assert_eq!(lan.caps("node"), None);
    assert_eq!(ssh.caps("other"), None);
    let reported = runners
        .get("ssh")?
        .cached_sandbox_caps("node")
        .ok_or("no report")?;
    assert_eq!(reported, caps);
    assert_eq!(ssh.caps("node"), Some(reported));
    let net = NetNeed::Proxy {
        allow_hosts: vec!["api.example".into()],
    };
    let ticket = RemoteSandboxTicket::run("node", "span", reported, net.clone())?;
    let start = RunStart {
        span_id: "span".into(),
        driver_id: "fixture".into(),
        model: "fixture".into(),
        effort: Effort::Low,
        prompt: String::new(),
        write_scope: WriteScope::ReadOnly,
        allowed_paths: None,
        workspace_ref: None,
    };
    let (sent, received) = tokio::join!(
        super::start_run(&mut session, start, Some(ticket.request().clone())),
        async {
            let req: CnpRequest = peer.reader.required().await?;
            assert_eq!(req.method, JOB_CREATE);
            let job: RunStartV3 = wire::parse(req.params)?;
            let request = job.sandbox.ok_or_else(crate::runner::denied)?;
            assert_eq!(request.attempt, job.span_id);
            assert_eq!(wire::value(&request)?, wire::value(ticket.request())?);
            assert_eq!(request.policy_digest()?, request.policy_sha256);
            assert_eq!(wire::value(request.net_need)?, wire::value(net)?);
            peer.writer
                .response(
                    req.id,
                    Ok(json!({"spanId":"span","state":"running","error":null})),
                )
                .await
        }
    );
    received?;
    sent?;
    Ok(())
}
