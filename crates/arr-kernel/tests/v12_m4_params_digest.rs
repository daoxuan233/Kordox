use std::collections::BTreeSet;

use arr_ccp::wire::*;
use arr_kernel::approval::params_digest::{normalize, params_digest};
use arr_kernel_api::ErrorCode;
use serde_json::{json, Value};

fn accepts(method: &str, params: Value) -> bool {
    match method {
        MergePreviewParams::NAME => serde_json::from_value::<MergePreviewParams>(params).is_ok(),
        MergeQueueGetParams::NAME => serde_json::from_value::<MergeQueueGetParams>(params).is_ok(),
        MergeQueueApplyParams::NAME => {
            serde_json::from_value::<MergeQueueApplyParams>(params).is_ok()
        }
        RaceReportGetParams::NAME => serde_json::from_value::<RaceReportGetParams>(params).is_ok(),
        MemoryCandidatesListParams::NAME => {
            serde_json::from_value::<MemoryCandidatesListParams>(params).is_ok()
        }
        MemoryCandidateResolveParams::NAME => {
            serde_json::from_value::<MemoryCandidateResolveParams>(params).is_ok()
        }
        _ => panic!("unexpected method: {method}"),
    }
}

#[test]
fn shared_digest_vectors() -> Result<(), Box<dyn std::error::Error>> {
    let vectors: Value =
        serde_json::from_str(include_str!("fixtures/v12_m4/params-digest-m4.json"))?;
    assert_eq!(vectors["schema"], "kordox.ccp-params/1");
    let expected = BTreeSet::from([
        "merge.preview",
        "merge.queue.get",
        "merge.queue.apply",
        "race.report.get",
        "memory.candidates.list",
        "memory.candidate.resolve",
    ]);
    for (group, valid) in [("cases", true), ("invalid", false)] {
        let mut covered = BTreeSet::new();
        for row in vectors[group].as_array().ok_or("missing cases")? {
            let method = row["method"].as_str().ok_or("method")?;
            let params = &row["params"];
            covered.insert(method);
            assert_eq!(accepts(method, params.clone()), valid, "{row}");
            if valid {
                assert_eq!(normalize(method, params)?, row["normalized"], "{row}");
                let hash = params_digest(method, params)?;
                assert_eq!(hex::encode(hash), row["params_digest_hex"], "{row}");
                if method == "merge.queue.apply" {
                    for key in [
                        "expectedBatchDigest",
                        "expectedTargetHead",
                        "expectedTargetState",
                        "idempotencyKey",
                    ] {
                        let mut changed = params.clone();
                        changed[key] = json!("changed");
                        assert_ne!(params_digest(method, &changed)?, hash, "{key}");
                    }
                }
            } else {
                assert_eq!(
                    normalize(method, params).unwrap_err().code,
                    ErrorCode::InvalidArgument
                );
                assert_eq!(
                    params_digest(method, params).unwrap_err().code,
                    ErrorCode::InvalidArgument
                );
            }
        }
        assert_eq!(covered, expected, "{group}");
    }
    for method in METHODS {
        normalize(method.name, &json!({}))?;
    }
    Ok(())
}
