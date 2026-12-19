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
    ipc::dto::{Role, RunTarget, SpanState},
    runner::{contract::RunProfile, local_with_exec},
    runs::{RunService, StepSpawn},
};
use arr_kernel_api::{exec::SpawnSpec, sandbox::*, AppError};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{env, process::Command, sync::Arc};

struct TestHost;

#[async_trait::async_trait]
impl SandboxProvider for TestHost {
    fn caps(&self) -> SandboxCaps {
        SandboxCaps {
            kind: SandboxKind::Landlock,
            fs: FsStrength::Strong,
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
        assert_eq!(policy.net.required(), NetEnforce::ProxyOnly);
        assert_eq!(policy.home.parent(), policy.state_dir.as_deref());
        let profile = b"env-fixture".to_vec();
        let ticket = SandboxTicket {
            attempt: attempt.into(),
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
fn env_echo_cli() -> Result {
    if env::var_os("B13_ECHO").is_none() {
        return Ok(());
    }
    let snapshot: Vec<_> = [
        "CODEX_HOME",
        "XdG_CONFIG_HOME",
        "SSH_AUTH_SOCK",
        "FIXTURE_STATE",
        "fixture_state",
        "B13_INHERIT",
        "B13_SOCKET",
    ]
    .map(|name| env::var(name).ok())
    .into();
    println!("B13_RESULT:{}", serde_json::to_string(&snapshot)?);
    Ok(())
}

#[test]
fn rt11_inherited_bait_is_stripped_in_a_real_local_transport_child() -> Result {
    // Seed a separate host process, never mutate this multi-threaded test process.
    let runtime = tempfile::tempdir()?;
    let out = Command::new(env::current_exe()?)
        .args(["--exact", "launch_local_fixture", "--nocapture"])
        .env("XDG_RUNTIME_DIR", runtime.path())
        .env("B13_INHERIT", "retained")
        .env("CODEX_HOME", "bait")
        .env("XdG_CONFIG_HOME", "bait")
        .env("SSH_AUTH_SOCK", "bait")
        .env("fixture_state", "bait")
        .output()?;
    assert!(
        out.status.success(),
        "{} {}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    Ok(())
}

#[tokio::test]
async fn launch_local_fixture() -> Result {
    if env::var_os("B13_INHERIT").is_none() {
        return Ok(());
    }
    let lab = Lab::new()?;
    let mut rig = engine::Rig::new(&lab, engine::Barrier::None)?;
    let mut exe = Arc::make_mut(&mut rig.config)
        .executables
        .get("codex")
        .ok_or("driver")?
        .clone();
    exe.state = Some(serde_json::from_value(
        json!({"envVar":["FIXTURE_STATE"],"login":"env_credential"}),
    )?);
    exe.env.set.insert("B13_ECHO".into(), "yes".into());
    exe.env.set.insert("CODEX_HOME".into(), "bait".into());
    let socket = std::path::PathBuf::from(env::var("XDG_RUNTIME_DIR")?).join("socket");
    exe.env
        .set
        .insert("B13_SOCKET".into(), socket.to_string_lossy().into_owned());
    exe.profiles.clear();
    exe.invoke = Some(serde_json::from_value(
        json!({"baseArgs":["--exact","env_echo_cli","--nocapture","--skip"],"effortDelivery":"args","effortArgs":[],"prompt":{"mode":"pointer"},"parser":"plain-text"}),
    )?);
    let config = Arc::make_mut(&mut rig.config);
    config.executables.insert("env-probe".into(), exe);
    let mut alias = config.aliases.get("sol").ok_or("alias")?.clone();
    alias.executable = "env-probe".into();
    config.aliases.insert("env-sol".into(), alias);
    config
        .roles
        .get_mut("codex")
        .ok_or("role")?
        .aliases
        .push("env-sol".into());
    let runners = local_with_exec(fake_exec::fixtures(Some(env::current_exe()?)));
    for managed in [false, true] {
        let service = RunService::new(&lab.paths, |_| {});
        let service = if managed {
            // Keep the current probe:local verification seeded by Rig::new.
            assert_eq!(lab.sql.execute(
                "UPDATE exe_caps SET executable_id='env-probe',caps_json=json_set(caps_json,'$.sandbox.declared',json_object('kind','wrappable'))
                 WHERE executable_id='codex' AND device_id='local' AND verified_via='probe:local' AND probe_version=?1",
                [arr_types::ExeCaps::PROBE_VERSION],
            )?, 1);
            service.with_sandbox_provider(Arc::new(TestHost))
        } else {
            service
        };
        let turn = lab.db.append_turn("p1", "test".into(), vec![]).await?;
        let step = service
            .start_step(
                &lab.db,
                rig.config.clone(),
                &runners,
                StepSpawn {
                    output_schema: None,
                    turn_id: turn.id,
                    parent_span_id: None,
                    target: RunTarget {
                        role: Role::Codex,
                        alias: Some("env-sol".into()),
                        effort: None,
                        node: None,
                    },
                    prompt: "check".into(),
                    refs: vec![],
                    profile: RunProfile::ReadOnlyChat,
                    seed: None,
                },
            )
            .await?;
        let result = step.done.await?;
        assert_eq!(
            result.span.state,
            SpanState::Done,
            "{:?}",
            result.span.error_message
        );
        let output = result.final_text.ok_or("output")?;
        let raw = output
            .lines()
            .find_map(|s| s.split_once("B13_RESULT:").map(|(_, json)| json))
            .ok_or("env echo")?;
        let snapshot: Value = serde_json::from_str(raw)?;
        if managed {
            // Wrapped children do not inherit unlisted ambient variables.
            assert!(snapshot[5].is_null(), "{snapshot}");
            let dir = lab
                .paths
                .data_dir
                .join("cli-state")
                .join("env-probe")
                .join(format!("unknown%3A{}", result.span.provider));
            assert!(dir.is_dir());
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                assert_eq!(dir.metadata()?.permissions().mode() & 0o777, 0o700);
            }
            for i in 0..3 {
                assert!(snapshot[i].is_null(), "{snapshot}");
            }
            assert_eq!(snapshot[3], json!(dir));
            assert_ne!(snapshot[4], "bait");
            assert!(snapshot[6].is_null(), "{snapshot}");
        } else {
            assert_eq!(snapshot[5], "retained");
            assert_eq!(snapshot[6], json!(socket));
            for i in [0, 1, 2, 4] {
                assert_eq!(snapshot[i], "bait");
            }
        }
    }
    Ok(())
}
