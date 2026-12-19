#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

use support::{Lab, Result};

use arr_kernel::{
    ipc::dto::{ExecutionMode, OrchStartReq, OrchestrationState, ReviewConfig, RouteMode},
    orchestrator::{
        workflow::{builtin_layout_design_template, NodeBinding},
        OrchestratorEngine,
    },
    runner::contract::{
        AbortReason, AgentEventStream, AgentInvokeRequest, ExecutionHandle, RunProfile, RunnerSet,
        Transport,
    },
    runs::RunService,
    storage::repo::devices::{DeviceEndpoint, DeviceRecord},
};
use arr_kernel_api::{exec::SpawnSpec, sandbox::*, AppError};
use arr_types::{types::NodeStatus, ExeCaps, VerifiedBy};
use sha2::{Digest, Sha256};
use std::sync::Arc;

struct LanReplay(Arc<engine::Replay>);

#[async_trait::async_trait]
impl Transport for LanReplay {
    fn id(&self) -> &str {
        "lan"
    }

    async fn health_check(&self) -> std::result::Result<Vec<NodeStatus>, AppError> {
        self.0.health_check().await
    }

    async fn abort(
        &self,
        handle: &ExecutionHandle,
        reason: AbortReason,
    ) -> std::result::Result<(), AppError> {
        self.0.abort(handle, reason).await
    }

    async fn invoke(
        &self,
        req: AgentInvokeRequest,
    ) -> std::result::Result<AgentEventStream, AppError> {
        assert_eq!(req.profile, RunProfile::SandboxWrite);
        assert_eq!(req.resolved.runner.as_str(), "lan");
        self.0.invoke(req).await
    }
}

#[tokio::test]
async fn native_lan_write_dispatches_without_a_remote_sandbox_ticket() -> Result {
    use arr_cnp::rpc::PROTOCOL_VERSION;

    let lab = Lab::new()?;
    let mut rig = engine::Rig::new(&lab, engine::Barrier::None)?;
    let identity = arr_cnp::crypto::Identity::from_pkcs8(&arr_cnp::crypto::Identity::generate()?)?;
    let device = lab
        .db
        .upsert_device(
            DeviceRecord {
                id: identity.fingerprint(),
                display_name: "Legacy LAN fixture".into(),
                os: "linux".into(),
                arch: "x86_64".into(),
                endpoint: DeviceEndpoint::Lan {
                    address: "127.0.0.1:12345".into(),
                },
                pubkey: Some(identity.public_key()),
                enabled: true,
                last_seen_at: Some(1),
            },
            Some(vec![arr_cnp::node::DriverProbeResult {
                driver_id: "codex".into(),
                resolved_path: "/fixture/codex".into(),
                version: None,
                models: vec!["gpt-6.2-sol".into()],
                providers: vec!["openai".into()],
                last_probed_at: 1,
            }]),
        )
        .await?;
    lab.db
        .record_cnp_protocol(&device.id, PROTOCOL_VERSION)
        .await?;
    let proof = VerifiedBy {
        via: format!("probe:remote:{}", device.id),
        at: 1,
        probe_version: ExeCaps::PROBE_VERSION,
    };
    assert_eq!(
        lab.sql.execute(
            "UPDATE exe_caps SET caps_json=json_set(caps_json,'$.headlessEdit.verified',json(?1),
                '$.sandbox.verified',json(?1)), verified_via=?2, verified_at=?3
                WHERE executable_id='codex' AND device_id=?4",
            rusqlite::params![
                serde_json::to_string(&proof)?,
                proof.via,
                proof.at,
                device.id
            ],
        )?,
        1
    );
    let mut runners = RunnerSet::with_local(rig.replay.clone()).with_exec(fake_exec::fake());
    runners.register(Arc::new(LanReplay(rig.replay.clone())))?;
    // No local provider or remote OS sandbox capabilities are configured.
    rig.engine = Arc::new(OrchestratorEngine::new(
        lab.db.clone(),
        RunService::new(&lab.paths, |_| {}),
        runners,
    ));
    let mut template = builtin_layout_design_template();
    template.id = "legacy-lan-fixture".into();
    template.builtin = false;
    template.edges.clear();
    template.gates.clear();
    template.dispatcher.enabled = false;
    template.nodes.retain(|node| node.id == "executor");
    let node = template.nodes.first_mut().ok_or("executor")?;
    node.role_slot = Some("codex".into());
    node.binding = Some(NodeBinding {
        driver_id: Some("codex".into()),
        device_id: Some(device.id.clone()),
        ..Default::default()
    });
    lab.db.save_workflow_template(template.clone()).await?;

    let mut request = OrchStartReq {
        session_id: "p1".into(),
        workflow_id: Some(template.id),
        prompt: "Fixture update.".into(),
        refs: vec![],
        mode: RouteMode::Auto,
        pins: Default::default(),
        review: Some(ReviewConfig {
            master: false,
            ..Default::default()
        }),
        budget: None,
        confirm: None,
        execution: ExecutionMode::Sandbox,
        write_isolation: None,
        isolation: None,
    };
    let run = match rig.engine.start(rig.config.clone(), request.clone()).await {
        Err(error) if error.code == arr_kernel_api::ErrorCode::ConfirmationRequired => {
            request.confirm = Some(serde_json::from_value(
                error.detail.ok_or("placement challenge")?,
            )?);
            rig.engine.start(rig.config.clone(), request).await?
        }
        result => result?,
    }
    .run_id;
    let view = rig
        .until(&run, |v| {
            v.ended_at.is_some() || v.state == OrchestrationState::AwaitingDecision
        })
        .await?;
    rig.engine.stop().await;
    let span = view.steps[0].span_id.as_ref().ok_or("missing LAN span")?;
    let sandbox: Option<String> = lab.sql.query_row(
        "SELECT sandbox_json FROM execution_spans
         WHERE id=?1 AND exec_node=?2 AND dispatched_at IS NOT NULL",
        rusqlite::params![span, device.id],
        |row| row.get(0),
    )?;
    assert!(
        sandbox.is_none(),
        "native launch registered a sandbox ticket"
    );
    assert_eq!(rig.replay.calls.lock().map_err(|_| "calls")?.len(), 1);
    Ok(())
}

