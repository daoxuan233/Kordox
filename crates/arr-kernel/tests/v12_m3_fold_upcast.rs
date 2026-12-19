use arr_kernel::{
    ipc::dto::OrchestrationState,
    orchestrator::events::{fold, upcast, FoldError, UpcastError},
    storage::repo::run_events::RunEvent,
};
use serde_json::{json, Value};

fn event(seq: i64, wire: &Value) -> RunEvent {
    RunEvent {
        run_id: "r".into(),
        seq,
        kind: wire["kind"].as_str().expect("kind").into(),
        schema_version: wire["schema_version"].as_i64().expect("schema"),
        payload: wire["payload"].clone(),
        idempotency_key: None,
        created_at: 0,
    }
}

#[test]
fn golden_v1_and_fail_closed_on_future_or_unknown() -> Result<(), Box<dyn std::error::Error>> {
    let fixture: Value =
        serde_json::from_str(include_str!("fixtures/v12_m3/events/graph-v1.json"))?;
    let events: Vec<_> = fixture["events"]
        .as_array()
        .ok_or("events")?
        .iter()
        .zip(1..)
        .map(|(row, seq)| event(seq, row))
        .collect();
    let state = fold(None, &events).expect("golden fold");
    assert_eq!(state.state, OrchestrationState::Completed);
    assert_eq!(
        serde_json::to_value(state.graph.ok_or("graph")?.progress)?,
        fixture["progress"]
    );
    let future: Value = serde_json::from_str(include_str!("fixtures/v12_m3/events/future.json"))?;
    assert!(matches!(
        fold(None, &[event(1, &future)]),
        Err(FoldError::Upcast(UpcastError::UnsupportedVersion(99)))
    ));
    assert_eq!(
        upcast("unregistered", 1, json!({})),
        Err(UpcastError::UnknownKind("unregistered".into()))
    );
    assert_eq!(
        upcast("snapshot", 1, json!({"blob":"deadbeef","bytes":20000})),
        Err(UpcastError::InvalidPayload)
    );
    Ok(())
}

#[test]
fn graph_deltas_replay_from_every_checkpoint_over_1024_scenarios() {
    for seed in 1..=1024_u32 {
        let mut stream = vec![event(
            1,
            &json!({"kind":"run.started","schema_version":1,
            "payload":{"engine":"graph","state":"planning"}}),
        )];
        let mut n = seed;
        let mut expected = json!({"version":1,"latest":[null,null],
            "verdicts":[null,null],"rounds":[0],"feedback":{},"failures":{}});
        for seq in 2..=12 {
            n = n.wrapping_mul(1664525).wrapping_add(1013904223);
            let mut delta = json!({});
            if seq == 2 {
                delta = expected.clone();
            } else if n % 2 == 0 {
                expected["latest"][(n as usize >> 8) % 2] = json!(n >> 4);
                delta["latest"] = expected["latest"].clone();
            } else {
                expected["rounds"] = json!([n % 9]);
                delta["rounds"] = expected["rounds"].clone();
            }
            stream.push(event(
                seq,
                &json!({"kind":"graph.progress","schema_version":1,
                "payload":{"progress":delta}}),
            ));
        }
        let whole = fold(None, &stream).expect("full stream");
        let progress =
            serde_json::to_value(&whole.graph.as_ref().expect("graph").progress).expect("progress");
        for (field, value) in expected.as_object().expect("expected") {
            assert_eq!(&progress[field], value, "seed {seed}, field {field}");
        }
        for split in [1, (seed as usize % 11) + 1, 12] {
            let prefix = fold(None, &stream[..split]).expect("prefix");
            let resumed = fold(Some(prefix.clone()), &stream[split..]).expect("suffix");
            assert_eq!(
                serde_json::to_value(&resumed).ok(),
                serde_json::to_value(&whole).ok()
            );
            if prefix.graph.is_none() {
                continue;
            }
            let checkpoint = event(
                prefix.seq + 1,
                &json!({
                    "kind":"snapshot","schema_version":1,"payload":prefix,
                }),
            );
            let decoded = fold(None, &[checkpoint]).expect("snapshot");
            assert_eq!(decoded.seq, prefix.seq + 1);
        }
    }
}
