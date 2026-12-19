#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

use arr_kernel::runner::contract::{ParserId, RawLine};
use arr_kernel::{ipc::dto::*, storage::repo::spans::SessionBinding};
use arr_kernel_api::{exec::*, AppError};
use arr_types::runner::probe::ErrorHint;
use std::sync::Arc;
use support::{Lab, Result};

struct ProbeDriver(bool);

#[async_trait::async_trait]
impl DriverRegistry for ProbeDriver {
    fn drivers(
        &self,
    ) -> std::result::Result<std::collections::BTreeMap<String, serde_json::Value>, AppError> {
        fake_exec::FakeDriverRegistry.drivers()
    }
    fn parser(&self, id: ParserId) -> Box<dyn StreamParser> {
        fake_exec::FakeDriverRegistry.parser(id)
    }
    fn successful_reply(&self, _: ParserId, lines: &[RawLine]) -> bool {
        self.0 && !lines.is_empty()
    }
    async fn probe(
        &self,
        launcher: &dyn ProcessLauncher,
        spec: SpawnSpec,
        hints: &[ErrorHint],
    ) -> std::result::Result<Vec<RawLine>, AppError> {
        fake_exec::FakeDriverRegistry
            .probe(launcher, spec, hints)
            .await
    }
}

async fn parked(
    lab: &Lab,
    sandbox: bool,
    fail_probe: bool,
) -> Result<(engine::Rig, OrchestrationRunView)> {
    let mut rig = engine::Rig::new(lab, engine::Barrier::None)?;
    Arc::make_mut(&mut rig.config)
        .aliases
        .get_mut("sol")
        .ok_or("sol")?
        .account = Some("fixture".into());
    if sandbox {
        lab.sql.execute(
            "UPDATE exe_caps SET caps_json=json_set(caps_json,
            '$.sandbox.declared',json_object('kind','wrappable'))",
            [],
        )?;
    } else {
        let scope =
            SessionBinding::quota_scope(&lab.paths.data_dir, "openai", Some("fixture"), None)?;
        lab.sql.execute(
            "INSERT INTO quota_cooldowns VALUES (?1,'openai','quota_exhausted',NULL,1,1,NULL)",
            [&scope],
        )?;
    }
    let services = rig.services(lab);
    let exec = ExecServices::new(
        Arc::new(fake_exec::FakeProcessLauncher::default()),
        Arc::new(ProbeDriver(!fail_probe)),
    );
    rig.engine = Arc::new(arr_kernel::orchestrator::OrchestratorEngine::new(
        lab.db.clone(),
        services.runs,
        services.runners.with_exec(exec),
    ));
    let run = rig.start(lab, true, false, false).await?;
    let waiting = rig
        .until(&run, |v| v.state == OrchestrationState::AwaitingDecision)
        .await?;
    let span = waiting.steps[0].span_id.as_ref().ok_or("span")?;
    lab.sql
        .execute("UPDATE quota_cooldowns SET source_span_id=?1", [span])?;
    rig.decide(engine::decision(&waiting, "wait_and_resume")?)
        .await?;
    Ok((rig, waiting))
}

#[tokio::test]
async fn a_probe_success_is_idempotent_and_uses_w5() -> Result {
    let lab = Lab::new()?;
    let (rig, waiting) = parked(&lab, false, false).await?;
    let run = waiting.id;
    let req = OrchWaitAndResumeReq {
        request_id: arr_kernel::ids::new_id(),
        run_id: run.clone(),
    };
    rig.engine
        .wait_and_resume(Some(rig.config.clone()), req.clone())
        .await?;
    let done = rig.until(&run, |v| v.ended_at.is_some()).await?;
    rig.engine
        .wait_and_resume(Some(rig.config.clone()), req)
        .await?;
    assert_eq!(done.state, OrchestrationState::Completed);
    let count = |sql| lab.sql.query_row(sql, [], |r| r.get::<_, i64>(0));
    assert_eq!(count("SELECT count(*) FROM cli_probes WHERE live=1")?, 1);
    assert_eq!(count("SELECT count(*) FROM quota_cooldowns")?, 0);
    let events = lab.db.events_since(&run, 0, 200).await?;
    assert_eq!(
        events
            .iter()
            .filter(|e| e.kind == "step.dispatched")
            .count(),
        1
    );
    rig.engine.stop().await;
    Ok(())
}

