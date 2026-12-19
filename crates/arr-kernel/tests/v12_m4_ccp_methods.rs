#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "fixtures/v12_m4/evidence/mod.rs"]
mod evidence;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

use std::{
    fs,
    sync::{Arc, Mutex},
};

use arr_ccp::{
    digest::{request_message, webauthn_challenge, ChallengeInput},
    wire::{EvidenceGetResult, MethodTier, INVALID_PARAMS, METHODS},
};
use arr_kernel::{
    approval::{guard::Action, params_digest::params_digest},
    companion::{
        router::CcpRouter,
        session::{RpConfig, SessionId},
    },
};
use arr_kernel_api::{KernelEvent, Tier};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine as _};
use ring::{
    rand::SystemRandom,
    signature::{self, EcdsaKeyPair, KeyPair},
};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use support::{Lab, Result, PHONE};

const QUEUE: &str = "22222222-2222-4222-8222-222222222222";
const BATCH: &str = "33333333-3333-4333-8333-333333333333";
const APPLY: &str = "merge.queue.apply";
const RID: &str = "queue-request-0001";
const RP: &str = "preview.example.com";

#[test]
fn inventory_and_guard_tiers() {
    use MethodTier::*;
    let expected = [
        ("companion.hello", T0),
        ("companion.paths", T0),
        ("inbox.list", T0),
        ("inbox.subscribe", T0),
        ("evidence.get", T0),
        ("merge.preview", T0),
        ("project.list", T0),
        ("project.files.search", T0),
        ("session.list", T0),
        ("run.start", T1),
        ("orch.start", OrchMode),
        ("run.stop", T1),
        ("decision.resolve", DecisionChoice),
        ("merge.apply", MergeScope),
        ("merge.rollback", T2),
        ("worktree.discard", T3),
        ("push.register", T1),
        ("device.self_revoke", T1),
        ("companion.ping", T0),
        ("device.webauthn_register", T1),
        ("merge.queue.get", T0),
        (APPLY, MergeScope),
        ("race.report.get", T0),
        ("memory.candidates.list", T0),
        ("memory.candidate.resolve", T1),
    ];
    assert_eq!(METHODS.len(), 25);
    assert_eq!(
        METHODS.iter().map(|m| (m.name, m.tier)).collect::<Vec<_>>(),
        expected
    );
    let memory = Action::MemoryCandidateResolve.descriptor("candidate".into());
    assert_eq!(
        (memory.name, memory.tier, memory.confirm),
        ("memory.candidate.resolve", Tier::T1, None)
    );
    for (out_of_scope, tier) in [(false, Tier::T2), (true, Tier::T3)] {
        let action = Action::SandboxMerge { out_of_scope }.descriptor(BATCH.into());
        assert_eq!(
            (action.name, action.tier, action.confirm_code),
            ("merge.apply", tier, out_of_scope)
        );
    }
}

fn key(alg: &'static signature::EcdsaSigningAlgorithm) -> Result<EcdsaKeyPair> {
    let rng = SystemRandom::new();
    let bytes = EcdsaKeyPair::generate_pkcs8(alg, &rng).map_err(|_| "generate")?;
    Ok(EcdsaKeyPair::from_pkcs8(alg, bytes.as_ref(), &rng).map_err(|_| "signer")?)
}

fn spki(key: &EcdsaKeyPair) -> Result<String> {
    let mut der = hex::decode("3059301306072a8648ce3d020106082a8648ce3d030107034200")?;
    der.extend_from_slice(key.public_key().as_ref());
    Ok(B64.encode(der))
}

struct Phone {
    id: SessionId,
    signer: EcdsaKeyPair,
    credential: EcdsaKeyPair,
    code: Arc<Mutex<String>>,
}

