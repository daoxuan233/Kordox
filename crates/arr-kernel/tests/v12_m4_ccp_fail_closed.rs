#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

use arr_ccp::{
    digest::request_message,
    wire::{MethodTier, BUSINESS_ERROR, METHODS, METHOD_NOT_FOUND},
};
use arr_kernel::companion::{
    router::M4_FAIL_CLOSED,
    session::{RpConfig, SessionId},
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine as _};
use ring::{
    rand::SystemRandom,
    signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING},
};
use rusqlite::params;
use serde_json::{json, Value};
use support::{Lab, Result, PHONE};

async fn setup() -> Result<(Lab, SessionId, EcdsaKeyPair)> {
    let mut lab = Lab::new()?;
    lab.seed()?;
    let rng = SystemRandom::new();
    let alg = &ECDSA_P256_SHA256_FIXED_SIGNING;
    let pkcs8 = EcdsaKeyPair::generate_pkcs8(alg, &rng).map_err(|_| "key")?;
    let key = EcdsaKeyPair::from_pkcs8(alg, pkcs8.as_ref(), &rng).map_err(|_| "key")?;
    let mut der = hex::decode("3059301306072a8648ce3d020106082a8648ce3d030107034200")?;
    der.extend_from_slice(key.public_key().as_ref());
    lab.sql.execute(
        "UPDATE companion_devices SET sign_pub_spki=?1,allow_task_dispatch=1 WHERE id=?2",
        params![B64.encode(der), PHONE],
    )?;
    let services = engine::Rig::new(&lab, engine::Barrier::None)?.services(&lab);
    lab.router.configure_methods(
        services,
        RpConfig {
            rp_id: "preview.example.com".into(),
            allowed_origins: vec!["https://preview.example.com".into()],
        },
        |_, _| {},
    );
    let id = lab.open().await?;
    Ok((lab, id, key))
}

fn sign(key: &EcdsaKeyPair, id: SessionId, method: &str, mut p: Value, rid: &str) -> Result<Value> {
    let mut session = [0; 16];
    hex::decode_to_slice(id.hex(), &mut session)?;
    let msg = request_message(method, &p, rid, &session, PHONE, 60_000).map_err(|_| "message")?;
    let sig = key
        .sign(&SystemRandom::new(), &msg)
        .map_err(|_| "signature")?;
    p["auth"] = json!({"requestId":rid,"ts":60000,"sig":B64.encode(sig.as_ref())});
    Ok(p)
}

fn counts(lab: &Lab) -> rusqlite::Result<[i64; 3]> {
    lab.sql.query_row(
        "SELECT (SELECT count(*) FROM sandbox_merges),
        (SELECT count(*) FROM approval_audit),(SELECT count(*) FROM companion_outbox)",
        [],
        |r| Ok([r.get(0)?, r.get(1)?, r.get(2)?]),
    )
}

#[tokio::test]
async fn disabled_methods_do_not_decode_or_consume_live_tickets() -> Result {
    let (mut lab, id, key) = setup().await?;
    let allowed = [
        "race.report.get",
        "memory.candidates.list",
        "memory.candidate.resolve",
    ];
    for method in M4_FAIL_CLOSED {
        assert!(allowed.contains(method) && METHODS.iter().any(|m| m.name == *method));
    }
    // Use the real 64-ticket session quota as a black-box counter. A decode
    // failure in signed() would burn the supplied nonce and free a slot.
    let task = json!({"projectId":"p1","sessionId":"p1","templateId":null,"mode":"sandbox_write",
        "prompt":"demo","refs":[],"maxBudgetTokens":100});
    let mut nonces = Vec::new();
    for i in 0..64 {
        let p = sign(&key, id, "orch.start", task.clone(), &format!("quota-{i}"))?;
        let response = lab.call(id, "orch.start", p).await?;
        assert_eq!(
            response["error"]["data"]["code"], "CONFIRMATION_REQUIRED",
            "{response}"
        );
        nonces.push(response["error"]["data"]["detail"]["webauthn"]["nonce"].clone());
    }
    let before = counts(&lab)?;
    for (i, &method) in M4_FAIL_CLOSED.iter().enumerate() {
        let malformed = json!({"unknown":true,"auth":{"requestId":format!("quota-{i}"),
            "webauthn":{"nonce":nonces[i]}}});
        for p in [json!({}), malformed] {
            let reply = lab.call(id, method, p).await?;
            assert_eq!(
                reply["error"]["code"], METHOD_NOT_FOUND,
                "{method}: {reply}"
            );
            assert_eq!(counts(&lab)?, before);
        }
    }
    let probe = sign(&key, id, "orch.start", task, "quota-probe")?;
    let reply = lab.call(id, "orch.start", probe).await?;
    assert_eq!(reply["error"]["data"]["code"], "RATE_LIMITED", "{reply}");
    Ok(())
}

