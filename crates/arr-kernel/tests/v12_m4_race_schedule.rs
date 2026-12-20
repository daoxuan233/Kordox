#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[allow(dead_code)]
#[path = "fixtures/v12_m4/race_schedule/mod.rs"]
mod race;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;
use arr_kernel::ipc::dto::*;
use arr_kernel_api::ErrorCode;
use engine::{Barrier, Rig};
use race::*;
use serde_json::{json, Value};
use support::{Lab, Result};

use arr_kernel_api::companion::{KeepAwake, KeepAwakeGuard};
use rusqlite::params;
use std::{
    sync::{
        atomic::{AtomicI64, Ordering},
        Arc,
    },
    time::Duration,
};

#[tokio::test]
async fn consent_is_atomic_digest_bound_and_ddl_fails_closed() -> Result {
    let lab = Lab::new()?;
    let rig = rig(&lab, Barrier::None)?;
    let req = request()?;
    let engine = &rig.engine;
    let s = engine.race_schedule_upsert(req.clone()).await?;
    let hash = arr_types::jcs::canonical_json(&json!({"spec":req.spec,
        "window":{"daysMask":127,"startMin":1320,"endMin":120,"timeZone":"UTC"},
        "refresh":[],"budget":req.budget,"seats":req.spec.seats}))?;
    use sha2::{Digest, Sha256};
    assert_eq!(s.schedule_digest, hex::encode(Sha256::digest(hash)));
    assert_eq!(s.keep_awake, "unavailable");
    for bad in [
        "{}",
        r#"{"seats":{}}"#,
        r#"{"seats":[0]}"#,
        r#"{"seats":[1,2,3,4,5]}"#,
    ] {
        assert!(lab
            .sql
            .execute("UPDATE race_schedules SET spec_json=?1", [bad])
            .is_err());
    }
    let state = |v: &str| RaceScheduleSetStateReq {
        id: s.id.clone(),
        state: v.into(),
    };
    assert_eq!(
        engine
            .race_schedule_set_state(state("active"))
            .await
            .unwrap_err()
            .code,
        ErrorCode::RunStateStale
    );
    let consent = || RaceScheduleConsentReq {
        id: s.id.clone(),
        expected_digest: s.schedule_digest.clone(),
    };
    lab.sql.execute_batch(
        "CREATE TRIGGER deny_consent BEFORE UPDATE ON race_schedules WHEN NEW.state='active'
        BEGIN SELECT RAISE(ABORT,'test'); END",
    )?;
    assert!(engine.race_schedule_consent(consent()).await.is_err());
    assert_eq!(
        count(
            &lab,
            "SELECT COUNT(*) FROM approval_audit WHERE action='race.schedule.consent'"
        )?,
        0
    );
    lab.sql.execute_batch("DROP TRIGGER deny_consent")?;
    let active = engine.race_schedule_consent(consent()).await?;
    let detail:String=lab.sql.query_row("SELECT detail_json FROM approval_audit WHERE seq=?1 AND tier='t2' AND channel='desktop' AND action='race.schedule.consent'",
        [active.consent_audit_seq],|r|r.get(0))?;
    assert_eq!(
        serde_json::from_str::<Value>(&detail)?,
        json!({"scheduleId":s.id,"scheduleDigest":s.schedule_digest})
    );
    for bad in [None, Some(String::new()), Some("f".repeat(64))] {
        assert!(lab
            .sql
            .execute("UPDATE race_schedules SET consented_digest=?1", [bad])
            .is_err());
    }
    engine.race_schedule_set_state(state("paused")).await?;
    engine.race_schedule_set_state(state("active")).await?;
    let edited = engine
        .race_schedule_upsert(RaceScheduleUpsertReq {
            id: Some(s.id.clone()),
            days_mask: 3,
            ..req
        })
        .await?;
    assert_eq!(edited.state, "draft");
    assert_ne!(edited.schedule_digest, s.schedule_digest);
    assert!(edited.consented_digest.is_none());
    assert_eq!(
        engine
            .race_schedule_consent(consent())
            .await
            .unwrap_err()
            .code,
        ErrorCode::ConfirmDigestMismatch
    );
    assert!(engine
        .race_schedule_set_state(state("active"))
        .await
        .is_err());
    assert_eq!(engine.race_schedule_list("p1".into()).await?.len(), 1);
    Ok(())
}

