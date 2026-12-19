use crate::{
    engine::{self, Barrier, Rig},
    support::{Lab, Result},
};
use arr_kernel::ipc::dto::*;
use arr_kernel::{
    orchestrator::OrchestratorEngine,
    runner::contract::{
        AbortReason, AgentEventStream, AgentInvokeRequest, ExecutionHandle, RunnerSet, Transport,
    },
};
use arr_kernel_api::AppError;
use arr_kernel_api::TestOnly;
use serde_json::json;
use std::sync::{atomic::Ordering, Arc};

// The M2 fixture writes the same source.txt on every invocation. Give each
// contestant a distinct output so both fixture harvests can be cherry-picked.
struct UniqueWrites(Arc<engine::Replay>);
#[async_trait::async_trait]
impl Transport for UniqueWrites {
    fn id(&self) -> &str {
        self.0.id()
    }
    async fn health_check(&self) -> std::result::Result<Vec<NodeStatus>, AppError> {
        self.0.health_check().await
    }
    async fn abort(
        &self,
        h: &ExecutionHandle,
        r: AbortReason,
    ) -> std::result::Result<(), AppError> {
        self.0.abort(h, r).await
    }
    async fn invoke(
        &self,
        req: AgentInvokeRequest,
    ) -> std::result::Result<AgentEventStream, AppError> {
        let file = req.cwd.join("source.txt");
        let target = req.cwd.join(&req.span_id);
        let stream = self.0.invoke(req).await?;
        std::fs::rename(file, target).map_err(|_| {
            AppError::new(arr_kernel_api::ErrorCode::InvalidArgument, "fixture output")
        })?;
        Ok(stream)
    }
}

pub const HASH: &str = "a86cf87dfb7fbc153621d8e3ee119333093302471be90e72c6dbbfdb8e4fa5f3";
pub const KEY: &str = "2026-01-05";

pub fn ms(t: &str) -> Result<i64> {
    Ok(t.parse::<jiff::Timestamp>()?.as_millisecond())
}

pub fn set(lab: &Lab, t: &str) -> Result {
    lab.time.store(ms(t)?, Ordering::SeqCst);
    Ok(())
}

pub fn setup(barrier: Barrier) -> Result<(Lab, Rig)> {
    let lab = Lab::new()?;
    set(&lab, "2026-01-05T22:00Z")?;
    engine::git(&lab.root, None, &["init"])?;
    engine::git(
        &lab.root,
        None,
        &["config", "--local", "core.autocrlf", "false"],
    )?;
    engine::git(&lab.root, None, &["commit", "--allow-empty", "-m", "base"])?;
    let rig = rig(&lab, barrier)?;
    Ok((lab, rig))
}

pub fn rig(lab: &Lab, barrier: Barrier) -> Result<Rig> {
    let time = lab.time.clone();
    rig_with_clock(lab, barrier, move || time.load(Ordering::SeqCst))
}

pub fn rig_with_clock(
    lab: &Lab,
    barrier: Barrier,
    clock: impl Fn() -> i64 + Send + Sync + 'static,
) -> Result<Rig> {
    let mut rig = Rig::new(lab, barrier)?;
    let runners = RunnerSet::with_local(Arc::new(UniqueWrites(rig.replay.clone())))
        .with_exec(crate::fake_exec::fake());
    rig.engine = Arc::new(
        OrchestratorEngine::new(lab.db.clone(), rig.services(lab).runs, runners)
            .with_write_locks(rig.locks.clone())
            .with_race_clock(TestOnly::new(), clock),
    );
    Ok(rig)
}

pub fn request() -> Result<RaceScheduleUpsertReq> {
    let budget = json!({"v":2,"maxTokens":1000,"maxCostMicros":3000,"warnRatio":0.7});
    Ok(serde_json::from_value(
        json!({"projectId":"p1","daysMask":127,"windowStartMin":1320,"windowEndMin":120,
        "timeZone":"UTC","refresh":[],"budget":budget,
        "spec":{"projectId":"p1","prompt":"change","refs":[],"budget":budget,
        "seats":[{"seatId":"a","model":"sol"},{"seatId":"b","model":"sol"}]}}),
    )?)
}

pub async fn enable(rig: &Rig, req: RaceScheduleUpsertReq) -> Result<RaceScheduleView> {
    let s = rig.engine.race_schedule_upsert(req).await?;
    Ok(rig
        .engine
        .race_schedule_consent(RaceScheduleConsentReq {
            id: s.id,
            expected_digest: s.schedule_digest,
        })
        .await?)
}

pub async fn tick(rig: &Rig) -> Result {
    Ok(rig
        .engine
        .race_tick_for_test(TestOnly::new(), rig.config.clone())
        .await?)
}

pub fn id(lab: &Lab) -> Result<String> {
    Ok(lab.sql.query_row(
        "SELECT run_id FROM race_schedule_fires WHERE state='fired'",
        [],
        |r| r.get(0),
    )?)
}

pub async fn fires(rig: &Rig, s: &RaceScheduleView) -> Result<Vec<RaceScheduleFireView>> {
    Ok(rig
        .engine
        .race_schedule_fires(RaceScheduleFiresReq {
            schedule_id: s.id.clone(),
            cursor: None,
        })
        .await?
        .items)
}

pub fn count(lab: &Lab, sql: &str) -> Result<i64> {
    Ok(lab.sql.query_row(sql, [], |r| r.get(0))?)
}

pub fn block(lab: &Lab) -> Result {
    lab.sql.execute("INSERT INTO quota_cooldowns VALUES ('unknown:openai','openai','quota_exhausted',NULL,1,1,NULL)",[])?;
    Ok(())
}
