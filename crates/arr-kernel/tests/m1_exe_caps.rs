#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;

use arr_cnp::{
    crypto::Identity,
    node::{CapsReport, DriverProbeResult},
};
use arr_kernel::{
    aliases::model::AliasConfig,
    approval::guard::desktop_owner,
    ipc::dto::{ExeCapsProbeReq, RemoteRoutePreviewReq, Slot},
    paths::AppPaths,
    policy::PolicyEngine,
    runner::{
        self,
        contract::{ParserId, RawLine, RunProfile},
    },
    storage::{
        lane,
        repo::{
            devices::{DeviceEndpoint, DeviceRecord, SshMode},
            exe_caps::{checked_report, exact_probe_diff},
        },
        Storage,
    },
    transport::TransportRegistry,
};
use arr_kernel_api::{exec::*, AppError, ErrorCode};
use arr_types::{runner::probe::ErrorHint, ExeCaps, VerifiedBy};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
};

type Test = Result<(), Box<dyn std::error::Error>>;

fn paths(temp: &tempfile::TempDir) -> AppPaths {
    let root = temp.path();
    AppPaths {
        data_dir: root.into(),
        db_path: root.join("ledger.db"),
        log_dir: root.join("log"),
        config_dir: root.join("config"),
        aliases_path: root.join("aliases.json"),
        temp_dir: root.join("temp"),
        sandbox_work_dir: root.join("work"),
    }
}

fn proof(via: &str) -> VerifiedBy {
    VerifiedBy {
        via: via.into(),
        at: 1,
        probe_version: ExeCaps::PROBE_VERSION,
    }
}

