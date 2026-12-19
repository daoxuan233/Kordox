#![forbid(unsafe_code)]
#![deny(clippy::unwrap_used, clippy::expect_used)]

#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

use arr_kernel::{
    aliases::model::AliasConfig,
    approval::guard::{desktop_owner, Action},
    ids::new_id,
    ipc::dto::{
        Effort, ExeCaps, ExecutionSeat, NetworkEnforcement, NetworkLevel, Role, RunTarget,
        SeatNetworkSetReq, SeatNetworkView, SeatRef, SpanState,
    },
    policy::PolicyEngine,
    runner::{
        contract::{
            AbortReason, AgentEventStream, AgentInvokeRequest, ExecutionHandle, RunProfile,
            Transport,
        },
        local_with_exec,
    },
    runs::{RunService, StepSpawn},
    storage::{
        repo::{
            devices::{DeviceEndpoint, DeviceRecord, SshMode},
            spans::RemoteSandboxTicket,
        },
        Storage,
    },
};
use arr_kernel_api::{
    exec::SpawnSpec, sandbox::*, ActorContext, AppError, ConfirmGate, ConfirmReason, ErrorCode,
    Tier,
};
use arr_types::catalog::pinned_network;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::{mpsc, Arc};
use support::{Lab, Result as Test};

fn seat() -> ExecutionSeat {
    ExecutionSeat {
        executable_id: "claude".into(),
        alias_id: "opus".into(),
        device_id: "local".into(),
        effort: Effort::High,
    }
}

fn change(level: NetworkLevel, hosts: &[&str]) -> SeatNetworkSetReq {
    SeatNetworkSetReq {
        request_id: new_id(),
        seat: seat().reference(),
        level,
        hosts: hosts.iter().copied().map(String::from).collect(),
        confirm: None,
    }
}

fn err_of<T>(res: Result<T, AppError>) -> Test<AppError> {
    match res {
        Ok(_) => Err("expected error".into()),
        Err(err) => Ok(err),
    }
}

async fn challenge(db: &Storage, req: &SeatNetworkSetReq, tier: Tier) -> Test<ConfirmGate> {
    let err = err_of(db.seat_network_set(desktop_owner(), req.clone()).await)?;
    assert_eq!(err.code, ErrorCode::ConfirmationRequired);
    let detail = err.detail.ok_or("no challenge")?;
    assert_eq!(detail["tier"], json!(tier));
    assert_eq!(detail["reason"], "network_access");
    Ok(serde_json::from_value(detail)?)
}

async fn set(db: &Storage, mut req: SeatNetworkSetReq) -> Test<SeatNetworkView> {
    let tier = match req.level {
        NetworkLevel::Off | NetworkLevel::Api => Tier::T1,
        NetworkLevel::Allowlist => Tier::T2,
        NetworkLevel::Open => Tier::T3,
    };
    if tier > Tier::T1 {
        req.confirm = Some(challenge(db, &req, tier).await?);
    }
    Ok(db.seat_network_set(desktop_owner(), req).await?)
}

