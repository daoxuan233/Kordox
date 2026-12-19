#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

use arr_kernel::{
    aliases::model::AliasConfig,
    approval::guard::desktop_owner,
    ipc::dto::{ExeCapsProbeReq, OrchestrationState, Role, RunTarget, SpanState},
    runner::{
        contract::{ParserId, RawLine, RunProfile},
        local_with_exec,
    },
    runs::{RunService, StepSpawn},
    sandbox::SandboxSeed,
};
use arr_kernel_api::{exec::*, AppError, ErrorCode};
use arr_types::{runner::probe::ErrorHint, ExeCaps, VerifiedBy};
use serde_json::{json, Value};
use std::{collections::BTreeMap, fs, path::Path, sync::Arc};
use support::{Lab, Result as Test};

fn config(program: &Path) -> Test<AliasConfig> {
    let mut raw: Value =
        serde_json::from_str(include_str!("../../../config/model-aliases.e2e.json"))?;
    raw["executables"]["codex"]["command"] = json!(program);
    Ok(serde_json::from_value(raw)?)
}

fn step(turn_id: String, profile: RunProfile) -> StepSpawn {
    StepSpawn {
        output_schema: None,
        turn_id,
        parent_span_id: None,
        target: RunTarget {
            role: Role::Codex,
            alias: Some("sol".into()),
            effort: None,
            node: Some("local".into()),
        },
        prompt: "Review.".into(),
        refs: vec![],
        profile,
        seed: None,
    }
}

// The driver tests exercise the CLI and filesystem. Here vary only the draft
// at the registry boundary, going through the real guarded publication path.
#[derive(Clone, Copy, PartialEq)]
enum Measurement {
    Both,
    EditOnly,
    SandboxOnly,
    WrongDevice,
    OldVersion,
    Replaced,
}

#[async_trait::async_trait]
impl DriverRegistry for Measurement {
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
        _: &dyn ProcessLauncher,
        _: SpawnSpec,
        _: &[ErrorHint],
    ) -> Result<Vec<RawLine>, AppError> {
        unreachable!()
    }
    async fn probe_caps(
        &self,
        _: &dyn ProcessLauncher,
        spec: SpawnSpec,
    ) -> Result<ExeCaps, AppError> {
        assert!(spec.args.iter().any(|a| a == "workspace-write"));
        let mut draft = ExeCaps::default();
        let mut proof = VerifiedBy {
            via: "probe:local".into(),
            at: arr_kernel::clock::now_utc_ms(),
            probe_version: ExeCaps::PROBE_VERSION,
        };
        if *self != Self::SandboxOnly {
            draft.headless_edit.verified = Some(proof.clone());
        }
        match self {
            Self::EditOnly => return Ok(draft),
            Self::WrongDevice => proof.via = "probe:remote:other".into(),
            Self::OldVersion => proof.probe_version -= 1,
            Self::Replaced => {
                assert_eq!(
                    spec.program.file_stem().and_then(|s| s.to_str()),
                    Some("fixture")
                );
                fs::write(spec.program, "new installation")
                    .map_err(|_| AppError::new(ErrorCode::ProcessSpawnFailed, "fixture"))?;
            }
            _ => {}
        }
        draft.sandbox.verified = Some(proof);
        Ok(draft)
    }
}

async fn probe(lab: &Lab, cfg: &AliasConfig, draft: Measurement) -> Result<ExeCaps, AppError> {
    let runners = local_with_exec(ExecServices::new(
        Arc::new(fake_exec::FakeProcessLauncher::default()),
        Arc::new(draft),
    ));
    let req = ExeCapsProbeReq {
        executable_id: "codex".into(),
        device_id: "local".into(),
        alias_id: Some("sol".into()),
        request_id: arr_kernel::ids::new_id(),
        confirm: None,
    };
    let row = lab
        .db
        .exe_caps_probe(desktop_owner(), req, cfg, &runners)
        .await?;
    assert_eq!(lab.db.exe_caps_list().await?[0].caps, row.caps);
    Ok(row.caps)
}