struct Registry(AtomicUsize, &'static str);

#[async_trait::async_trait]
impl DriverRegistry for Registry {
    fn drivers(&self) -> Result<BTreeMap<String, Value>, AppError> {
        fake_exec::FakeDriverRegistry.drivers()
    }
    fn parser(&self, id: ParserId) -> Box<dyn StreamParser> {
        fake_exec::FakeDriverRegistry.parser(id)
    }
    fn successful_reply(&self, _: ParserId, _: &[RawLine]) -> bool {
        false
    }
    async fn probe(
        &self,
        launcher: &dyn ProcessLauncher,
        spec: SpawnSpec,
        hints: &[ErrorHint],
    ) -> Result<Vec<RawLine>, AppError> {
        fake_exec::FakeDriverRegistry
            .probe(launcher, spec, hints)
            .await
    }
    async fn probe_caps(
        &self,
        _: &dyn ProcessLauncher,
        spec: SpawnSpec,
    ) -> Result<ExeCaps, AppError> {
        self.0.fetch_add(1, Ordering::SeqCst);
        assert!(spec.args.iter().any(|arg| arg == self.1));
        let mut caps = ExeCaps::default();
        caps.headless_edit.verified = Some(proof("probe:local"));
        Ok(caps)
    }
}

#[tokio::test]
async fn empty_runtime_ledger_never_inherits_a_live_config_profile() -> Test {
    let temp = tempfile::tempdir()?;
    let db = Storage::init(&paths(&temp))?;
    let mut raw: Value =
        serde_json::from_str(include_str!("../../../config/model-aliases.e2e.json"))?;
    raw["executables"]["codex"]["command"] = json!(std::env::current_exe()?);
    let config: AliasConfig = serde_json::from_value(raw)?;
    let resolve = |cfg: &AliasConfig| {
        cfg.resolve_with_profile(
            lane::role(Slot::Executor),
            Some("sol"),
            None,
            Some("local"),
            RunProfile::SandboxWrite,
        )
    };
    resolve(&config)?;
    assert!(db.exe_caps_list().await?.is_empty());
    let runtime = PolicyEngine::seat_config(&db, &config).await?;
    assert_eq!(
        resolve(&runtime).err().map(|err| err.code),
        Some(ErrorCode::ExecutionModeForbidden)
    );
    Ok(())
}

#[tokio::test]
async fn controller_probe_is_guarded_and_replay_does_not_launch_twice() -> Test {
    let temp = tempfile::tempdir()?;
    let db = Storage::init(&paths(&temp))?;
    let registry = Arc::new(Registry(AtomicUsize::new(0), "workspace-write"));
    let runners = runner::local_with_exec(ExecServices::new(
        Arc::new(fake_exec::FakeProcessLauncher::default()),
        registry.clone(),
    ));
    let mut raw: Value =
        serde_json::from_str(include_str!("../../../config/model-aliases.e2e.json"))?;
    raw["executables"]["codex"]["command"] = json!(std::env::current_exe()?);
    let config: AliasConfig = serde_json::from_value(raw)?;
    let req = ExeCapsProbeReq {
        executable_id: "codex".into(),
        device_id: "local".into(),
        alias_id: Some("sol".into()),
        request_id: arr_kernel::ids::new_id(),
        confirm: None,
    };
    let owner = desktop_owner();
    let denied = arr_kernel_api::ActorContext::system();
    assert_eq!(
        db.exe_caps_probe(denied, req.clone(), &config, &runners)
            .await
            .unwrap_err()
            .code,
        ErrorCode::GuardForbidden
    );
    assert!(db.exe_caps_list().await?.is_empty());
    for _ in 0..2 {
        let row = db
            .exe_caps_probe(owner.clone(), req.clone(), &config, &runners)
            .await?;
        assert!(row.caps.can_edit("local"));
        assert!(!row.caps.sandboxed("local"));
        assert!(row.caps.supports_mcp.verified.is_none());
    }
    let audit = db.list_approval_audit(Default::default(), None, 3).await?;
    assert_eq!(audit[0].entry.outcome, "replayed");
    assert_eq!(audit[1].entry.action, "drivers.probe");
    assert_eq!(audit[1].entry.tier, "t1");
    assert_eq!(audit[2].entry.outcome, "forbidden");
    assert_eq!(db.exe_caps_list().await?.len(), 1);
    let mut legacy = audit[1].entry.clone();
    assert_eq!(legacy.detail["approvalRequest"], json!(req));
    assert!(legacy.detail["approvalRequest"].get("confirm").is_none());
    let mut legacy_req = req.clone();
    legacy_req.request_id = arr_kernel::ids::new_id();
    legacy.request_id = Some(legacy_req.request_id.clone());
    legacy.detail["approvalRequest"] = json!(legacy_req);
    legacy.detail["approvalRequest"]["confirm"] = Value::Null;
    db.append_approval_audit(legacy).await?;
    let replay = db
        .exe_caps_probe(owner.clone(), legacy_req, &config, &runners)
        .await?;
    assert_eq!(json!(replay), audit[1].entry.detail["approvalReceipt"]);
    assert_eq!(
        db.verify_approval_audit_chain().await?.first_broken_seq,
        None
    );

    let changed = ExeCapsProbeReq {
        alias_id: None,
        ..req
    };
    assert_eq!(
        db.exe_caps_probe(owner, changed, &config, &runners)
            .await
            .unwrap_err()
            .code,
        ErrorCode::IdempotencyConflict
    );
    assert_eq!(registry.0.load(Ordering::SeqCst), 1);
    Ok(())
}

#[tokio::test]
async fn legacy_mcp_flags_disable_only_the_stored_driver_and_still_fail_writes() -> Test {
    let temp = tempfile::tempdir()?;
    let paths = paths(&temp);
    let db = Storage::init(&paths)?;
    let mut base: AliasConfig =
        serde_json::from_str(include_str!("../../../config/model-aliases.e2e.json"))?;
    base.executables
        .get_mut("codex")
        .ok_or("missing codex")?
        .command = Some(std::env::current_exe()?.to_string_lossy().into_owned());
    let legacy = json!({
        "id":"legacy", "displayName":"Legacy", "command":std::env::current_exe()?,
        "defaultModel":"sample",
        "invoke":{"baseArgs":[], "promptDelivery":{"mode":"stdin"}, "outputParser":"plain-text"},
        "profiles":{"readonly":{"extraArgs":["--mcp-config","legacy.json"]}}
    });
    let mut spec: arr_types::drivers::DriverSpec = serde_json::from_value(legacy.clone())?;
    let rejected = db
        .upsert_custom_driver(spec.clone(), true)
        .await
        .unwrap_err();
    assert_eq!(rejected.code, ErrorCode::InvalidArgument);
    assert!(rejected.message.contains("mcpInjection"));

    rusqlite::Connection::open(&paths.db_path)?.execute(
        "INSERT INTO custom_drivers (id, display_name, spec_json, enabled, created_at, updated_at)
         VALUES ('legacy', 'Legacy', ?1, 1, 1, 1)",
        [legacy.to_string()],
    )?;
    assert!(db.upsert_custom_driver(spec.clone(), true).await.is_err());
    spec.id = "modern".into();
    spec.display_name = "Modern".into();
    spec.profiles.readonly.extra_args.clear();
    db.upsert_custom_driver(spec, true).await?;

    let config = PolicyEngine::runtime_config(&db, &base).await?;
    let disabled = &config.executables["legacy"];
    assert!(!disabled.enabled && !disabled.local_enabled);
    assert_eq!(disabled.local_disabled_reason, Some(rejected.to_string()));
    assert!(!config.custom_driver_specs.contains_key("legacy"));
    assert!(!config.aliases.values().any(|a| a.executable == "legacy"));
    assert!(config
        .roles
        .values()
        .all(|role| !role.aliases.iter().any(|a| a == "legacy")));
    config.resolve_with_profile(
        lane::role(Slot::Executor),
        Some("sol"),
        None,
        Some("local"),
        RunProfile::ReadOnlyChat,
    )?;
    assert!(config.aliases["modern"].enabled);
    let inventory = db.exe_caps_inventory(&base).await?;
    let listed = |id: &str| {
        inventory
            .iter()
            .any(|e| e.device_id == "local" && e.executable_id == id)
    };
    assert!(listed("codex") && listed("modern") && !listed("legacy"));
    Ok(())
}

#[tokio::test]
async fn missing_mcp_sidecar_preserves_verified_caps_and_the_success_receipt() -> Test {
    let temp = tempfile::tempdir()?;
    let db = Storage::init(&paths(&temp))?;
    let base: AliasConfig =
        serde_json::from_str(include_str!("../../../config/model-aliases.e2e.json"))?;
    let binary = std::env::current_exe()?;
    db.upsert_custom_driver(serde_json::from_value(json!({
        "id":"fixture", "displayName":"Fixture", "command":binary, "defaultModel":"sample",
        "mcpInjection":{"configFlag":"--mcp-config","serverName":"kordox"},
        "invoke":{"baseArgs":[], "promptDelivery":{"mode":"stdin"}, "outputParser":"plain-text"},
        "profiles":{"readonly":{"extraArgs":[]}}
    }))?, true).await?;
    let mut req: ExeCapsProbeReq = serde_json::from_value(json!({
        "requestId":arr_kernel::ids::new_id(), "executableId":"fixture",
        "deviceId":"local", "kind":"probe:mcp"
    }))?;
    let runners = runner::local_only();
    let measured = db
        .exe_caps_probe_with_mcp(
            desktop_owner(),
            req.clone(),
            &base,
            &runners,
            Some(binary),
            |_, _| async {
                let mut caps = ExeCaps::default();
                caps.supports_mcp.declared = Some(true);
                caps.supports_mcp.verified = Some(proof("probe:mcp"));
                Ok(caps)
            },
        )
        .await?;
    assert!(measured.caps.mcp_verified());
    let audit = db.list_approval_audit(Default::default(), None, 2).await?;
    assert_eq!(audit[0].entry.outcome, "succeeded");
    assert_eq!(audit[0].entry.detail["approvalReceipt"], json!(measured));

    req.request_id = arr_kernel::ids::new_id();
    let err = db
        .exe_caps_probe(desktop_owner(), req, &base, &runners)
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::NodeUnavailable);
    assert_eq!(err.message, "Context MCP sidecar binary is unavailable");
    assert_eq!(json!(db.exe_caps_list().await?), json!([measured]));
    let after = db.list_approval_audit(Default::default(), None, 2).await?;
    assert_eq!(json!(after), json!(audit));
    Ok(())
}