#[tokio::test]
async fn network_grants_are_canonical_seat_scoped_persistent_and_revocable() -> Test {
    let lab = Lab::new()?;
    let db = &lab.db;
    let owner = seat();
    let initial = db.seat_network_get(owner.reference()).await?;
    assert_eq!(
        json!(initial),
        json!({"level":"api","hosts":[],"enforcement":"none"})
    );
    let mut req = change(
        NetworkLevel::Allowlist,
        &["Z.Example. ", "a.example", "A.EXAMPLE"],
    );
    req.confirm = Some(challenge(db, &req, Tier::T2).await?);
    assert_eq!(db.seat_network_get(owner.reference()).await?, initial);
    for field in ["hosts", "device", "alias", "driver", "level", "request"] {
        let mut other = req.clone();
        match field {
            "hosts" => other.hosts.push("different.example".into()),
            "device" => other.seat.device_id = "worker".into(),
            "alias" => other.seat.alias_id = "fable".into(),
            "driver" => other.seat.executable_id = "agy".into(),
            "level" => {
                other.level = NetworkLevel::Open;
                other.hosts.clear();
            }
            _ => other.request_id = new_id(),
        }
        assert_eq!(
            err_of(db.seat_network_set(desktop_owner(), other).await)?.code,
            ErrorCode::ConfirmDigestMismatch,
            "{field}"
        );
    }
    req.hosts = vec!["a.example".into(), "z.example".into()];
    let saved = db.seat_network_set(desktop_owner(), req.clone()).await?;
    assert_eq!(saved.hosts, req.hosts);
    let seq = saved.grant_audit_seq.ok_or("missing grant")?;
    let reopened = Storage::init(&lab.paths)?;
    assert_eq!(reopened.seat_network_get(owner.reference()).await?, saved);
    assert_eq!(
        reopened
            .seat_grant(
                &ExecutionSeat {
                    effort: Effort::Max,
                    ..seat()
                },
                ConfirmReason::NetworkAccess
            )
            .await?,
        Some(seq)
    );
    assert_eq!(
        db.seat_grant(&owner, ConfirmReason::UnsandboxedWrite)
            .await?,
        None
    );
    let other = SeatRef {
        device_id: "other".into(),
        ..owner.reference()
    };
    assert_eq!(db.seat_network_get(other).await?, initial);
    let mut pending = change(NetworkLevel::Open, &[]);
    pending.confirm = Some(challenge(db, &pending, Tier::T3).await?);
    db.revoke_seat(owner.clone()).await?;
    assert_eq!(db.seat_network_get(owner.reference()).await?, initial);
    assert_eq!(
        err_of(db.seat_network_set(desktop_owner(), req).await)?.code,
        ErrorCode::IdempotencyConflict
    );
    assert_eq!(
        err_of(db.seat_network_set(desktop_owner(), pending).await)?.code,
        ErrorCode::ConfirmDigestMismatch
    );
    let open = set(db, change(NetworkLevel::Open, &[])).await?;
    assert!(open.grant_audit_seq.is_some_and(|n| n > seq));
    assert_eq!(open, db.seat_network_get(owner.reference()).await?);
    let off = set(db, change(NetworkLevel::Off, &[])).await?;
    assert!(off.grant_audit_seq.is_none());
    db.revoke_seat(owner.clone()).await?;
    assert_eq!(db.seat_network_get(owner.reference()).await?, off);
    assert_eq!(set(db, change(NetworkLevel::Api, &[])).await?, initial);
    let tiers: String = lab.sql.query_row(
        "SELECT group_concat(tier, ',' ORDER BY seq) FROM approval_audit
         WHERE action='seat.network_access' AND outcome='succeeded' AND target_id=?1",
        [owner.scope_key()],
        |r| r.get(0),
    )?;
    assert_eq!(tiers, "t2,t3,t1,t1");
    assert!(db
        .verify_approval_audit_chain()
        .await?
        .first_broken_seq
        .is_none());
    Ok(())
}

#[tokio::test]
async fn malformed_rules_and_settings_never_become_grants() -> Test {
    let lab = Lab::new()?;
    let db = &lab.db;
    for host in [
        "",
        "*",
        "*.example",
        ".example",
        OPEN_PROXY_RULE,
        "x:443",
        "x..org",
        "user@example.org",
        "https://example.org",
        "127.0.0.1",
        "0x7f000001",
        "a/b",
    ] {
        let err = err_of(
            db.seat_network_set(desktop_owner(), change(NetworkLevel::Allowlist, &[host]))
                .await,
        )?;
        assert_eq!(err.code, ErrorCode::InvalidArgument, "{host}");
    }
    for level in [
        NetworkLevel::Off,
        NetworkLevel::Api,
        NetworkLevel::Allowlist,
        NetworkLevel::Open,
    ] {
        let action = Action::NetworkAccess(level).descriptor(seat().scope_key());
        assert!(action.desktop_only);
        assert_eq!(action.confirm.is_some(), action.tier >= Tier::T2);
    }
    assert_eq!(
        err_of(
            db.seat_network_set(ActorContext::system(), change(NetworkLevel::Open, &[]))
                .await
        )?
        .code,
        ErrorCode::GuardForbidden
    );
    set(db, change(NetworkLevel::Allowlist, &["public.example"])).await?;
    let key = format!("network:{}", seat().scope_key());
    let stored: String = lab.sql.query_row(
        "SELECT value_json FROM app_settings WHERE key=?1",
        [&key],
        |r| r.get(0),
    )?;
    for (field, value) in [
        ("hosts", json!(["changed.example"])),
        ("level", json!("open")),
        ("auditSeq", json!(1)),
    ] {
        let mut altered: Value = serde_json::from_str(&stored)?;
        altered[field] = value;
        lab.sql.execute(
            "UPDATE app_settings SET value_json=?1 WHERE key=?2",
            [&altered.to_string(), &key],
        )?;
        assert_eq!(
            err_of(db.seat_network_get(seat().reference()).await)?.code,
            ErrorCode::GuardForbidden
        );
    }
    set(db, change(NetworkLevel::Api, &[])).await?;
    lab.sql.execute(
        "UPDATE app_settings SET value_json=?1 WHERE key=?2",
        [&stored, &key],
    )?;
    assert_eq!(
        err_of(db.seat_network_get(seat().reference()).await)?.code,
        ErrorCode::GuardForbidden
    );
    assert!(db
        .verify_approval_audit_chain()
        .await?
        .first_broken_seq
        .is_none());
    Ok(())
}