impl Phone {
    async fn connect(lab: &mut Lab) -> Result<Self> {
        lab.seed()?;
        let signer = key(&signature::ECDSA_P256_SHA256_FIXED_SIGNING)?;
        let credential = key(&signature::ECDSA_P256_SHA256_ASN1_SIGNING)?;
        lab.sql.execute("UPDATE companion_devices SET sign_pub_spki=?1,webauthn_pub_spki=?2,
            webauthn_cred=?3,webauthn_alg=-7,webauthn_registered_at=1,webauthn_sign_count=5 WHERE id=?4",
            params![spki(&signer)?,spki(&credential)?,B64.encode(b"credential"),PHONE])?;
        let code = Arc::new(Mutex::new(String::new()));
        let screen = code.clone();
        let rig = engine::Rig::new(lab, engine::Barrier::None)?;
        lab.router.configure_methods(
            rig.services(lab),
            RpConfig {
                rp_id: RP.into(),
                allowed_origins: vec![format!("https://{RP}")],
            },
            move |_, value| *screen.lock().expect("screen") = value.into(),
        );
        let id = lab.open().await?;
        Ok(Self {
            id,
            signer,
            credential,
            code,
        })
    }

    fn sign(&self, method: &str, mut p: Value, rid: &str) -> Result<Value> {
        let mut session = [0; 16];
        hex::decode_to_slice(self.id.hex(), &mut session)?;
        let msg =
            request_message(method, &p, rid, &session, PHONE, 60_000).map_err(|_| "message")?;
        let sig = self
            .signer
            .sign(&SystemRandom::new(), &msg)
            .map_err(|_| "signature")?;
        p["auth"] = json!({"requestId":rid,"ts":60000,"sig":B64.encode(sig.as_ref())});
        Ok(p)
    }

    async fn challenge(&self, lab: &mut Lab, p: &Value, outside: bool) -> Result<Value> {
        let first = self.sign(APPLY, p.clone(), RID)?;
        let reply = lab.call(self.id, APPLY, first).await?;
        assert_eq!(
            reply["error"]["data"]["code"], "CONFIRMATION_REQUIRED",
            "{reply}"
        );
        let detail = &reply["error"]["data"]["detail"];
        assert_eq!(
            detail["params"]["digest"],
            hex::encode(params_digest(APPLY, p)?)
        );
        assert_eq!(detail.get("confirmCode").is_some(), outside);
        for field in [
            "expectedBatchDigest",
            "expectedTargetHead",
            "expectedTargetState",
        ] {
            assert_eq!(detail["confirm"]["summary"][field], p[field]);
            assert_eq!(detail["params"]["normalized"][field], p[field]);
        }
        Ok(detail.clone())
    }

    fn approve(&self, mut p: Value, detail: &Value) -> Result<Value> {
        let outside = detail.get("confirmCode").is_some();
        let nonce = detail["webauthn"]["nonce"].as_str().ok_or("nonce")?;
        let challenge = webauthn_challenge(&ChallengeInput {
            method: APPLY,
            action: "merge.apply",
            tier: if outside { "t3" } else { "t2" },
            nonce,
            device_id: PHONE,
            session_id: &self.id.hex(),
            request_id: RID,
            confirm_digest: detail["confirm"]["digest"].as_str().ok_or("confirm")?,
            params_digest: detail["params"]["digest"].as_str().ok_or("digest")?,
        })
        .map_err(|_| "challenge")?;
        let client = json!({"type":"webauthn.get","origin":format!("https://{RP}"),
            "challenge":B64.encode(challenge)})
        .to_string();
        let mut data = Sha256::digest(RP.as_bytes()).to_vec();
        data.push(5);
        data.extend(6u32.to_be_bytes());
        let mut message = data.clone();
        message.extend(Sha256::digest(client.as_bytes()));
        let signature = self
            .credential
            .sign(&SystemRandom::new(), &message)
            .map_err(|_| "assertion")?;
        p["confirm"] =
            json!({"reason":detail["confirm"]["reason"],"digest":detail["confirm"]["digest"]});
        let mut signed = self.sign(APPLY, p, RID)?;
        signed["auth"]["webauthn"] = json!({"credId":B64.encode(b"credential"), "nonce":nonce,
            "authenticatorData":B64.encode(data),"clientDataJSON":B64.encode(client),
            "signature":B64.encode(signature.as_ref())});
        if outside {
            signed["auth"]["confirmCode"] = json!(*self.code.lock().map_err(|_| "screen")?);
        }
        Ok(signed)
    }
}