#[tokio::test]
async fn changing_local_driver_args_requires_a_fresh_edit_probe() -> Test {
    let temp = tempfile::tempdir()?;
    let db = Storage::init(&paths(&temp))?;
    let config: AliasConfig =
        serde_json::from_str(include_str!("../../../config/model-aliases.e2e.json"))?;
    let registry = Arc::new(Registry(AtomicUsize::new(0), "--edit"));
    let runners = runner::local_with_exec(ExecServices::new(
        Arc::new(fake_exec::FakeProcessLauncher::default()),
        registry.clone(),
    ));
    let mut spec: arr_types::drivers::DriverSpec = serde_json::from_value(json!({
        "id": "editor", "displayName": "Editor", "defaultModel": "sample",
        "command": std::env::current_exe()?,
        "invoke": {"baseArgs": [], "promptDelivery": {"mode":"stdin"},
                   "outputParser": ParserId::PlainText},
        "profiles": {"readonly": {"extraArgs":[]}, "workspace_write": {"extraArgs":["--edit"]}}
    }))?;
    let probe = || ExeCapsProbeReq {
        executable_id: "editor".into(),
        device_id: "local".into(),
        alias_id: None,
        request_id: arr_kernel::ids::new_id(),
        confirm: None,
    };
    let resolve = |cfg: &AliasConfig| {
        cfg.resolve_with_profile(
            lane::role(Slot::Executor),
            Some("editor"),
            None,
            Some("local"),
            RunProfile::SandboxWrite,
        )
    };
    db.upsert_custom_driver(spec.clone(), true).await?;
    db.exe_caps_probe(desktop_owner(), probe(), &config, &runners)
        .await?;
    db.upsert_custom_driver(spec.clone(), true).await?;
    let measured = PolicyEngine::seat_config(&db, &config).await?;
    resolve(&measured)?;
    spec.invoke.base_args.push("--new-mode".into());
    db.upsert_custom_driver(spec, true).await?;
    assert!(db.exe_caps_list().await?.is_empty());
    let changed = PolicyEngine::seat_config(&db, &config).await?;
    assert_eq!(
        resolve(&changed).err().map(|err| err.code),
        Some(ErrorCode::ExecutionModeForbidden)
    );
    db.exe_caps_probe(desktop_owner(), probe(), &config, &runners)
        .await?;
    let measured = PolicyEngine::seat_config(&db, &config).await?;
    resolve(&measured)?;
    assert_eq!(registry.0.load(Ordering::SeqCst), 2);
    Ok(())
}