#[tokio::test]
async fn readonly_dispatch_needs_neither_a_caps_row_nor_write_isolation() -> Test {
    let lab = Lab::new()?;
    let cfg = Arc::new(config(&std::env::current_exe()?)?);
    let runs = RunService::new(&lab.paths, |_| {});
    let runners = local_with_exec(fake_exec::fake());
    for edit_only in [false, true] {
        if edit_only {
            let caps = probe(&lab, &cfg, Measurement::EditOnly).await?;
            assert!(caps.can_edit("local") && !caps.sandboxed("local"));
        } else {
            assert!(lab.db.exe_caps_list().await?.is_empty());
        }
        let turn = lab.db.append_turn("p1", "test".into(), vec![]).await?;
        let job = runs
            .start_step(
                &lab.db,
                cfg.clone(),
                &runners,
                step(turn.id, RunProfile::ReadOnlyChat),
            )
            .await?;
        let result = job.done.await?;
        assert_eq!(
            result.span.state,
            SpanState::Done,
            "{:?}",
            result.span.error_message
        );
        let page = lab.db.transcript_page(&job.span_id, None, 1).await?;
        let meta: Value = serde_json::from_str(&page.lines[0].text)?;
        assert_eq!(meta["profile"], json!(RunProfile::ReadOnlyChat));
        assert_eq!(
            Path::new(meta["cwd"].as_str().ok_or("cwd")?),
            lab.paths.temp_dir.join(&job.span_id).join("work")
        );
        let args = meta["argv"].as_array().ok_or("argv")?;
        assert!(args.iter().any(|a| a == "read-only"));
        assert!(!args.iter().any(|a| a == "workspace-write"));

        let mut write = step("p1".into(), RunProfile::SandboxWrite);
        write.seed = Some(SandboxSeed {
            run_id: lab.runs[0].clone(),
            project_root: lab.root.clone(),
            card_key: "TC-01".into(),
            attempt: 1,
            base_head: None,
            write_scope: vec!["edit.txt".into()],
        });
        assert_eq!(
            runs.start_step(&lab.db, cfg.clone(), &runners, write)
                .await
                .err()
                .map(|e| e.code),
            Some(ErrorCode::ExecutionModeForbidden)
        );
    }
    Ok(())
}

#[tokio::test]
async fn readonly_cannot_smuggle_workspace_write_even_after_a_successful_probe() -> Test {
    let lab = Lab::new()?;
    let mut cfg = config(&std::env::current_exe()?)?;
    assert!(probe(&lab, &cfg, Measurement::Both)
        .await?
        .sandboxed("local"));
    let exe = cfg.executables.get_mut("codex").ok_or("driver")?;
    exe.profiles
        .get_mut("readonly-chat")
        .ok_or("profile")?
        .extra_args = vec!["--sandbox".into(), "workspace-write".into()];
    let runs = RunService::new(&lab.paths, |_| {});
    let runners = local_with_exec(fake_exec::fake());
    let result = runs
        .start_step(
            &lab.db,
            Arc::new(cfg),
            &runners,
            step("p1".into(), RunProfile::ReadOnlyChat),
        )
        .await;
    assert_eq!(
        result.err().map(|e| e.code),
        Some(ErrorCode::ExecutionModeForbidden)
    );
    Ok(())
}

#[tokio::test]
async fn measured_native_carrier_reaches_write_dispatch() -> Test {
    let lab = Lab::new()?;
    let rig = engine::Rig::new(&lab, engine::Barrier::None)?;
    lab.sql.execute("DELETE FROM exe_caps", [])?;
    let caps = probe(&lab, &rig.config, Measurement::Both).await?;
    assert!(caps.sandboxed("local"));
    let run = rig.start(&lab, true, false, true).await?;
    let view = rig
        .until(&run, |v| {
            v.ended_at.is_some() || v.state == OrchestrationState::AwaitingDecision
        })
        .await?;
    rig.engine.stop().await;
    assert_eq!(
        rig.replay.calls.lock().map_err(|_| "calls")?.len(),
        1,
        "{:?}",
        view.error_message
    );
    Ok(())
}

#[tokio::test]
async fn only_matching_boundary_and_edit_proofs_survive_publication_and_reprobe() -> Test {
    let lab = Lab::new()?;
    let cfg = config(&std::env::current_exe()?)?;
    for negative in [
        Measurement::EditOnly,
        Measurement::SandboxOnly,
        Measurement::WrongDevice,
        Measurement::OldVersion,
    ] {
        let caps = probe(&lab, &cfg, Measurement::Both).await?;
        assert!(caps.can_edit("local") && caps.sandboxed("local"));
        assert!(!caps.sandboxed("other"));
        let caps = probe(&lab, &cfg, negative).await?;
        assert!(caps.sandbox.verified.is_none());
    }
    assert!(lab
        .db
        .verify_approval_audit_chain()
        .await?
        .first_broken_seq
        .is_none());
    Ok(())
}

#[tokio::test]
async fn replacing_the_same_local_path_invalidates_pending_and_stored_proofs() -> Test {
    let lab = Lab::new()?;
    let program = lab
        .paths
        .data_dir
        .join(format!("fixture{}", std::env::consts::EXE_SUFFIX));
    fs::write(&program, "v1")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&program, fs::Permissions::from_mode(0o700))?;
    }
    let cfg = config(&program)?;
    assert_eq!(
        probe(&lab, &cfg, Measurement::Replaced)
            .await
            .unwrap_err()
            .code,
        ErrorCode::InvalidArgument
    );
    assert!(lab.db.exe_caps_list().await?.is_empty());
    assert!(probe(&lab, &cfg, Measurement::Both)
        .await?
        .sandboxed("local"));
    fs::write(program, "v3")?;
    let caps = &lab.db.exe_caps_list().await?[0].caps;
    assert!(!caps.can_edit("local") && !caps.sandboxed("local"));
    Ok(())
}