enum Host {
    Weak,
    Mismatch,
    Ready,
}
#[async_trait::async_trait]
impl SandboxProvider for Host {
    fn caps(&self) -> SandboxCaps {
        SandboxCaps {
            kind: SandboxKind::Landlock,
            fs: if matches!(self, Self::Weak) {
                FsStrength::Weak
            } else {
                FsStrength::Strong
            },
            net: NetEnforce::ProxyOnly,
            local_sockets: true,
            landlock_abi: Some(3),
            userns: true,
            probe_version: 3,
        }
    }
    async fn prepare(
        &self,
        policy: &SandboxPolicy,
        attempt: &str,
    ) -> std::result::Result<PreparedSandbox, AppError> {
        assert_eq!(policy.min_fs, FsStrength::Standard);
        assert_eq!(policy.net.required(), NetEnforce::ProxyOnly);
        let profile = b"bound".to_vec();
        let ticket = SandboxTicket {
            attempt: if matches!(self, Self::Mismatch) {
                "other".into()
            } else {
                attempt.into()
            },
            nonce: "ab".repeat(32),
            fs: FsStrength::Strong,
            net: NetEnforce::ProxyOnly,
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
    ) -> std::result::Result<SpawnSpec, AppError> {
        prepared.validate_ticket(ticket)?;
        assert!(!spec.env.inherit);
        assert_eq!(
            spec.env.set.get("HOME").map(std::path::PathBuf::from),
            Some(prepared.policy().home.clone())
        );
        Ok(spec)
    }
}

#[test]
fn admitted_child() -> Result {
    if std::env::var_os("B20_CHECK_HOME").is_some() {
        let home = std::path::PathBuf::from(std::env::var_os("HOME").ok_or("home")?);
        assert!(home.is_absolute() && home.is_dir());
        assert!(std::env::var_os("SSH_AUTH_SOCK").is_none());
        assert!(std::env::var_os("HTTP_PROXY").is_none());
        std::fs::write(home.join("child-receipt"), "managed")?;
        println!("managed CLI");
    }
    Ok(())
}

// The provider is a test double, the local transport and echo child are real.
#[tokio::test]
async fn managed_home_without_state_variable_reaches_the_admitted_local_child() -> Result {
    use serde_json::json;
    let lab = Lab::new()?;
    let mut rig = engine::Rig::new(&lab, engine::Barrier::None)?;
    let exe = Arc::make_mut(&mut rig.config)
        .executables
        .get_mut("codex")
        .ok_or("driver")?;
    exe.state = Some(serde_json::from_value(json!({
        "homeRelative":".fixture","login":"env_credential"
    }))?);
    exe.env.set.insert("B20_CHECK_HOME".into(), "1".into());
    exe.profiles.clear();
    exe.invoke = Some(serde_json::from_value(json!({
        "baseArgs":["--exact","admitted_child","--nocapture","--skip"],
        "effortDelivery":"args", "effortArgs":[], "prompt":{"mode":"pointer"}, "parser":"plain-text"
    }))?);
    lab.sql.execute("UPDATE exe_caps SET caps_json=json_set(caps_json,'$.sandbox.declared',json_object('kind','wrappable'))",[])?;
    let runs = RunService::new(&lab.paths, |_| {}).with_sandbox_provider(Arc::new(Host::Ready));
    let exec = fake_exec::fixtures(Some(std::env::current_exe()?));
    rig.engine = Arc::new(OrchestratorEngine::new(
        lab.db.clone(),
        runs,
        arr_kernel::runner::local_with_exec(exec),
    ));
    let run = rig.start(&lab, true, false, false).await?;
    let view = rig
        .until(&run, |v| {
            v.ended_at.is_some() || v.state == OrchestrationState::AwaitingDecision
        })
        .await?;
    assert_eq!(
        view.state,
        OrchestrationState::Completed,
        "{:?}",
        view.error_message
    );
    let root = lab.paths.data_dir.join("cli-state").join("codex");
    let scope = std::fs::read_dir(root)?
        .next()
        .ok_or("missing scope")??
        .path();
    assert_eq!(std::fs::read(scope.join("child-receipt"))?, b"managed");
    rig.engine.stop().await;
    Ok(())
}

#[tokio::test]
async fn only_matching_preparation_reaches_dispatch_and_only_digest_leaves_storage() -> Result {
    for mismatch in [true, false] {
        let lab = Lab::new()?;
        let mut rig = engine::Rig::new(&lab, engine::Barrier::None)?;
        lab.sql.execute("UPDATE exe_caps SET caps_json=json_set(caps_json,'$.sandbox.declared',json_object('kind','wrappable'))",[])?;
        rig.engine = Arc::new(OrchestratorEngine::new(
            lab.db.clone(),
            RunService::new(&lab.paths, |_| {}).with_sandbox_provider(Arc::new(if mismatch {
                Host::Mismatch
            } else {
                Host::Ready
            })),
            RunnerSet::with_local(rig.replay.clone()).with_exec(fake_exec::fake()),
        ));
        let run = rig.start(&lab, true, false, false).await?;
        let v = rig
            .until(&run, |v| {
                v.ended_at.is_some() || v.state == OrchestrationState::AwaitingDecision
            })
            .await?;
        let events = lab.db.events_since(&run, 0, 100).await?;
        let dispatch = events.iter().find(|e| e.kind == "step.dispatched");
        assert_eq!(dispatch.is_none(), mismatch);
        assert_eq!(
            rig.replay.calls.lock().map_err(|_| "calls")?.len(),
            usize::from(!mismatch)
        );
        if !mismatch {
            let id = v.steps[0].span_id.as_ref().ok_or("span")?;
            let raw:String=lab.sql.query_row("SELECT sandbox_json FROM execution_spans WHERE id=?1 AND dispatched_at IS NOT NULL",[id],|r|r.get(0))?;
            let ticket: SandboxTicket = serde_json::from_str(&raw)?;
            assert_eq!(&ticket.attempt, id);
            let payload = &dispatch.ok_or("dispatch")?.payload;
            assert_eq!(payload["sandbox"]["strength"], "Strong");
            assert_eq!(
                payload["sandbox"]["ticketSha256"],
                hex::encode(Sha256::digest(raw))
            );
            assert!(!payload.to_string().contains(&ticket.nonce));
        }
        rig.engine.stop().await;
    }
    Ok(())
}

#[tokio::test]
async fn rt09_a_weak_provider_cannot_upgrade_itself_by_returning_a_strong_ticket() -> Result {
    let lab = Lab::new()?;
    let mut rig = engine::Rig::new(&lab, engine::Barrier::None)?;
    lab.sql.execute("UPDATE exe_caps SET caps_json=json_set(caps_json,'$.sandbox.declared',json_object('kind','wrappable'))",[])?;
    rig.engine = Arc::new(OrchestratorEngine::new(
        lab.db.clone(),
        RunService::new(&lab.paths, |_| {}).with_sandbox_provider(Arc::new(Host::Weak)),
        RunnerSet::with_local(rig.replay.clone()).with_exec(fake_exec::fake()),
    ));
    let run = rig.start(&lab, true, false, false).await?;
    let view = rig
        .until(&run, |v| {
            v.ended_at.is_some() || v.state == OrchestrationState::AwaitingDecision
        })
        .await?;
    assert_eq!(
        view.decisions[0].kind,
        arr_kernel::ipc::dto::DecisionKind::SandboxUnavailable
    );
    assert!(rig.replay.calls.lock().map_err(|_| "calls")?.is_empty());
    assert!(!lab
        .db
        .events_since(&run, 0, 100)
        .await?
        .iter()
        .any(|e| e.kind == "step.dispatched"));
    rig.engine.stop().await;
    Ok(())
}