#[tokio::test]
async fn refresh_midnight_cutoff_sleep_and_clock_rollback() -> Result {
    let lab = Lab::new()?;
    let rig = rig(&lab, Barrier::None)?;
    set(&lab, "2026-01-05T21:30Z")?;
    let mut req = request()?;
    req.refresh = vec![
        RaceRefresh {
            provider: "a".into(),
            minute: 1380,
        },
        RaceRefresh {
            provider: "b".into(),
            minute: 90,
        },
        RaceRefresh {
            provider: "c".into(),
            minute: 700,
        },
    ];
    let s = enable(&rig, req).await?;
    assert_eq!(s.next_fire_at, Some(ms("2026-01-06T01:30Z")?));
    set(&lab, "2026-01-06T01:29:59Z")?;
    tick(&rig).await?;
    assert!(fires(&rig, &s).await?.is_empty());
    set(&lab, "2026-01-06T01:30Z")?;
    tick(&rig).await?;
    let f = fires(&rig, &s).await?;
    assert_eq!(f[0].window_key, KEY);
    assert_eq!(f[0].state, "window_too_short");
    set(&lab, "2026-01-16T03:30Z")?;
    tick(&rig).await?;
    let f = fires(&rig, &s).await?;
    assert_eq!(f.iter().filter(|r| r.state == "missed").count(), 7);
    set(&lab, "2026-01-14T23:23Z")?;
    tick(&rig).await?;
    assert_eq!(fires(&rig, &s).await?.len(), f.len());
    assert_eq!(
        count(
            &lab,
            "SELECT count(*) FROM orchestration_runs WHERE origin_json IS NOT NULL"
        )?,
        0
    );
    Ok(())
}

#[tokio::test]
async fn dst_fold_and_gap_use_one_start_day_key() -> Result {
    for (at, expected) in [
        ("2026-11-01T04:00Z", "2026-11-01T05:30Z"),
        ("2026-03-08T05:00Z", "2026-03-08T07:30Z"),
    ] {
        let lab = Lab::new()?;
        let rig = rig(&lab, Barrier::None)?;
        set(&lab, at)?;
        let start = if at.contains("-11-") { 90 } else { 150 };
        let req = RaceScheduleUpsertReq {
            days_mask: 64,
            time_zone: "America/New_York".into(),
            window_start_min: start,
            window_end_min: 220,
            ..request()?
        };
        let s = enable(&rig, req).await?;
        assert_eq!(s.next_fire_at, Some(ms(expected)?));
        lab.advance(5 * 3_600_000);
        tick(&rig).await?;
        tick(&rig).await?;
        let f = fires(&rig, &s).await?;
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].window_key, &at[..10]);
        assert_eq!(f[0].state, "missed");
    }
    Ok(())
}

fn claim(lab: &Lab, s: &RaceScheduleView) -> Result {
    lab.sql.execute(
        "INSERT INTO race_schedule_fires(schedule_id,window_key,schedule_digest,state,created_at)
        VALUES(?1,?2,?3,'claimed',?4)",
        params![s.id, KEY, s.schedule_digest, s.updated_at],
    )?;
    Ok(())
}

#[tokio::test]
async fn stale_claims_never_start_after_pause_or_cutoff() -> Result {
    let lab = Lab::new()?;
    let rig = rig(&lab, Barrier::None)?;
    set(&lab, "2026-01-05T22:00Z")?;
    let s = enable(&rig, request()?).await?;
    claim(&lab, &s)?;
    rig.engine
        .race_schedule_set_state(RaceScheduleSetStateReq {
            id: s.id.clone(),
            state: "paused".into(),
        })
        .await?;
    let late = enable(&rig, request()?).await?;
    claim(&lab, &late)?;
    set(&lab, "2026-01-06T01:30Z")?;
    tick(&rig).await?;
    assert_eq!(fires(&rig, &s).await?[0].state, "skipped_consent");
    assert_eq!(fires(&rig, &late).await?[0].state, "missed");
    assert_eq!(
        count(
            &lab,
            "SELECT count(*) FROM orchestration_runs WHERE origin_json IS NOT NULL"
        )?,
        0
    );
    Ok(())
}