fn counts(sql: &Connection) -> rusqlite::Result<[i64; 4]> {
    sql.query_row(
        "SELECT (SELECT count(*) FROM sandbox_merges),(SELECT count(*) FROM approval_audit),
        (SELECT count(*) FROM companion_outbox),(SELECT count(*) FROM run_events)",
        [],
        |r| Ok([r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?]),
    )
}

fn sha(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

// One real Git delta, with another card in the same run that is not a member.
fn batch(lab: &Lab, outside: bool) -> Result {
    let git = |args: &[&str]| engine::oid(engine::git(&lab.root, None, args)?);
    git(&["init", "-q"])?;
    let revision = |text: &str, parent: Option<&str>| {
        fs::write(lab.root.join("edit.txt"), text)?;
        git(&["add", "edit.txt"])?;
        let tree = git(&["write-tree"])?;
        let mut args = vec!["commit-tree", &tree, "-m", "CCP fixture"];
        if let Some(base) = parent {
            args.extend(["-p", base]);
        }
        Ok::<_, Box<dyn std::error::Error>>(git(&args)?)
    };
    let base = revision("before", None)?;
    let tip = revision("after", Some(&base))?;
    git(&["update-ref", "HEAD", &base])?;
    git(&["read-tree", &base])?;
    fs::write(lab.root.join("edit.txt"), "before")?;
    let sql = &lab.sql;
    let run = &lab.runs[0];
    let card = &lab.cards[0];
    let files = json!([{"path":"edit.txt","change":"modified","sha256":sha(b"after")}]);
    let entries = json!([{"entryId":"entry","taskCardId":card,"attempt":1,"harvestSha":tip}]);
    let digest = sha(
        arr_types::jcs::canonical_json(&json!({"queueId":QUEUE,"baseCommit":base,
        "integrationCommit":tip,"entries":entries,"files":files}))?
        .as_bytes(),
    );
    sql.execute(
        "UPDATE orchestration_runs SET write_isolation='git_worktree',event_authority='primary',
        events_schema=1,pins_json='{}' WHERE id=?1",
        [run],
    )?;
    sql.execute(
        "UPDATE task_cards SET stage='issued',exec_state='passed',attempts=1,
        write_scope_json=CASE WHEN ?2 THEN '[]' ELSE write_scope_json END WHERE id=?1",
        params![card, outside],
    )?;
    sql.execute(
        "INSERT INTO task_cards(id,run_id,card_key,seq,title,goal,write_scope_json,
        acceptance_json,stage,r3_limit,created_at,updated_at)
        VALUES('other',?1,'TC-02',2,'Other','Other','[]','[]','dispatched',2,0,0)",
        [run],
    )?;
    sql.execute("INSERT INTO card_worktrees(id,run_id,task_card_id,attempt,path,base_sha,harvest_sha,state,created_at,updated_at)
        VALUES('tree',?1,?2,1,'path',?3,?4,'harvested',1,2)",params![run,card,base,tip])?;
    sql.execute(
        "INSERT INTO merge_queues(id,project_id,target_key,target_path,base_commit,head_commit,
        green_commit,verified_commit,state,created_at,updated_at)
        VALUES(?1,'p1','root',?2,?3,?4,?3,?4,'active',1,2)",
        params![QUEUE, lab.root.to_string_lossy(), base, tip],
    )?;
    sql.execute("INSERT INTO merge_queue_batches(id,queue_id,first_seq,last_seq,base_commit,integration_commit,
        batch_digest,files_json,state,created_at,out_of_scope) VALUES(?1,?2,1,1,?3,?4,?5,?6,'ready',1,?7)",
        params![BATCH,QUEUE,base,tip,digest,files.to_string(),outside])?;
    sql.execute("INSERT INTO merge_queue_entries(id,queue_id,seq,run_id,task_card_id,attempt,card_worktree_id,
        base_sha,harvest_sha,integration_commit,integration_pos,contract_epoch,source,state,batch_id,created_at,updated_at)
        VALUES('entry',?1,1,?2,?3,1,'tree',?4,?5,?5,1,0,'card','batched',?6,1,2)",
        params![QUEUE,run,card,base,tip,BATCH])?;
    Ok(())
}

