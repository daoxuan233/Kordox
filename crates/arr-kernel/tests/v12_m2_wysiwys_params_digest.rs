use arr_ccp::{
    jcs::canonical_json,
    wire::{DecisionResolveParams, JsonRpcRequest},
};
use arr_kernel::approval::{
    confirm,
    params_digest::{normalize, params_digest},
};
use arr_kernel::companion::router::{review_for_test, summary_for_test};
use arr_kernel_api::{ConfirmReason, TestOnly, Tier};
use serde_json::{json, Value};

type Result = std::result::Result<(), Box<dyn std::error::Error>>;

#[test]
fn recompute_shared_vectors() -> Result {
    let vectors: Value =
        serde_json::from_str(include_str!("fixtures/v12_m2/params-digest-v1.json"))?;
    for case in vectors["cases"].as_array().ok_or("missing cases")? {
        let method = case["method"].as_str().ok_or("missing method")?;
        let normalized = normalize(method, &case["params"])?;
        assert_eq!(
            canonical_json(&normalized),
            canonical_json(&case["normalized"])
        );
        assert_eq!(
            hex::encode(params_digest(method, &case["params"])?),
            case["params_digest_hex"]
        );
    }
    Ok(())
}

#[test]
fn wire_amount_is_a_safe_canonical_integer() -> Result {
    let vectors: Value = serde_json::from_str(include_str!(
        "fixtures/v12_m2/params-digest-v1-budget-wire.json"
    ))?;
    let mut twos = vec![];
    for case in vectors["cases"].as_array().ok_or("missing cases")? {
        let raw = case["raw"].as_str().ok_or("missing amount")?;
        let request = format!(
            r#"{{"jsonrpc":"2.0","id":"1","method":"decision.resolve","params":{{
            "runId":"demo-run","decisionId":"demo-choice","expectedRev":0,"choice":"raise_budget",
            "newMaxTokens":{raw},"auth":{{"requestId":"demo-request","sig":"demo","ts":0}}}}}}"#
        );
        let result = JsonRpcRequest::decode(request.as_bytes())
            .and_then(|r| r.into_params::<DecisionResolveParams>());
        let Some(n) = case["expected"].as_u64() else {
            assert!(result.is_err(), "{raw}");
            continue;
        };
        let p = result.map_err(|_| "wire amount rejected")?;
        assert_eq!(p.new_max_tokens, Some(n));
        let value = json!(p);
        let normalized = normalize("decision.resolve", &value)?;
        let hash = params_digest("decision.resolve", &value)?;
        let review = review_for_test(
            TestOnly::new(),
            JsonRpcRequest::decode(request.as_bytes()).map_err(|_| "request")?,
            0,
        )?;
        assert_eq!(review["rev"], "0");
        assert_eq!(review["newMaxTokens"], n);
        let gate = confirm::issue(ConfirmReason::BudgetOverride, Tier::T2, &review)?;
        if n == 2 {
            twos.push((normalized, hash, gate));
        } else {
            assert_ne!(twos[0].1, hash);
            assert_ne!(twos[0].2, gate);
        }
    }
    assert_eq!(twos.len(), 3);
    assert!(twos.windows(2).all(|w| w[0] == w[1]));
    Ok(())
}

#[test]
fn path_set_remerge_and_snapshot_are_bound() -> Result {
    let merge = |paths: Value, allow: bool| {
        json!({
            "runId":"run","taskCardId":"card","expectedOutputsDigest":"hash",
            "expectedTargetHead":"base","expectedTargetState":"clean","idempotencyKey":"demo-request",
            "approvedOutOfScopePaths":paths,"allowRemerge":allow,
            "auth":{"requestId":"demo-request","sig":"demo","ts":0}
        })
    };
    let review = |v: &Value| -> std::result::Result<Value, Box<dyn std::error::Error>> {
        let req = json!({"jsonrpc":"2.0","id":"1","method":"merge.apply","params":v});
        Ok(review_for_test(
            TestOnly::new(),
            serde_json::from_value(req)?,
            3,
        )?)
    };
    let original = merge(json!(["b", "a", "b"]), false);
    assert_eq!(review(&original)?["resolvedAttempt"], 3);
    assert_eq!(
        review(&original)?,
        review(&merge(json!(["a", "b"]), false))?
    );
    let digest = |v: &Value| params_digest("merge.apply", v);
    assert_eq!(
        digest(&original)?,
        digest(&merge(json!(["a", "b"]), false))?
    );
    for changed in [
        merge(json!(["a"]), false),
        merge(json!(["a", "b"]), true),
        merge(json!(["a", "b", "c"]), false),
    ] {
        assert_ne!(digest(&original)?, digest(&changed)?);
        let gate = |v: &Value| confirm::issue(ConfirmReason::OutOfScopeMerge, Tier::T3, v);
        assert_ne!(gate(&review(&original)?)?, gate(&review(&changed)?)?);
    }
    let snapshot = |flag: bool| {
        params_digest(
            "worktree.discard",
            &json!({"worktreeId":"demo","snapshot":flag}),
        )
    };
    assert_ne!(snapshot(true)?, snapshot(false)?);
    let paths: Vec<_> = (0..55).map(|n| format!("path-{n:02}")).collect();
    let raw = merge(json!(paths), false);
    let mut full = review(&raw)?;
    assert_eq!(
        full["approvedOutOfScopePaths"]
            .as_array()
            .ok_or("paths")?
            .len(),
        55
    );
    full["refs"] = json!(paths);
    let summary = summary_for_test(TestOnly::new(), full.clone())?;
    for key in ["approvedOutOfScopePaths", "refs"] {
        assert_eq!(summary[key].as_array().ok_or("summary")?.len(), 50);
        let mut changed = full.clone();
        changed[key][52] = json!("zzz");
        let shortened = summary_for_test(TestOnly::new(), changed)?;
        assert_eq!(summary[key], shortened[key]);
        assert_ne!(summary["pathsDigest"], shortened["pathsDigest"]);
    }
    let mut changed = raw.clone();
    changed["approvedOutOfScopePaths"][52] = json!("zzz");
    assert_ne!(digest(&raw)?, digest(&changed)?);
    let gate = |v: &Value| confirm::issue(ConfirmReason::OutOfScopeMerge, Tier::T3, v);
    assert_ne!(gate(&review(&raw)?)?, gate(&review(&changed)?)?);
    Ok(())
}
