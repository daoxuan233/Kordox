#![cfg(feature = "mod-drivers")]

#[path = "../../crates/arr-kernel/tests/fixtures/v12_m4/merge_queue/lab.rs"]
mod lab;

use std::sync::Arc;

use arr_kernel_api::{KernelEvent, TopicPattern};
use lab::{card, Lab, TestResult};

#[tokio::test]
async fn production_kernel_companion_and_queue_share_one_bus() -> TestResult {
    let setup = include_str!("../src/lib.rs");
    let assembly = setup
        .split_once("let queue_events = orchestrator::events::KernelEventSink::new(")
        .ok_or("queue event sink")?
        .1;
    let (sink, assembly) = assembly
        .split_once("OrchestratorEngine::new(")
        .ok_or("engine")?;
    assert!(sink.contains("request.dispatch(kernel.lock().await.events())"));
    let (engine, companion) = assembly
        .split_once("companion_host::Host::start(")
        .ok_or("companion")?;
    assert!(engine.contains(".with_kernel_events(queue_events.clone())"));
    assert!(companion.contains("kernel.events(),"));

    let lab = Lab::new()?;
    let base = lab.revision("", &[("file", b"original")])?;
    let harvest = lab.revision(&base, &[("file", b"new")])?;
    lab.target(&base)?;
    card(&lab.sql, "r1", "TC-01", &[], &base, &harvest)?;
    let before = lab.user_state()?;
    let host = lab.start(Arc::new(arr_drivers::DriversModule), None)?;
    let mut ready = host
        .sink
        .subscribe(TopicPattern::new("kernel.merge.batch_ready"))
        .await?;
    lab.until("EXISTS(SELECT 1 FROM merge_queue_batches WHERE state='ready')")
        .await?;
    let batch: String = lab.value("SELECT id FROM merge_queue_batches")?;
    let events = host.stop().await?;
    assert_eq!(lab.user_state()?, before);
    let expected = |event: &KernelEvent| matches!(event,KernelEvent::MergeBatchReady{batch_id,anchor_run_id,entries:1,..} if batch_id==&batch && anchor_run_id=="r1");
    assert_eq!(events.iter().filter(|event| expected(event)).count(), 1);
    assert!(expected(
        &ready
            .recv()
            .await
            .ok_or("missing queue notification")?
            .payload
    ));
    assert!(ready.recv().await.is_none());
    assert_eq!(
        lab.value::<i64>("SELECT count(*) FROM companion_outbox")?,
        1
    );
    assert_eq!(
        lab.value::<String>("SELECT kind FROM companion_outbox")?,
        "merge.ready"
    );
    Ok(())
}