async fn queue(lab: &mut Lab, phone: &Phone) -> Result<Value> {
    let reply = lab
        .call(phone.id, "merge.queue.get", json!({"projectId":"p1"}))
        .await?;
    assert_eq!(reply["result"]["queueId"], QUEUE, "{reply}");
    assert_eq!(reply["result"]["entries"][0]["seq"], 1);
    let ready = &reply["result"]["readyBatch"];
    assert_eq!(ready["batchId"], BATCH);
    Ok(ready.clone())
}

fn application(ready: &Value) -> Value {
    let mut p = json!({"queueId":QUEUE,"batchId":BATCH,"expectedBatchDigest":ready["batchDigest"],
        "expectedTargetHead":ready["targetHead"],"expectedTargetState":ready["targetState"],
        "idempotencyKey":"queue-idempotency-0001"});
    if ready["outOfScopePaths"] != json!([]) {
        p["approvedOutOfScopePaths"] = ready["outOfScopePaths"].clone();
    }
    p
}

#[tokio::test]
async fn auth_and_project_checks_precede_business_work() -> Result {
    let mut lab = Lab::new()?;
    batch(&lab, false)?;
    let phone = Phone::connect(&mut lab).await?;
    let ready = queue(&mut lab, &phone).await?;
    let p = application(&ready);
    let before = counts(&lab.sql)?;
    for (method, args) in [
        ("push.register", json!({"subscription":null})),
        (APPLY, p.clone()),
    ] {
        let mut bad = phone.sign(method, args.clone(), RID)?;
        bad["auth"]["sig"] = json!(B64.encode([0; 64]));
        for (params, bad_signature) in [(args, false), (bad, true)] {
            let reply = lab.call(phone.id, method, params).await?;
            if method == "push.register" && bad_signature {
                assert_eq!(
                    reply["error"]["data"]["code"], "SIGNATURE_INVALID",
                    "{reply}"
                );
            } else {
                assert_eq!(reply["error"]["code"], INVALID_PARAMS, "{method}: {reply}");
            }
            assert_eq!(counts(&lab.sql)?, before);
        }
    }
    let selection = json!({"runId":lab.runs[0],"taskCardId":lab.cards[0],"batchId":BATCH});
    let preview = lab
        .call(phone.id, "merge.preview", selection.clone())
        .await?;
    assert_eq!(
        preview["result"]["outputsDigest"], ready["batchDigest"],
        "{preview}"
    );
    assert_eq!(
        preview["result"]["files"],
        json!([{"path":"edit.txt","inScope":true}])
    );
    for (key, value) in [
        ("taskCardId", json!("other")),
        ("batchId", json!(QUEUE)),
        ("attempt", json!(2)),
    ] {
        let mut changed = selection.clone();
        changed[key] = value;
        for method in ["merge.preview", "evidence.get"] {
            let reply = lab.call(phone.id, method, changed.clone()).await?;
            assert_eq!(
                reply["error"]["data"]["detail"]["reason"], "OutsideProjectScope",
                "{reply}"
            );
        }
    }
    assert_eq!(lab.router.preview_calls(), 1);
    let push = phone.sign(
        "push.register",
        json!({"subscription":null}),
        "used-request",
    )?;
    let ok = lab.call(phone.id, "push.register", push).await?;
    assert_eq!(ok["result"], json!({}), "{ok}");
    let used = phone.sign(APPLY, p.clone(), "used-request")?;
    let reply = lab.call(phone.id, APPLY, used).await?;
    assert_eq!(
        reply["error"]["data"]["code"], "REQUEST_REPLAYED",
        "{reply}"
    );
    lab.sql
        .execute("UPDATE companion_devices SET scopes_json='[]'", [])?;
    for (method, args) in [
        ("merge.queue.get", json!({"projectId":"p1"})),
        ("evidence.get", selection.clone()),
        ("merge.preview", selection),
        (APPLY, phone.sign(APPLY, p, RID)?),
    ] {
        let reply = lab.call(phone.id, method, args).await?;
        assert_eq!(
            reply["error"]["data"]["detail"]["reason"], "OutsideProjectScope",
            "{method}: {reply}"
        );
    }
    assert_eq!(counts(&lab.sql)?[0], 0);
    Ok(())
}

