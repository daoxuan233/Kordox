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

use arr_kernel::{ipc::dto::OrchestrationState, runner::contract::AgentEvent};
use serde_json::Value;

#[tokio::test]
async fn pump_keeps_first_binding_and_forwarding_even_on_write_failure() -> Result {
    for inject in [false, true] {
        let lab = Lab::new()?;
        if inject {
            // Only fail the first nonempty value. A later ID must not take its place.
            lab.sql.execute_batch("CREATE TRIGGER refuse_w7 BEFORE INSERT ON run_events
                WHEN NEW.kind='step.session_bound' AND json_extract(NEW.payload_json,'$.session_ref')<>'later'
                BEGIN SELECT RAISE(ABORT,'w7'); END;")?;
        }
        let (rig, stream) = resume::rig(&lab, None)?;
        let run = rig.start(&lab, true, false, false).await?;
        let done = rig.until(&run, |v| v.ended_at.is_some()).await?;
        rig.engine.stop().await;
        assert_eq!(done.state, OrchestrationState::Completed);
        let id = done.steps[0].span_id.as_deref().ok_or("span")?;
        let (session, binding): (Option<String>, Option<String>) = lab.sql.query_row(
            "SELECT cli_session_ref,cli_session_binding_json FROM execution_spans WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert_eq!(session.as_deref(), (!inject).then_some(id));
        if inject {
            assert!(binding.is_none());
        } else {
            let binding: Value = serde_json::from_str(binding.as_deref().ok_or("binding")?)?;
            assert_eq!(binding["driverId"], "codex");
            assert_eq!(binding["deviceId"], "local");
            assert!(binding["quotaScope"]
                .as_str()
                .is_some_and(|s| s.starts_with("unknown:")));
        }
        let log = stream.seen.lock().map_err(|_| "log")?;
        assert_eq!(log.len(), 6);
        for (i, expected) in [None, Some(""), Some(id), Some("later")]
            .into_iter()
            .enumerate()
        {
            assert_eq!(log[i].0, i as u64 + 1);
            assert!(
                matches!(&log[i].1, AgentEvent::SessionStarted{session_ref} if session_ref.as_deref()==expected)
            );
        }
        assert!(matches!(log[4].1, AgentEvent::Usage { .. }));
        assert!(matches!(log[5].1, AgentEvent::Result { .. }));
    }
    Ok(())
}

#[test]
fn canonical_binding_has_a_stable_key_order() -> Result {
    assert_eq!(
        resume::binding().canonical()?,
        r#"{"deviceId":"local","driverId":"demo","quotaScope":"label:team","stateDir":"fingerprint"}"#
    );
    Ok(())
}