#[test]
fn only_exact_controller_verified_results_can_enable_edits() {
    let diff = "diff --git a/seat-check.txt b/seat-check.txt\nnew file mode 100644\nindex 0000000..0123456\n--- /dev/null\n+++ b/seat-check.txt\n@@ -0,0 +1 @@\n+headless-edit-ok\n";
    assert!(exact_probe_diff(diff.as_bytes()));
    for bad in [
        diff.repeat(2),
        diff.replace("100644", "120000"),
        diff.replace("-ok", "-no"),
        diff.trim_end().to_string(),
    ] {
        assert!(!exact_probe_diff(bad.as_bytes()));
    }
    let mut caps = ExeCaps::default();
    caps.headless_edit.declared = Some(true);
    assert!(!caps.can_edit("local"));
    for via in [
        "probe:local",
        "node:one",
        "probe:mcp",
        "probe:remote:other",
        "probe:remote:one",
    ] {
        caps.headless_edit.verified = Some(proof(via));
        assert_eq!(caps.can_edit("one"), via == "probe:remote:one");
        assert_eq!(caps.can_edit("local"), via == "probe:local");
    }
}

#[tokio::test]
async fn device_routes_and_preview_skip_arg_only_drivers() -> Test {
    let temp = tempfile::tempdir()?;
    let db = Storage::init(&paths(&temp))?;
    let project = db
        .create_project("test".into(), temp.path().to_string_lossy().into_owned())
        .await?;
    let probes = [("agy", "google"), ("claude", "anthropic")]
        .into_iter()
        .map(|(id, provider)| DriverProbeResult {
            driver_id: id.into(),
            resolved_path: id.into(),
            version: None,
            models: vec![],
            providers: vec![provider.into()],
            last_probed_at: 1,
        })
        .collect();
    let id = "a".repeat(64);
    let device = DeviceRecord {
        id: id.clone(),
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
    };
    db.upsert_device(device, Some(probes)).await?;
    let config: AliasConfig =
        serde_json::from_str(include_str!("../../../config/model-aliases.e2e.json"))?;
    let runtime = PolicyEngine::runtime_config(&db, &config).await?;
    let node = runtime.nodes.get(&id).ok_or("missing implicit node")?;
    assert_eq!(node.agents, ["claude"]);
    assert_eq!(node.providers, ["anthropic"]);
    let (registry, _, _) = TransportRegistry::default().with_devices(db, temp.path())?;
    let preview = registry
        .remote_ext("ssh")?
        .route_preview(RemoteRoutePreviewReq {
            project_id: project.id,
            agent: None,
            node: None,
        })
        .await?;
    assert_eq!(preview.selected_agent.as_deref(), Some("claude"));
    Ok(())
}