#[tokio::test]
async fn failed_setting_write_rolls_back_the_success_audit_and_keeps_offline() -> Test {
    let lab = Lab::new()?;
    let off = set(&lab.db, change(NetworkLevel::Off, &[])).await?;
    let mut req = change(NetworkLevel::Open, &[]);
    req.confirm = Some(challenge(&lab.db, &req, Tier::T3).await?);
    lab.sql.execute_batch(
        "CREATE TRIGGER reject_network BEFORE UPDATE ON app_settings
         WHEN NEW.key LIKE 'network:%' BEGIN SELECT RAISE(ABORT, 'fixture'); END;",
    )?;
    assert!(lab
        .db
        .seat_network_set(desktop_owner(), req.clone())
        .await
        .is_err());
    assert_eq!(lab.db.seat_network_get(req.seat).await?, off);
    let outcomes: String = lab.sql.query_row(
        "SELECT group_concat(outcome, ',' ORDER BY seq) FROM approval_audit WHERE request_id=?1",
        [req.request_id],
        |r| r.get(0),
    )?;
    assert_eq!(outcomes, "rejected,rejected");
    assert!(lab
        .db
        .verify_approval_audit_chain()
        .await?
        .first_broken_seq
        .is_none());
    Ok(())
}

struct Host {
    capture: mpsc::Sender<(NetNeed, Vec<String>)>,
    caps: SandboxCaps,
}

fn strong_caps() -> SandboxCaps {
    SandboxCaps {
        kind: SandboxKind::Landlock,
        fs: FsStrength::Strong,
        net: NetEnforce::ProxyOnly,
        local_sockets: false,
        landlock_abi: Some(3),
        userns: true,
        probe_version: 3,
    }
}

#[async_trait::async_trait]
impl SandboxProvider for Host {
    fn caps(&self) -> SandboxCaps {
        self.caps
    }

    async fn prepare(
        &self,
        policy: &SandboxPolicy,
        attempt: &str,
    ) -> Result<PreparedSandbox, AppError> {
        let profile = b"network-fixture".to_vec();
        let ticket = SandboxTicket {
            attempt: attempt.into(),
            nonce: "ab".repeat(32),
            fs: self.caps().fs,
            net: policy.net.required(),
            policy_sha256: hex::encode(Sha256::digest(
                serde_json::to_vec(policy).unwrap_or_default(),
            )),
            profile_sha256: hex::encode(Sha256::digest(&profile)),
        };
        PreparedSandbox::new(policy.clone(), profile, ticket)
    }

    fn wrap(
        &self,
        spec: SpawnSpec,
        prepared: &PreparedSandbox,
        ticket: &SandboxTicket,
    ) -> Result<SpawnSpec, AppError> {
        prepared.validate_ticket(ticket)?;
        let args = spec
            .args
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        self.capture
            .send((prepared.policy().net.clone(), args))
            .map_err(|_| AppError::new(ErrorCode::SandboxViolation, "capture closed"))?;
        Ok(spec)
    }
}

