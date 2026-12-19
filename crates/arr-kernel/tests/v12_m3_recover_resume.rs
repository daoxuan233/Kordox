#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[path = "fixtures/v12_m3/resume/mod.rs"]
mod resume;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;
use support::{Lab, Result};

use arr_kernel::{
    ipc::dto::{DecisionKind, OrchestrationState, SpanState},
    storage::Storage,
};
use std::{collections::HashSet, fs, time::Duration};

#[tokio::test]
async fn seeded_power_cuts_rerun_from_boundary_without_replaying_events() -> Result {
    let mut seed = 0xb13_0013_u64;
    let mut cuts = HashSet::new();
    while cuts.len() < 50 {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
        let cut = 1 + ((seed >> 32) % 128) as usize;
        if !cuts.insert(cut) {
            continue;
        }
        let mut lab = Lab::new()?;
        let file = lab.root.join("preserved.txt");
        fs::write(&file, seed.to_string())?;
        let (first, stream) = resume::rig(&lab, Some(cut))?;
        let run = first.start(&lab, true, false, false).await?;
        tokio::time::timeout(Duration::from_secs(10), stream.reached.notified()).await?;
        first.engine.stop().await;
        let original = lab.db.get_run_view(&run).await?.steps[0]
            .span_id
            .clone()
            .ok_or("first")?;
        let session = |id: &str| {
            lab.sql.query_row(
            "SELECT cli_session_ref,cli_session_binding_json,resumed_from_span_id FROM execution_spans WHERE id=?1",
            [id],|r|Ok((r.get::<_,Option<String>>(0)?,r.get::<_,Option<String>>(1)?,r.get::<_,Option<String>>(2)?)))
        };
        let old = session(&original)?;
        assert_eq!(old.0.as_ref(), (cut >= 3).then_some(&original));
        lab.db = Storage::init(&lab.paths)?;
        assert_eq!(session(&original)?, old);
        assert_eq!(
            lab.db.get_span(&original).await?.ok_or("span")?.view.state,
            SpanState::Interrupted
        );
        let (second, _) = resume::rig(&lab, None)?;
        let pending = second
            .until(&run, |v| v.state == OrchestrationState::AwaitingDecision)
            .await?;
        let restart = pending
            .decisions
            .iter()
            .find(|d| d.kind == DecisionKind::AppRestarted)
            .ok_or("restart")?;
        assert!(!restart.options[0].requires_confirm);
        second.decide(engine::decision(&pending, "resume")?).await?;
        let done = second.until(&run, |v| v.ended_at.is_some()).await?;
        second.engine.stop().await;
        assert_eq!(done.state, OrchestrationState::Completed);
        let fresh = done
            .steps
            .last()
            .and_then(|s| s.span_id.as_ref())
            .ok_or("new")?;
        assert_ne!(fresh, &original);
        let (session_ref, binding, source) = session(fresh)?;
        assert_eq!(source, None);
        assert_eq!(session_ref.as_ref(), Some(fresh));
        assert_eq!(fs::read_to_string(file)?, seed.to_string());
        let mut keys = HashSet::new();
        let events = lab.db.events_since(&run, 0, 1000).await?;
        let mut bound = 0;
        let interruption = events
            .iter()
            .find(|e| e.kind == "run.interrupted")
            .ok_or("missing W8")?;
        assert_eq!(
            interruption.payload["running"][&done.steps[0].id].as_str(),
            (cut >= 3).then_some(original.as_str())
        );
        for (i, event) in events.iter().enumerate() {
            assert_eq!(event.seq, i as i64 + 1);
            if let Some(key) = &event.idempotency_key {
                assert!(keys.insert(key));
            }
            if event.kind == "step.session_bound" {
                bound += 1;
                assert!(event.payload.get("resumed_from_span_id").is_none());
                assert_eq!(event.payload["session_ref"], event.payload["span_id"]);
                if event.payload["span_id"] == *fresh {
                    assert_eq!(
                        event.payload["binding"],
                        serde_json::from_str::<serde_json::Value>(
                            binding.as_deref().ok_or("binding")?
                        )?
                    );
                }
            }
        }
        assert_eq!(bound, 1 + usize::from(cut >= 3));
    }
    Ok(())
}

#[tokio::test]
async fn legacy_remote_interruption_still_requires_user_confirmation() -> Result {
    let mut lab = Lab::new()?;
    let (first, stream) = resume::rig(&lab, Some(3))?;
    let run = first.start(&lab, false, false, false).await?;
    tokio::time::timeout(Duration::from_secs(10), stream.reached.notified()).await?;
    first.engine.stop().await;
    lab.sql.execute("UPDATE execution_spans SET runner='ssh' WHERE state='running' AND turn_id=(SELECT turn_id FROM orchestration_runs WHERE id=?1)",[&run])?;
    lab.db = Storage::init(&lab.paths)?;
    let restored = engine::Rig::new(&lab, engine::Barrier::None)?;
    let view = restored
        .until(&run, |v| v.state == OrchestrationState::AwaitingDecision)
        .await?;
    let d = view
        .decisions
        .iter()
        .find(|d| d.kind == DecisionKind::AppRestarted)
        .ok_or("decision")?;
    assert!(d.options[0].requires_confirm);
    // Exercise F-11 itself, not just the option bit which short-circuits it.
    lab.sql.execute("UPDATE decisions SET options_json=json_set(options_json,'$[0].requiresConfirm',json('false')) WHERE id=?1",[&d.id])?;
    let result = restored.decide(engine::decision(&view, "resume")?).await;
    restored.engine.stop().await;
    let error = result.err().ok_or("remote replay without confirmation")?;
    assert_eq!(
        error
            .downcast_ref::<arr_kernel::error::AppError>()
            .ok_or("typed error")?
            .code,
        arr_kernel::error::ErrorCode::ConfirmationRequired
    );
    assert!(restored.replay.calls.lock().map_err(|_| "lock")?.is_empty());
    Ok(())
}