#[tokio::test]
async fn only_the_current_disabled_set_is_method_not_found() -> Result {
    let (mut lab, id, key) = setup().await?;
    let digest = "a".repeat(64);
    let head = "b".repeat(40);
    let request = "m4-inventory-request";
    let outside = json!({"runId":lab.runs[1],"taskCardId":lab.cards[1]});
    let mut methods = METHODS.to_vec();
    assert_eq!(methods.len(), 25);
    methods.sort_by_key(|m| m.name == "device.self_revoke");
    for method in methods {
        let name = method.name;
        let mut p = match name {
            "companion.hello" => json!({"clientVersion":"1","features":[]}),
            "companion.paths" | "companion.ping" | "project.list" | "device.self_revoke" => {
                json!({})
            }
            "inbox.list" => json!({"segment":"all"}),
            "inbox.subscribe" => json!({"afterSeq":0}),
            "evidence.get" | "merge.preview" => outside.clone(),
            "project.files.search" => json!({"projectId":"p1","query":"test","limit":10}),
            "session.list" | "merge.queue.get" | "memory.candidates.list" => {
                json!({"projectId":"p1"})
            }
            "run.start" => json!({"projectId":"p2","prompt":"test","refs":[]}),
            "orch.start" => json!({"projectId":"p2","sessionId":"p2","templateId":null,
                "mode":"plan_only","prompt":"test","refs":[],"maxBudgetTokens":100}),
            "run.stop" => json!({"runId":lab.runs[1],"expectedState":"running"}),
            "decision.resolve" => {
                json!({"runId":lab.runs[1],"decisionId":"choice","expectedRev":1,"choice":"stop"})
            }
            "merge.apply" => json!({"runId":lab.runs[1],"taskCardId":lab.cards[1],
                "expectedOutputsDigest":digest,"expectedTargetHead":head,"expectedTargetState":digest,
                "approvedOutOfScopePaths":[],"allowRemerge":false,"idempotencyKey":request}),
            "merge.rollback" => {
                json!({"mergeId":lab.cards[1],"expectedPostMergeState":digest,"idempotencyKey":request})
            }
            "worktree.discard" => json!({"worktreeId":lab.runs[1],"snapshot":true}),
            "push.register" => json!({"subscription":null}),
            "device.webauthn_register" => json!({"credId":B64.encode(b"test"),"publicKeySpki":
                lab.sql.query_row("SELECT sign_pub_spki FROM companion_devices WHERE id=?1",[PHONE], |r|r.get::<_,String>(0))?,
                "alg":-7,"transports":[]}),
            "merge.queue.apply" => json!({"queueId":lab.runs[1],"batchId":lab.cards[1],
                "expectedBatchDigest":digest,"expectedTargetHead":head,"expectedTargetState":digest,"idempotencyKey":request}),
            "race.report.get" => json!({"runId":lab.runs[0]}),
            "memory.candidate.resolve" => {
                json!({"candidateId":lab.cards[0],"scope":"none","idempotencyKey":request})
            }
            _ => panic!("missing sample for {name}"),
        };
        if method.tier != MethodTier::T0 {
            p = sign(&key, id, name, p, &format!("inventory-{name}"))?;
        }
        let before = counts(&lab)?;
        let reply = lab.call(id, name, p).await?;
        if M4_FAIL_CLOSED.contains(&name) {
            assert_eq!(reply["error"]["code"], METHOD_NOT_FOUND, "{name}: {reply}");
            assert_eq!(counts(&lab)?, before);
        } else if reply.get("result").is_none() {
            assert_eq!(reply["error"]["code"], BUSINESS_ERROR, "{name}: {reply}");
            assert_ne!(
                reply["error"]["data"]["code"], "SIGNATURE_INVALID",
                "{name}"
            );
        }
    }
    Ok(())
}