async fn step(db: &Storage, device: &str) -> Test<StepSpawn> {
    Ok(StepSpawn {
        output_schema: None,
        turn_id: db.append_turn("p1", "network".into(), vec![]).await?.id,
        parent_span_id: None,
        target: RunTarget {
            role: Role::Claude,
            alias: Some("opus".into()),
            effort: Some(Effort::High),
            node: Some(device.into()),
        },
        prompt: "check".into(),
        refs: vec![],
        profile: RunProfile::ReadOnlyChat,
        seed: None,
    })
}

fn policies() -> [(SeatNetworkSetReq, NetNeed); 4] {
    [
        (
            change(NetworkLevel::Api, &[]),
            NetNeed::Proxy {
                allow_hosts: vec!["api.anthropic.com".into()],
            },
        ),
        (change(NetworkLevel::Off, &[]), NetNeed::Offline),
        (
            change(
                NetworkLevel::Allowlist,
                &["docs.example", "API.ANTHROPIC.COM"],
            ),
            NetNeed::Proxy {
                allow_hosts: vec!["api.anthropic.com".into(), "docs.example".into()],
            },
        ),
        (change(NetworkLevel::Open, &[]), NetNeed::open_proxy()),
    ]
}

#[tokio::test]
async fn wrapped_cli_uses_only_embedded_hosts_and_separately_authorized_tools() -> Test {
    let lab = Lab::new()?;
    let mut raw: Value = serde_json::from_str(include_str!("../../../config/model-aliases.json"))?;
    raw["executables"]["claude"]["command"] = json!(std::env::current_exe()?);
    raw["executables"]["claude"]["network"] = json!({
        "apiHosts":["override.example"], "webToolsArgs":["--tools","Bash"]
    });
    let base = Arc::new(serde_json::from_value::<AliasConfig>(raw)?);
    let mut caps = ExeCaps::default();
    caps.sandbox.declared = Some(arr_types::SandboxCap::Wrappable);
    lab.sql.execute(
        "INSERT INTO exe_caps(executable_id,device_id,caps_json,probe_version)
         VALUES ('claude','local',?1,?2)",
        rusqlite::params![serde_json::to_string(&caps)?, ExeCaps::PROBE_VERSION],
    )?;
    let config = PolicyEngine::seat_config(&lab.db, &base).await?;
    let runners = local_with_exec(fake_exec::fake());
    let service = RunService::new(&lab.paths, |_| {});
    let view = SeatNetworkView::default();
    let local = seat().reference();
    assert_eq!(
        service.seat_network_enforcement(&runners, &config, &local, &view),
        NetworkEnforcement::None
    );
    let (tx, rx) = mpsc::channel();
    let weak = service.clone().with_sandbox_provider(Arc::new(Host {
        capture: tx.clone(),
        caps: SandboxCaps {
            kind: SandboxKind::Windows,
            fs: FsStrength::Weak,
            net: NetEnforce::None,
            landlock_abi: None,
            userns: false,
            ..strong_caps()
        },
    }));
    assert_eq!(
        weak.seat_network_enforcement(&runners, &config, &local, &view),
        NetworkEnforcement::None
    );
    let service = service.with_sandbox_provider(Arc::new(Host {
        capture: tx,
        caps: strong_caps(),
    }));
    assert_eq!(
        service.seat_network_enforcement(&runners, &config, &local, &view),
        NetworkEnforcement::Proxy
    );
    let remote = SeatRef {
        device_id: "unwrapped".into(),
        ..local
    };
    assert_eq!(
        service.seat_network_enforcement(&runners, &config, &remote, &view),
        NetworkEnforcement::None
    );
    for (req, expected) in policies().into_iter().chain(policies().into_iter().take(1)) {
        let level = req.level;
        set(&lab.db, req).await?;
        let step = service
            .start_step(
                &lab.db,
                base.clone(),
                &runners,
                step(&lab.db, "local").await?,
            )
            .await?;
        let span = step.done.await?.span;
        assert_eq!(span.state, SpanState::Done, "{:?}", span.error_message);
        let (net, args) = rx.try_recv()?;
        assert_eq!(net, expected);
        let elevated = matches!(level, NetworkLevel::Open | NetworkLevel::Allowlist);
        let tools = if elevated {
            "Read,Glob,Grep,WebFetch,WebSearch"
        } else {
            "Read,Glob,Grep"
        };
        assert_eq!(args.iter().filter(|arg| *arg == "--tools").count(), 1);
        assert!(args.windows(2).any(|a| a == ["--tools", tools]));
        assert_eq!(args.iter().any(|a| a == "--allowedTools"), elevated);
        assert!(!args.iter().any(|arg| arg.contains("Bash")));
        assert!(args.iter().any(|a| a == "--strict-mcp-config"));
    }
    for (driver, host) in [
        ("codex", "api.openai.com"),
        ("codex", "chatgpt.com"),
        ("agy", "generativelanguage.googleapis.com"),
    ] {
        let pin = pinned_network(driver).ok_or("missing network")?;
        assert!(pin.api_hosts.iter().any(|h| h == host));
        assert!(pin.web_tools_args.is_none());
    }
    Ok(())
}