#[tokio::test]
async fn restart_after_claim_then_after_run_repairs_only_missing_writes() -> Result {
    let (lab, first) = setup(Barrier::None)?;
    let s = enable(&first, request()?).await?;
    claim(&lab, &s)?;
    first.engine.stop().await;
    let restarted = rig(&lab, Barrier::None)?;
    lab.sql.execute_batch("CREATE TRIGGER fail_audit BEFORE INSERT ON approval_audit WHEN NEW.action='race.schedule.fired'
        BEGIN SELECT RAISE(ABORT,'crash'); END")?;
    tick(&restarted).await?;
    assert_eq!(fires(&restarted, &s).await?[0].state, "claimed");
    let run: String = lab.sql.query_row(
        "SELECT id FROM orchestration_runs WHERE json_type(pins_json,'$.raceSchedule')='object'",
        [],
        |r| r.get(0),
    )?;
    restarted.until(&run, |v| v.ended_at.is_some()).await?;
    restarted.engine.stop().await;
    lab.sql.execute_batch("DROP TRIGGER fail_audit")?;
    let restored = rig(&lab, Barrier::None)?;
    set(&lab, "2026-01-06T03:00Z")?;
    tick(&restored).await?;
    tick(&restored).await?;
    assert_eq!(id(&lab)?, run);
    let key = format!("kordox.race_schedule.v1:{}:{KEY}", s.id);
    let (pins, origin): (String, String) = lab.sql.query_row(
        "SELECT pins_json,origin_json FROM orchestration_runs WHERE id=?1",
        [&run],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let pins: Value = serde_json::from_str(&pins)?;
    assert_eq!(
        pins["raceSchedule"],
        json!({"scheduleId":s.id,"consentAuditSeq":s.consent_audit_seq,"windowEndMs":ms("2026-01-06T02:00Z")?})
    );
    let origin: Value = serde_json::from_str(&origin)?;
    assert_eq!(origin["requestId"], key);
    assert_eq!(origin["channel"], "system");
    assert_eq!(
        count(
            &lab,
            "SELECT count(*) FROM orchestration_runs WHERE origin_json IS NOT NULL"
        )?,
        1
    );
    assert_eq!(lab.sql.query_row("SELECT count(*) FROM approval_audit WHERE action='race.schedule.fired' AND request_id=?1",[key],|r|r.get::<_,i64>(0))?,1);
    assert!(restored
        .replay
        .calls
        .lock()
        .map_err(|_| "calls")?
        .is_empty());
    Ok(())
}

struct Awake(Arc<AtomicI64>);
struct Hold(Arc<AtomicI64>);
impl KeepAwake for Awake {
    fn hold(&self, _: &'static str) -> Box<dyn KeepAwakeGuard> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Box::new(Hold(self.0.clone()))
    }
}
impl KeepAwakeGuard for Hold {}
impl Drop for Hold {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

async fn waiting(rig: &Rig, run: &str) -> Result<OrchestrationRunView> {
    rig.until(run, |v| {
        v.decisions
            .iter()
            .any(|d| d.kind == DecisionKind::CapacityExhausted)
    })
    .await
}

#[tokio::test]
async fn capacity_wait_has_system_preconsent_and_window_end_cancels_once() -> Result {
    let (lab, mut rig) = setup(Barrier::None)?;
    block(&lab)?;
    let held = Arc::new(AtomicI64::new(0));
    rig.engine = Arc::new(
        Arc::try_unwrap(rig.engine)
            .map_err(|_| "shared")?
            .with_keep_awake(Arc::new(Awake(held.clone()))),
    );
    let s = enable(&rig, request()?).await?;
    tick(&rig).await?;
    let run = id(&lab)?;
    let v = waiting(&rig, &run).await?;
    assert_eq!(held.load(Ordering::SeqCst), 1);
    assert_eq!(v.decisions[0].state, DecisionState::Resolved);
    let choice:String=lab.sql.query_row("SELECT choice_json FROM decisions WHERE run_id=?1 AND actor='system' AND actor_channel='system'
        AND choice='wait_and_resume'",[&run],|r|r.get(0))?;
    assert_eq!(
        serde_json::from_str::<Value>(&choice)?,
        json!({"resume":{"policy":"on_trigger"},
        "preconsent":{"scheduleId":s.id,"consentAuditSeq":s.consent_audit_seq}})
    );
    set(&lab, "2026-01-06T02:00Z")?;
    tick(&rig).await?;
    tick(&rig).await?;
    let stopped = rig.until(&run, |v| v.ended_at.is_some()).await?;
    assert_eq!(stopped.state, OrchestrationState::Cancelled);
    assert_eq!(stopped.error_message.as_deref(), Some("race_window_ended"));
    // Either or both of the two race seats may record a preconsented capacity wait
    // before window end cancels the run, depending on which seat fails first.
    let anchors: std::collections::BTreeSet<_> = stopped
        .decisions
        .iter()
        .map(|d| d.anchor_span_id.as_deref())
        .collect();
    assert_eq!(anchors.len(), stopped.decisions.len());
    assert!(stopped.decisions.iter().all(|d| {
        d.kind == DecisionKind::CapacityExhausted
            && d.state == DecisionState::Resolved
            && d.choice == Some(DecisionChoiceKind::WaitAndResume)
    }));
    assert!((v.decisions.len()..=2).contains(&stopped.decisions.len()));
    assert_eq!(
        count(
            &lab,
            "SELECT count(*) FROM audit_logs WHERE action='workflow_cancelled' AND actor='system'"
        )?,
        1
    );
    rig.engine.stop().await;
    assert_eq!(held.load(Ordering::SeqCst), 0);
    Ok(())
}

#[tokio::test]
async fn committed_admission_crosses_deadline_before_invoke() -> Result {
    let (lab, first) = setup(Barrier::None)?;
    first.engine.stop().await;
    let sql = std::sync::Mutex::new(rusqlite::Connection::open(&lab.paths.db_path)?);
    let start = ms("2026-01-05T22:00Z")?;
    let end = ms("2026-01-06T02:00Z")?;
    // A second reader sees dispatched_at only once W5 commits. Advance at
    // exactly that point, not at either of the two earlier writer guards.
    let rig = rig_with_clock(&lab, Barrier::None, move || {
        let admitted = sql
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM execution_spans WHERE dispatched_at IS NOT NULL)",
                [],
                |r| r.get::<_, bool>(0),
            )
            .unwrap_or(false);
        if admitted {
            end
        } else {
            start
        }
    })?;
    enable(&rig, request()?).await?;
    tick(&rig).await?;
    let run = id(&lab)?;
    tokio::time::timeout(Duration::from_secs(20),async{
        while count(&lab,"SELECT COUNT(*) FROM execution_spans WHERE dispatched_at IS NOT NULL AND ended_at IS NOT NULL")?==0{
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        Result::Ok(())
    }).await??;
    tick(&rig).await?;
    let v = rig.until(&run, |v| v.ended_at.is_some()).await?;
    assert_eq!(v.error_message.as_deref(), Some("race_window_ended"));
    assert!(rig.replay.calls.lock().map_err(|_| "calls")?.is_empty());
    rig.engine.stop().await;
    Ok(())
}

#[tokio::test]
async fn run_insert_rechecks_consent_and_rolls_back_fresh_session() -> Result {
    let (lab, rig) = setup(Barrier::None)?;
    let s = enable(&rig, request()?).await?;
    lab.sql.execute_batch(
        "CREATE TRIGGER pause_during_admission AFTER INSERT ON sessions
        WHEN NEW.title='Race' BEGIN UPDATE race_schedules SET state='paused'; END",
    )?;
    tick(&rig).await?;
    assert_eq!(fires(&rig, &s).await?[0].state, "skipped_consent");
    assert_eq!(
        count(&lab, "SELECT count(*) FROM sessions WHERE title='Race'")?,
        0
    );
    assert_eq!(
        count(
            &lab,
            "SELECT count(*) FROM orchestration_runs WHERE origin_json IS NOT NULL"
        )?,
        0
    );
    assert_eq!(
        count(
            &lab,
            "SELECT count(*) FROM approval_audit WHERE action='race.schedule.fired'"
        )?,
        0
    );
    Ok(())
}

#[tokio::test]
async fn queued_before_cutoff_cannot_invoke_after_checkout() -> Result {
    let (lab, rig) = setup(Barrier::Checkout)?;
    enable(&rig, request()?).await?;
    tick(&rig).await?;
    let run = id(&lab)?;
    tokio::time::timeout(Duration::from_secs(15), rig.fixture.entered.notified()).await?;
    set(&lab, "2026-01-06T02:00Z")?;
    rig.fixture.release.notify_waiters();
    rig.fixture.release.notify_one();
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            if count(
                &lab,
                "SELECT count(*) FROM execution_spans WHERE ended_at IS NOT NULL",
            )? > 0
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        Result::Ok(())
    })
    .await??;
    tick(&rig).await?;
    let v = rig.until(&run, |v| v.ended_at.is_some()).await?;
    assert_eq!(v.error_message.as_deref(), Some("race_window_ended"));
    assert!(rig.replay.calls.lock().map_err(|_| "calls")?.is_empty());
    assert_eq!(
        count(
            &lab,
            "SELECT count(*) FROM execution_spans WHERE dispatched_at IS NOT NULL"
        )?,
        0
    );
    rig.engine.stop().await;
    Ok(())
}

#[tokio::test]
async fn closed_dag_dispatch_is_never_published() -> Result {
    let (lab, mut rig) = setup(Barrier::None)?;
    let end = ms("2026-01-06T02:00Z")?;
    let time = lab.time.clone();
    rig.engine = Arc::new(
        Arc::try_unwrap(rig.engine)
            .map_err(|_| "shared")?
            .with_emitter(move |_| {
                time.store(end, Ordering::SeqCst);
            }),
    );
    enable(&rig, request()?).await?;
    tick(&rig).await?;
    let run = id(&lab)?;
    let v = rig.until(&run, |v| v.ended_at.is_some()).await?;
    assert_eq!(v.state, OrchestrationState::Cancelled);
    assert!(v.steps.is_empty());
    assert!(rig.replay.calls.lock().map_err(|_| "calls")?.is_empty());
    Ok(())
}

async fn resumed(scheduled: bool) -> Result<Vec<String>> {
    let (lab, rig) = setup(Barrier::None)?;
    block(&lab)?;
    let run = if scheduled {
        enable(&rig, request()?).await?;
        tick(&rig).await?;
        id(&lab)?
    } else {
        rig.engine
            .race_start(rig.config.clone(), request()?.spec)
            .await?
            .run_id
    };
    let parked = waiting(&rig, &run).await?;
    if !scheduled {
        assert_eq!(parked.state, OrchestrationState::AwaitingDecision);
        assert_eq!(parked.decisions[0].state, DecisionState::Pending);
        rig.decide(engine::decision(&parked, "wait_and_resume")?)
            .await?;
    }
    let pending_count = count(
        &lab,
        "SELECT count(*) FROM companion_outbox WHERE kind='decision.pending'",
    )?;
    let resolved_count = count(
        &lab,
        "SELECT count(*) FROM companion_outbox WHERE kind='decision.resolved'",
    )?;
    assert!((1..=2).contains(&pending_count));
    assert!((1..=2).contains(&resolved_count));
    assert!(pending_count >= resolved_count);
    // The reset must not race ahead of the trigger reservation.
    lab.sql.execute_batch(
        "CREATE TRIGGER reset_on_trigger AFTER INSERT ON run_events
        WHEN NEW.kind='resume.triggered' BEGIN DELETE FROM quota_cooldowns; END",
    )?;
    let trigger = || async {
        rig.engine
            .wait_and_resume(
                Some(rig.config.clone()),
                OrchWaitAndResumeReq {
                    request_id: arr_kernel::ids::new_id(),
                    run_id: run.clone(),
                },
            )
            .await
    };
    trigger().await?;
    // On fast runners the sibling seat can record quota_exhausted before
    // reset_on_trigger deletes quota_cooldowns; finish its wait/resume too.
    let mut done = None;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    while tokio::time::Instant::now() < deadline {
        let view = lab.db.get_run_view(&run).await?;
        if view.ended_at.is_some() {
            done = Some(view);
            break;
        }
        if view
            .decisions
            .iter()
            .any(|d| d.state == DecisionState::Pending && d.kind == DecisionKind::CapacityExhausted)
        {
            rig.decide(engine::decision(&view, "wait_and_resume")?)
                .await?;
            let _ = trigger().await;
            continue;
        }
        if view
            .steps
            .iter()
            .any(|s| s.state == StepState::Pending && s.span_id.is_some())
            && count(&lab, "SELECT count(*) FROM quota_cooldowns")? == 0
        {
            let _ = trigger().await;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let done = done.ok_or("timed out waiting for resumed race to complete")?;
    assert_eq!(done.state, OrchestrationState::Completed);
    let decisions = count(
        &lab,
        "SELECT count(*) FROM decisions WHERE kind='capacity_exhausted'",
    )?;
    assert!((1..=2).contains(&decisions));
    assert_eq!(
        count(
            &lab,
            "SELECT count(*) FROM companion_outbox WHERE kind='decision.pending'"
        )?,
        decisions
    );
    assert_eq!(
        count(
            &lab,
            "SELECT count(*) FROM companion_outbox WHERE kind='decision.resolved'"
        )?,
        decisions
    );
    let triggers = count(
        &lab,
        "SELECT count(*) FROM run_events WHERE kind='resume.triggered'",
    )?;
    assert!((1..=decisions).contains(&triggers));
    assert_eq!(rig.replay.calls.lock().map_err(|_| "calls")?.len(), 2);
    rig.engine.stop().await;
    let mut stmt = lab
        .sql
        .prepare("SELECT kind FROM companion_outbox WHERE run_id=?1 ORDER BY seq")?;
    let kinds = stmt
        .query_map([run], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<String>>>()?;
    assert!(kinds.iter().all(|s| matches!(
        s.as_str(),
        "decision.pending" | "decision.resolved" | "run.state"
    )));
    Ok(kinds)
}

#[tokio::test]
async fn preconsent_trigger_and_outbox_match_manual_wait() -> Result {
    let scheduled = resumed(true).await?;
    let manual = resumed(false).await?;
    let s_set: std::collections::BTreeSet<_> = scheduled.iter().collect();
    let m_set: std::collections::BTreeSet<_> = manual.iter().collect();
    assert_eq!(s_set, m_set);
    // Strip any extra decision.pending/resolved pair when both seats hit the cooldown.
    fn strip_decisions(kinds: &[String]) -> Vec<&str> {
        kinds
            .iter()
            .map(String::as_str)
            .filter(|k| *k != "decision.pending" && *k != "decision.resolved")
            .collect()
    }
    let s_states = strip_decisions(&scheduled);
    let m_states = strip_decisions(&manual);
    assert_eq!(s_states.first(), m_states.first());
    assert_eq!(s_states.last(), m_states.last());
    assert!(!s_states.is_empty());
    Ok(())
}

#[tokio::test]
async fn manual_race_still_launches_after_the_same_delay() -> Result {
    let (lab, rig) = setup(Barrier::Checkout)?;
    let run = rig
        .engine
        .race_start(rig.config.clone(), request()?.spec)
        .await?
        .run_id;
    for _ in 0..2 {
        tokio::time::timeout(Duration::from_secs(20), rig.fixture.entered.notified()).await?;
        set(&lab, "2026-01-06T02:00Z")?;
        rig.fixture.release.notify_one();
    }
    let v = rig.until(&run, |v| v.ended_at.is_some()).await?;
    assert_eq!(v.state, OrchestrationState::Completed);
    assert_eq!(rig.replay.calls.lock().map_err(|_| "calls")?.len(), 2);
    rig.engine.stop().await;
    Ok(())
}