#[tokio::test]
async fn a_failed_probe_stays_parked_even_when_the_request_is_replayed() -> Result {
    let lab = Lab::new()?;
    let (rig, waiting) = parked(&lab, false, true).await?;
    let req = OrchWaitAndResumeReq {
        request_id: arr_kernel::ids::new_id(),
        run_id: waiting.id.clone(),
    };
    for _ in 0..2 {
        let view = rig
            .engine
            .wait_and_resume(Some(rig.config.clone()), req.clone())
            .await?;
        assert_eq!(view.steps[0].state, StepState::Pending);
    }
    let count = |sql| lab.sql.query_row(sql, [], |r| r.get::<_, i64>(0));
    assert_eq!(
        count("SELECT count(*) FROM cli_probes WHERE live=1 AND ok=0")?,
        1
    );
    assert_eq!(count("SELECT count(*) FROM quota_cooldowns")?, 1);
    rig.engine.stop().await;
    Ok(())
}

#[tokio::test]
async fn an_unknown_policy_reopens_without_probing() -> Result {
    let lab = Lab::new()?;
    let (rig, waiting) = parked(&lab, false, false).await?;
    lab.sql.execute(
        "UPDATE decisions SET choice_json=json_set(choice_json,'$.resume.policy','future')
         WHERE id=?1",
        [&waiting.decisions[0].id],
    )?;
    let req = OrchWaitAndResumeReq {
        request_id: arr_kernel::ids::new_id(),
        run_id: waiting.id.clone(),
    };
    let _ = rig
        .engine
        .wait_and_resume(Some(rig.config.clone()), req)
        .await;
    let pending = rig
        .until(&waiting.id, |view| {
            view.decisions
                .iter()
                .any(|d| d.state == DecisionState::Pending)
        })
        .await?;
    assert_eq!(pending.state, OrchestrationState::AwaitingDecision);
    let probes = lab
        .sql
        .query_row("SELECT count(*) FROM cli_probes WHERE live=1", [], |r| {
            r.get::<_, i64>(0)
        })?;
    assert_eq!(probes, 0);
    rig.engine.stop().await;
    Ok(())
}

#[tokio::test]
async fn sandbox_wait_requires_the_explicit_trigger_even_after_caps_recover() -> Result {
    let lab = Lab::new()?;
    let (rig, waiting) = parked(&lab, true, false).await?;
    assert_eq!(waiting.decisions[0].kind, DecisionKind::SandboxUnavailable);
    lab.sql.execute("UPDATE exe_caps SET caps_json=json_set(caps_json,'$.sandbox.declared',
         json_object('kind','native','name','workspace-write','flags',json_array('--sandbox','workspace-write')))", [])?;
    rig.engine.node_status_updated();
    assert!(rig.replay.calls.lock().map_err(|_| "calls")?.is_empty());
    rig.engine
        .wait_and_resume(
            Some(rig.config.clone()),
            OrchWaitAndResumeReq {
                request_id: arr_kernel::ids::new_id(),
                run_id: waiting.id.clone(),
            },
        )
        .await?;
    let done = rig
        .until(&waiting.id, |view| view.ended_at.is_some())
        .await?;
    assert_eq!(done.state, OrchestrationState::Completed);
    assert_eq!(rig.replay.calls.lock().map_err(|_| "calls")?.len(), 1);
    rig.engine.stop().await;
    Ok(())
}