struct Remote;

#[async_trait::async_trait]
impl Transport for Remote {
    fn id(&self) -> &str {
        "ssh"
    }
    fn cached_sandbox_caps(&self, _: &str) -> Option<SandboxCaps> {
        Some(strong_caps())
    }
    async fn health_check(&self) -> Result<Vec<arr_types::types::NodeStatus>, AppError> {
        Ok(vec![])
    }
    async fn abort(&self, _: &ExecutionHandle, _: AbortReason) -> Result<(), AppError> {
        Ok(())
    }
    async fn invoke(&self, _: AgentInvokeRequest) -> Result<AgentEventStream, AppError> {
        // Inspect the registered CNP ticket without opening a real connection.
        Err(AppError::new(
            ErrorCode::RemoteUnavailable,
            "fixture stopped at dispatch",
        ))
    }
}

#[tokio::test]
async fn cnp_ticket_binds_the_remote_seat_policy_instead_of_the_local_grant() -> Test {
    let lab = Lab::new()?;
    let base = Arc::new(serde_json::from_str::<AliasConfig>(include_str!(
        "../../../config/model-aliases.json"
    ))?);
    let device = "a".repeat(64);
    lab.db
        .upsert_device(
            DeviceRecord {
                id: device.clone(),
                display_name: "worker".into(),
                os: "linux".into(),
                arch: "x86_64".into(),
                endpoint: DeviceEndpoint::Ssh {
                    target: "worker".into(),
                    port: None,
                    mode: SshMode::Asnode,
                },
                pubkey: None,
                enabled: true,
                last_seen_at: Some(1),
            },
            Some(vec![arr_cnp::node::DriverProbeResult {
                driver_id: "claude".into(),
                resolved_path: "claude".into(),
                version: None,
                models: vec![],
                providers: vec!["anthropic".into()],
                last_probed_at: 1,
            }]),
        )
        .await?;
    let mut runners = local_with_exec(fake_exec::fake());
    let service = RunService::new(&lab.paths, |_| {});
    let config = PolicyEngine::seat_config(&lab.db, &base).await?;
    let remote = SeatRef {
        device_id: device.clone(),
        ..seat().reference()
    };
    let view = SeatNetworkView::default();
    assert_eq!(
        service.seat_network_enforcement(&runners, &config, &remote, &view),
        NetworkEnforcement::None
    );
    runners.register(Arc::new(Remote))?;
    assert_eq!(
        service.seat_network_enforcement(&runners, &config, &remote, &view),
        NetworkEnforcement::Proxy
    );
    set(&lab.db, change(NetworkLevel::Open, &[])).await?;
    for (mut req, expected) in policies() {
        req.seat = remote.clone();
        set(&lab.db, req).await?;
        let started = service
            .start_step(
                &lab.db,
                base.clone(),
                &runners,
                step(&lab.db, &device).await?,
            )
            .await?;
        let span = started.done.await?.span;
        assert_eq!(
            span.error_message.as_deref(),
            Some("fixture stopped at dispatch")
        );
        let raw: String = lab.sql.query_row(
            "SELECT json_extract(sandbox_json,'$.remote') FROM execution_spans WHERE id=?1",
            [started.span_id],
            |r| r.get(0),
        )?;
        let ticket: RemoteSandboxTicket = serde_json::from_str(&raw)?;
        let request = ticket.request();
        assert_eq!(json!(request.net_need), json!(expected));
        assert_eq!(request.policy_sha256, request.policy_digest()?);
    }
    Ok(())
}