#[tokio::test]
async fn signed_state_must_still_match_the_worktree_at_apply() -> Result {
    let mut lab = Lab::new()?;
    batch(&lab, false)?;
    let phone = Phone::connect(&mut lab).await?;
    let p = application(&queue(&mut lab, &phone).await?);
    let detail = phone.challenge(&mut lab, &p, false).await?;
    let signed = phone.approve(p, &detail)?;
    fs::write(lab.root.join("edit.txt"), "local change")?;
    let reply = lab.call(phone.id, APPLY, signed).await?;
    assert_eq!(reply["error"]["code"], INVALID_PARAMS, "{reply}");
    assert_eq!(counts(&lab.sql)?[0], 0);
    assert_eq!(fs::read(lab.root.join("edit.txt"))?, b"local change");
    Ok(())
}

async fn apply_and_replay(outside: bool) -> Result {
    let mut lab = Lab::new()?;
    batch(&lab, outside)?;
    let phone = Phone::connect(&mut lab).await?;
    let ready = queue(&mut lab, &phone).await?;
    let mut p = application(&ready);
    if outside {
        assert_eq!(p["approvedOutOfScopePaths"], json!(["edit.txt"]));
        let mut omitted = p.clone();
        omitted
            .as_object_mut()
            .ok_or("params")?
            .remove("approvedOutOfScopePaths");
        lab.sql
            .execute("UPDATE companion_devices SET tier_max='t2'", [])?;
        let attempt = phone.sign(APPLY, omitted.clone(), RID)?;
        let reply = lab.call(phone.id, APPLY, attempt).await?;
        assert_eq!(
            reply["error"]["data"]["detail"]["reason"], "TierExceeded",
            "{reply}"
        );
        lab.sql
            .execute("UPDATE companion_devices SET tier_max='t3_guarded'", [])?;
        phone.challenge(&mut lab, &omitted, true).await?;
        p["approvedOutOfScopePaths"] = json!(["edit.txt", "edit.txt"]);
        let detail = phone.challenge(&mut lab, &p, true).await?;
        let mut missing_code = phone.approve(p.clone(), &detail)?;
        missing_code["auth"]
            .as_object_mut()
            .ok_or("auth")?
            .remove("confirmCode");
        let reply = lab.call(phone.id, APPLY, missing_code).await?;
        assert_eq!(
            reply["error"]["data"]["detail"]["reason"], "ConfirmCodeMismatch",
            "{reply}"
        );
    }
    for key in [
        "expectedBatchDigest",
        "expectedTargetHead",
        "expectedTargetState",
        "idempotencyKey",
    ] {
        let detail = phone.challenge(&mut lab, &p, outside).await?;
        let mut changed = p.clone();
        changed[key] = json!("0".repeat(p[key].as_str().ok_or("field")?.len()));
        // The outer device signature is valid for the substitution, but the
        // authenticator signs only the original challenge.
        let signed = phone.approve(changed, &detail)?;
        let reply = lab.call(phone.id, APPLY, signed).await?;
        if matches!(key, "expectedBatchDigest" | "expectedTargetHead") {
            assert_eq!(reply["error"]["code"], INVALID_PARAMS, "{key}: {reply}");
        } else {
            assert_eq!(
                reply["error"]["data"]["code"], "CONFIRMATION_REQUIRED",
                "{key}: {reply}"
            );
        }
        assert_eq!(counts(&lab.sql)?[0], 0);
        assert_eq!(fs::read(lab.root.join("edit.txt"))?, b"before");
    }
    let detail = phone.challenge(&mut lab, &p, outside).await?;
    assert_eq!(detail["confirm"]["digest"], ready["confirm"]["digest"]);
    let signed = phone.approve(p.clone(), &detail)?;
    let receipt = lab.call(phone.id, APPLY, signed.clone()).await?;
    let result = &receipt["result"];
    assert_eq!(result["batchId"], BATCH, "{receipt}");
    assert_eq!(result["applied"][0]["entryId"], "entry");
    assert!(result["applied"][0]["mergeId"].is_string());
    assert!(result["shadowRef"].is_string());
    assert_eq!(result["targetHeadAfter"], ready["targetHead"]);
    assert_eq!(result.as_object().ok_or("receipt")?.len(), 4);
    assert_eq!(fs::read(lab.root.join("edit.txt"))?, b"after");
    let tier: String = lab.sql.query_row(
        "SELECT tier FROM approval_audit WHERE outcome='succeeded'
        AND action='merge.apply' AND webauthn_used=1 AND request_id=?1",
        [RID],
        |r| r.get(0),
    )?;
    assert_eq!(tier, if outside { "t3" } else { "t2" });
    let after = counts(&lab.sql)?;
    assert_eq!(after[0], 1);
    for replay in [signed, phone.sign(APPLY, p.clone(), "fresh-envelope")?] {
        assert_eq!(lab.call(phone.id, APPLY, replay).await?, receipt);
        assert_eq!(counts(&lab.sql)?, after);
    }
    let mut changed = p.clone();
    changed["expectedTargetState"] = json!("0".repeat(64));
    let conflict = lab
        .call(phone.id, APPLY, phone.sign(APPLY, changed, RID)?)
        .await?;
    assert_eq!(
        conflict["error"]["data"]["code"], "IDEMPOTENCY_CONFLICT",
        "{conflict}"
    );
    lab.sql
        .execute("UPDATE companion_devices SET scopes_json='[]'", [])?;
    let denied = lab
        .call(phone.id, APPLY, phone.sign(APPLY, p, RID)?)
        .await?;
    assert_eq!(
        denied["error"]["data"]["detail"]["reason"], "OutsideProjectScope",
        "{denied}"
    );
    Ok(())
}

