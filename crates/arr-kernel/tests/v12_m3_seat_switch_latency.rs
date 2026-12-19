#[allow(dead_code)]
#[path = "v12_m3_cross_node_switch.rs"]
mod cross_node;
use arr_kernel::ipc::dto::OrchestrationState;
use cross_node::harness::{assert_writer_continuity, run, run_writer, Target, Writer};
use cross_node::support;

#[tokio::test]
async fn v3_07_local_and_cross_node_dispatch_p95() -> support::Result {
    let mut retain_samples = Vec::new();
    for (mode, target) in [("local", Target::Local), ("cross-node", Target::Modern)] {
        let mut samples = Vec::new();
        for n in 0..20 {
            let lab = support::Lab::new()?;
            let (view, retention_ms) = if matches!(target, Target::Local) {
                let (view, _, trace) = run_writer(&lab, target, Writer::Dirty).await?;
                let elapsed = assert_writer_continuity(&lab, &view, &trace, Writer::Dirty).await?;
                retain_samples.push(elapsed);
                (view, Some(elapsed))
            } else {
                (run(&lab, target).await?.0, None)
            };
            assert_eq!(view.state, OrchestrationState::Completed);
            let events = lab.db.events_since(&view.id, 0, 200).await?;
            let event = |kind| events.iter().find(|e| e.kind == kind).ok_or(kind);
            let failed = event("step.failed")?;
            let cooled = event("quota.cooled")?;
            let switched = event("seat.switched")?;
            let dispatch = events
                .iter()
                .find(|e| e.kind == "step.dispatched" && e.seq > failed.seq)
                .ok_or("second dispatch")?;
            let latency = dispatch.created_at.saturating_sub(failed.created_at).max(0);
            assert_eq!(switched.payload["latency_ms"], latency);
            assert_eq!(switched.schema_version, 1);
            assert!(arr_kernel::orchestrator::events::fold(None, &events).is_ok());
            for step in &view.steps {
                let span_id = step.span_id.clone().ok_or("span")?;
                let page = lab.db.transcript_page(&span_id, None, 100).await?;
                assert!(!page.lines.is_empty());
                assert!(page.lines.windows(2).all(|p| p[1].seq == p[0].seq + 1));
            }
            let summary =
                arr_kernel::orchestrator::events::project(switched).ok_or("projection")?;
            assert_eq!(summary.kind, "run.state");
            assert!(summary.summary_json.len() <= 2048);
            assert!(summary.summary_json.contains("seat_switched"));
            assert!(!summary.summary_json.contains("private-account"));
            let queued = events
                .iter()
                .find(|e| e.kind == "step.queued" && e.seq > failed.seq)
                .ok_or("second queue")?;
            let retain =
                retention_ms.map_or_else(|| "n/a (read-only)".into(), |ms| format!("{ms} ms"));
            println!("{mode} sample {}: {latency} ms; retain + harvest={retain}, W6={} ms, failure-to-queue={} ms, queue-to-W5={} ms",
                n + 1, cooled.created_at - failed.created_at,
                queued.created_at - failed.created_at, dispatch.created_at - queued.created_at);
            samples.push(latency);
        }
        samples.sort_unstable();
        assert!(samples[18] <= 5_000, "{mode} samples: {samples:?}");
        println!("{mode} P95={} ms", samples[18]);
    }
    assert!(
        retain_samples.iter().all(|ms| *ms <= 1_500),
        "retain + harvest samples: {retain_samples:?}"
    );
    Ok(())
}

#[tokio::test]
async fn clean_and_direct_writer_checkpoints_are_safe_to_resume() -> support::Result {
    for writer in [Writer::Clean, Writer::Direct] {
        let lab = support::Lab::new()?;
        let (view, _, trace) = run_writer(&lab, Target::Local, writer).await?;
        assert_writer_continuity(&lab, &view, &trace, writer).await?;
    }
    Ok(())
}