#[tokio::test]
async fn frozen_node_reports_are_declarations_not_controller_proof() -> Test {
    let temp = tempfile::tempdir()?;
    let paths = paths(&temp);
    let db = Storage::init(&paths)?;
    let sql = rusqlite::Connection::open(&paths.db_path)?;
    let raw = r#"[{"driverId":"codex","resolvedPath":"cli","version":"1","models":["sol"],"providers":["openai"],"lastProbedAt":1}]"#;
    let cfg: AliasConfig =
        serde_json::from_str(include_str!("../../../config/model-aliases.e2e.json"))?;
    for endpoint in [
        DeviceEndpoint::Lan {
            address: "127.0.0.1:4050".into(),
        },
        DeviceEndpoint::Ssh {
            target: "builder".into(),
            port: None,
            mode: SshMode::Asnode,
        },
        DeviceEndpoint::Ssh {
            target: "direct".into(),
            port: None,
            mode: SshMode::Direct,
        },
    ] {
        let key = Identity::from_pkcs8(&Identity::generate()?)?;
        let id = key.fingerprint();
        let direct = matches!(
            endpoint,
            DeviceEndpoint::Ssh {
                mode: SshMode::Direct,
                ..
            }
        );
        let probes = if matches!(endpoint, DeviceEndpoint::Lan { .. }) {
            let wire = format!(r#"{{"deviceId":"{id}","drivers":{raw}}}"#);
            let report: CapsReport = serde_json::from_str(&wire)?;
            assert_eq!(serde_json::to_string(&report)?, wire);
            assert!(checked_report("wrong", report.clone()).is_err());
            checked_report(&id, report)?
        } else {
            let v1: Vec<DriverProbeResult> = serde_json::from_str(raw)?;
            assert_eq!(serde_json::to_string(&v1)?, raw);
            v1
        };
        let record = DeviceRecord {
            id: id.clone(),
            display_name: "worker".into(),
            os: "linux".into(),
            arch: "x86_64".into(),
            endpoint,
            pubkey: Some(key.public_key()),
            enabled: true,
            last_seen_at: Some(1),
        };
        db.upsert_device(record.clone(), Some(probes.clone()))
            .await?;
        let mut caps = db
            .exe_caps_list()
            .await?
            .into_iter()
            .find(|r| r.device_id == id)
            .ok_or("missing declaration")?
            .caps;
        assert_eq!(caps.headless_edit.declared_by, format!("node:{id}"));
        assert!(caps.headless_edit.verified.is_none() && caps.sandbox.verified.is_none());
        let can_route = |cfg: &AliasConfig| {
            cfg.resolve_with_profile(
                lane::role(Slot::Executor),
                Some("sol"),
                None,
                Some(&id),
                RunProfile::SandboxWrite,
            )
            .is_ok()
        };
        let declared = PolicyEngine::seat_config(&db, &cfg).await?;
        assert!(!can_route(&declared));
        caps.headless_edit.verified = Some(proof(&format!("probe:remote:{id}")));
        caps.sandbox.verified = caps.headless_edit.verified.clone();
        sql.execute(
            "UPDATE exe_caps SET caps_json=?1 WHERE device_id=?2",
            rusqlite::params![serde_json::to_string(&caps)?, id],
        )?;
        let measured = PolicyEngine::seat_config(&db, &cfg).await?;
        assert_eq!(can_route(&measured), !direct);
        if !direct {
            use arr_cnp::{
                node::{RunStart, WriteScope, JOB_CREATE, RUN_START},
                rpc::{negotiate_protocol, SUPPORTED_PROTOCOLS},
            };
            use arr_kernel::transport::wire::wire::{Session, Wire};
            let (protocol, expected) = if matches!(record.endpoint, DeviceEndpoint::Lan { .. }) {
                ("cnp/0.2", "job.create")
            } else {
                ("cnp/0.1", "run.start")
            };
            let (client, server) = tokio::io::duplex(4096);
            let (rx, tx) = tokio::io::split(client);
            let mut session = Session::new(Wire::new(rx, tx));
            session.set_stdio_protocol(
                negotiate_protocol(SUPPORTED_PROTOCOLS, &[protocol]).ok_or("protocol")?,
            );
            let (rx, tx) = tokio::io::split(server);
            let mut peer = Wire::new(rx, tx);
            peer.writer.response(1, Ok(json!(true))).await?;
            let (r, _) = measured.resolve_with_profile(
                lane::role(Slot::Executor),
                Some("sol"),
                None,
                Some(&id),
                RunProfile::SandboxWrite,
            )?;
            let start = RunStart {
                span_id: arr_kernel::ids::new_id(),
                driver_id: r.executable,
                model: r.cli_model,
                effort: r.effort,
                prompt: ExeCaps::EDIT_PROMPT.into(),
                write_scope: WriteScope::WorkspaceWrite,
                allowed_paths: Some(vec![ExeCaps::EDIT_FILE.into()]),
                workspace_ref: Some("probe".into()),
            };
            let method = session.method(JOB_CREATE, RUN_START);
            assert!(session.call::<_, bool>(method, &start).await?);
            let frame: Value = peer.reader.required().await?;
            assert_eq!(frame["method"], expected);
            assert_eq!(frame["params"], json!(start));
        }
        db.set_device_enabled(&id, false).await?;
        let unauthorized = PolicyEngine::seat_config(&db, &cfg).await?;
        assert!(!can_route(&unauthorized));
        db.set_device_enabled(&id, true).await?;
        let mut replaced = probes;
        replaced[0].version = Some("2".into());
        db.upsert_device(record, Some(replaced)).await?;
        let reset = PolicyEngine::seat_config(&db, &cfg).await?;
        assert!(!can_route(&reset));
    }
    Ok(())
}