#[tokio::test]
async fn t2_challenge_and_replay() -> Result {
    apply_and_replay(false).await
}

#[tokio::test]
async fn t3_challenge_and_replay() -> Result {
    apply_and_replay(true).await
}

#[tokio::test]
async fn evidence_is_read_only_including_unsealed_and_disabled() -> Result {
    let f = evidence::Fixture::new()?;
    let mut lab = Lab::new()?;
    f.sql.execute("INSERT INTO companion_devices(id,display_name,pubkey,fingerprint,created_at,
        sign_pub_spki,scopes_json,tier_max,grants_json) VALUES(?1,?1,?2,'test',1,?3,'[\"p\"]','t0','[]')",
        params![PHONE,hex::encode(support::ik()?.verified.device_static()),PHONE.repeat(8)])?;
    lab.router = CcpRouter::new(f.db.clone(), &lab.paths, lab.clock.clone());
    let id = lab.open().await?;
    lab.advance(61_000);
    let legacy = json!({"runId":"r1","taskCardId":"TC-01","attempt":1});
    let mut explicit = legacy.clone();
    explicit["batchId"] = json!("b");
    for state in ["unsealed", "enabled", "disabled"] {
        match state {
            "enabled" => {
                f.seal().await?;
            }
            "disabled" => {
                f.db.feature_setting_set("evidence.report", json!({"v":1,"enabled":false}))
                    .await?;
            }
            _ => (),
        }
        let before = f.counts()?;
        let version = || {
            f.sql
                .query_row("PRAGMA data_version", [], |r| r.get::<_, i64>(0))
        };
        let stamp = version()?;
        for p in [&legacy, &explicit] {
            let reply = lab.call(id, "evidence.get", p.clone()).await?;
            let expected = f.db.evidence_report_view("b").await?;
            assert_eq!(
                reply["result"],
                json!({"evidenceReport":expected}),
                "{reply}"
            );
            let wire: EvidenceGetResult = serde_json::from_value(reply["result"].clone())?;
            if state == "unsealed" {
                assert!(wire.evidence_report.is_none());
            } else {
                let report = wire.evidence_report.ok_or("sealed report")?;
                assert_eq!(json!(report.report_state), state);
                assert_eq!(report.markdown.is_some(), state == "enabled");
                assert!(!report.markdown_truncated);
                assert_eq!(json!(report.summary.mutation), "disabled");
            }
        }
        assert_eq!(version()?, stamp);
        assert_eq!(f.counts()?, before);
    }
    assert!(matches!(
        f.finish().await?.as_slice(),
        [KernelEvent::EvidenceSealed { .. }]
    ));
    Ok(())
}
