#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
use engine::{Barrier, Rig};

use arr_ccp::{
    digest::{request_message, webauthn_challenge, ChallengeInput},
    webauthn::{verify_assertion, RelyingParty, StoredCredential},
    wire::WebAuthnAssertion,
};
use arr_kernel::companion::session::{RpConfig, SessionId};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine as _};
use ring::{
    rand::SystemRandom,
    signature::{self, EcdsaKeyPair, KeyPair},
};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use support::{Lab, Result, PHONE};

const RP: &str = "pwa-preview.example.com";
const ORIGIN: &str = "https://pwa-preview.example.com";
const REQUEST: &str = "demo-request";

fn key(algorithm: &'static signature::EcdsaSigningAlgorithm) -> Result<EcdsaKeyPair> {
    let rng = SystemRandom::new();
    let bytes = EcdsaKeyPair::generate_pkcs8(algorithm, &rng).map_err(|_| "generate")?;
    Ok(EcdsaKeyPair::from_pkcs8(algorithm, bytes.as_ref(), &rng).map_err(|_| "signer")?)
}

fn spki(key: &EcdsaKeyPair) -> Result<Vec<u8>> {
    let mut der = hex::decode("3059301306072a8648ce3d020106082a8648ce3d030107034200")?;
    der.extend_from_slice(key.public_key().as_ref());
    Ok(der)
}

fn assertion(
    key: &EcdsaKeyPair,
    challenge: [u8; 32],
    nonce: &str,
    n: u32,
) -> Result<WebAuthnAssertion> {
    let client = json!({"type":"webauthn.get","origin":ORIGIN,"challenge":B64.encode(challenge)})
        .to_string();
    let mut data = Sha256::digest(RP.as_bytes()).to_vec();
    data.push(5);
    data.extend(n.to_be_bytes());
    let mut msg = data.clone();
    msg.extend(Sha256::digest(client.as_bytes()));
    let sig = key
        .sign(&SystemRandom::new(), &msg)
        .map_err(|_| "assertion")?;
    Ok(WebAuthnAssertion {
        cred_id: B64.encode(b"demo-credential"),
        nonce: nonce.into(),
        authenticator_data: B64.encode(data),
        client_data_json: B64.encode(client),
        signature: B64.encode(sig.as_ref()),
    })
}

fn signed(
    key: &EcdsaKeyPair,
    id: SessionId,
    method: &str,
    params: Value,
    rid: &str,
) -> Result<Value> {
    signed_at(key, id, method, params, rid, 60_000)
}

fn signed_at(
    key: &EcdsaKeyPair,
    id: SessionId,
    method: &str,
    mut params: Value,
    rid: &str,
    ts: i64,
) -> Result<Value> {
    let mut session = [0; 16];
    hex::decode_to_slice(id.hex(), &mut session)?;
    let message =
        request_message(method, &params, rid, &session, PHONE, ts).map_err(|_| "request")?;
    let sig = key
        .sign(&SystemRandom::new(), &message)
        .map_err(|_| "signature")?;
    params["auth"] = json!({"requestId":rid,"ts":ts,"sig":B64.encode(sig.as_ref())});
    Ok(params)
}

async fn setup() -> Result<(Lab, SessionId, EcdsaKeyPair, EcdsaKeyPair)> {
    let mut lab = Lab::new()?;
    lab.seed()?;
    let device = key(&signature::ECDSA_P256_SHA256_FIXED_SIGNING)?;
    let credential = key(&signature::ECDSA_P256_SHA256_ASN1_SIGNING)?;
    lab.sql.execute(
        "UPDATE companion_devices SET allow_task_dispatch=1,sign_pub_spki=?1,
        webauthn_pub_spki=?2,webauthn_alg=-7,webauthn_cred=?3,webauthn_registered_at=1,
        webauthn_sign_count=5 WHERE id=?4",
        params![
            B64.encode(spki(&device)?),
            B64.encode(spki(&credential)?),
            B64.encode(b"demo-credential"),
            PHONE
        ],
    )?;
    let id = lab.open().await?;
    lab.router.configure_relying_party(
        RpConfig {
            rp_id: RP.into(),
            allowed_origins: vec![ORIGIN.into()],
        },
        |_, _| {},
    );
    Ok((lab, id, device, credential))
}

fn task() -> Value {
    json!({"mode":"sandbox_write","projectId":"p1","sessionId":"p1","templateId":null,
        "prompt":"demo","refs":[],"maxBudgetTokens":100})
}

#[tokio::test]
async fn regression_rejects_before_commit_revokes_and_evicts() -> Result {
    let (mut lab, id, device, credential) = setup().await?;
    let before = |db: &Connection| {
        db.query_row(
            "SELECT (SELECT count(*) FROM orchestration_runs),
        (SELECT sum(rev) FROM orchestration_runs),(SELECT count(*) FROM decisions),
        (SELECT count(*) FROM approval_audit WHERE outcome='succeeded' AND action='run.dispatch')",
            [],
            |r| Ok([r.get::<_, i64>(0)?, r.get(1)?, r.get(2)?, r.get(3)?]),
        )
    };
    let initial = before(&lab.sql)?;
    let epoch = lab
        .sql
        .query_row("SELECT revocation_epoch FROM companion_settings", [], |r| {
            r.get::<_, i64>(0)
        })?;
    let method = "orch.start";
    let first = lab
        .call(id, method, signed(&device, id, method, task(), REQUEST)?)
        .await?;
    assert_eq!(
        first["error"]["data"]["code"], "CONFIRMATION_REQUIRED",
        "{first}"
    );
    let detail = &first["error"]["data"]["detail"];
    let nonce = detail["webauthn"]["nonce"].as_str().ok_or("nonce")?;
    assert_eq!(B64.decode(nonce)?.len(), 32);
    assert_eq!(detail["webauthn"]["expiresAt"], 180000);
    let challenge = webauthn_challenge(&ChallengeInput {
        method,
        action: "run.dispatch",
        tier: "t2",
        nonce,
        device_id: PHONE,
        session_id: &id.hex(),
        request_id: REQUEST,
        confirm_digest: detail["confirm"]["digest"].as_str().ok_or("confirm")?,
        params_digest: detail["params"]["digest"].as_str().ok_or("params")?,
    })
    .map_err(|_| "challenge")?;
    let mut params = task();
    params["confirm"] =
        json!({"digest":detail["confirm"]["digest"],"reason":detail["confirm"]["reason"]});
    let mut second = signed(&device, id, method, params, REQUEST)?;
    second["auth"]["webauthn"] = json!(assertion(&credential, challenge, nonce, 4)?);
    let reply = lab.call(id, method, second).await?;
    assert_eq!(
        reply["error"]["data"]["detail"]["reason"], "WebAuthnCounterRegressed",
        "{reply}"
    );
    assert!(!lab.router.sessions().contains(id));
    let db = Connection::open(&lab.paths.db_path)?;
    assert_eq!(
        before(&db)?,
        initial,
        "business or allow audit escaped rollback"
    );
    assert!(
        db.query_row(
            "SELECT revoked_at IS NOT NULL AND revoke_reason='counter_regressed' AND webauthn_sign_count=5
        AND (SELECT revocation_epoch FROM companion_settings)=?2
        AND EXISTS(SELECT 1 FROM approval_audit WHERE outcome='forbidden' AND actor_device_id=?1)
        FROM companion_devices WHERE id=?1",
            params![PHONE, epoch + 1],
            |r| r.get::<_, bool>(0)
        )?,
        "independent revocation did not persist"
    );
    Ok(())
}

#[tokio::test]
async fn dispatch_disabled_and_push_limit_and_self_revoke() -> Result {
    let (mut lab, id, key, _) = setup().await?;
    lab.sql
        .execute("UPDATE companion_devices SET allow_task_dispatch=0", [])?;
    let req = signed(
        &key,
        id,
        "run.start",
        json!({"projectId":"p1","prompt":"demo","refs":[]}),
        REQUEST,
    )?;
    let reply = lab.call(id, "run.start", req).await?;
    assert_eq!(
        reply["error"]["data"]["detail"]["reason"],
        "TaskDispatchDisabled"
    );
    let denied = signed(&key, id, "orch.start", task(), "disabled-orch")?;
    let reply = lab.call(id, "orch.start", denied).await?;
    assert_eq!(
        reply["error"]["data"]["detail"]["reason"], "TaskDispatchDisabled",
        "{reply}"
    );
    for i in 0..3 {
        let req = signed(
            &key,
            id,
            "push.register",
            json!({"subscription":{
            "endpoint":format!("https://push.example.com/demo-{i}"),
            "keys":{"p256dh":B64.encode([2;65]),"auth":B64.encode([3;16])}}}),
            &format!("demo-{i}"),
        )?;
        let reply = lab.call(id, "push.register", req).await?;
        assert_eq!(reply["result"].is_object(), i < 2, "{reply}");
        if i == 2 {
            assert_eq!(reply["error"]["code"], -32602);
            assert_eq!(
                reply["error"]["data"],
                json!({"field":"subscription","reason":"limit_or_ownership"})
            );
            assert!(lab.sql.query_row(
                "SELECT EXISTS(SELECT 1 FROM approval_audit
                WHERE request_id='demo-2' AND outcome='rejected')",
                [],
                |r| r.get::<_, bool>(0)
            )?);
        }
    }
    assert_eq!(
        lab.sql.query_row(
            "SELECT count(*) FROM companion_push_subscriptions",
            [],
            |r| r.get::<_, u32>(0)
        )?,
        2
    );
    let epoch: i64 =
        lab.sql
            .query_row("SELECT revocation_epoch FROM companion_settings", [], |r| {
                r.get(0)
            })?;
    let req = signed(&key, id, "device.self_revoke", json!({}), "demo-revoke")?;
    assert!(lab.call(id, "device.self_revoke", req).await?["result"].is_object());
    assert!(!lab.router.sessions().contains(id));
    assert!(lab.sql.query_row(
        "SELECT revoked_at IS NOT NULL AND revoke_reason='self'
        AND (SELECT revocation_epoch FROM companion_settings)=?2
        AND EXISTS(SELECT 1 FROM approval_audit WHERE actor_device_id=?1
            AND outcome='succeeded' AND action='companion.self.revoke')
        FROM companion_devices WHERE id=?1",
        params![PHONE, epoch + 1],
        |r| r.get::<_, bool>(0)
    )?);
    Ok(())
}

#[tokio::test]
async fn race_and_discard_bind_actual_intent() -> Result {
    let (mut lab, id, key, _) = setup().await?;
    for n in 2..=4 {
        let mut request = task();
        request["mode"] = json!("race");
        request["seats"] = json!((0..n)
            .map(|i| json!({"seatId":format!("demo-{i}"),"model":"demo"}))
            .collect::<Vec<_>>());
        let p = signed(&key, id, "orch.start", request, REQUEST)?;
        let first = lab.call(id, "orch.start", p).await?;
        assert_eq!(
            first["error"]["data"]["detail"]["params"]["normalized"]["seats"]
                .as_array()
                .ok_or("seats")?
                .len(),
            n
        );
    }
    lab.sql.execute(
        "INSERT INTO project_worktrees(run_id,branch,base_sha,created_at)
        VALUES(?1,'demo-branch',?2,0)",
        params![lab.runs[0], "a".repeat(40)],
    )?;
    lab.sql.execute(
        "UPDATE companion_devices SET grants_json=json_array('command_approval',
        'discard_without_snapshot') WHERE id=?1",
        [PHONE],
    )?;
    let mut details = vec![];
    for snapshot in [true, false] {
        let p = signed(
            &key,
            id,
            "worktree.discard",
            json!({"worktreeId":lab.runs[0],"snapshot":snapshot}),
            REQUEST,
        )?;
        let reply = lab.call(id, "worktree.discard", p).await?;
        let detail = &reply["error"]["data"]["detail"];
        assert_eq!(detail["confirmCode"]["length"], 4, "{reply}");
        assert_eq!(detail["params"]["normalized"]["snapshot"], snapshot);
        details.push(detail.clone());
    }
    for key in ["params", "confirm"] {
        assert_ne!(details[0][key]["digest"], details[1][key]["digest"]);
    }
    assert!(lab.sql.query_row(
        "SELECT discarded_at IS NULL FROM project_worktrees",
        [],
        |r| r.get::<_, bool>(0)
    )?);
    Ok(())
}

#[tokio::test]
async fn bad_assertion_burns_nonce_and_expiry_restarts_first_round() -> Result {
    let (mut lab, id, key, _) = setup().await?;
    let request = signed(&key, id, "orch.start", task(), REQUEST)?;
    let first = lab.call(id, "orch.start", request.clone()).await?;
    let mut nonce = first["error"]["data"]["detail"]["webauthn"]["nonce"].clone();
    for elapsed in [0, 120_000] {
        lab.advance(elapsed);
        let mut bad = signed_at(&key, id, "orch.start", task(), REQUEST, 60_000 + elapsed)?;
        bad["auth"]["webauthn"] = json!({"nonce":nonce,"credId":"demo","signature":"demo",
            "clientDataJSON":"demo","authenticatorData":"demo"});
        if elapsed == 0 {
            let rejected = lab.call(id, "orch.start", bad.clone()).await?;
            assert_eq!(rejected["error"]["data"]["code"], "SIGNATURE_INVALID");
        }
        let restarted = lab.call(id, "orch.start", bad).await?;
        assert_eq!(restarted["error"]["data"]["code"], "CONFIRMATION_REQUIRED");
        let replacement = restarted["error"]["data"]["detail"]["webauthn"]["nonce"].clone();
        assert_ne!(nonce, replacement);
        nonce = replacement;
    }
    Ok(())
}

#[test]
fn seeded_assertion_and_binding_mutations() -> Result {
    const SEED: u64 = 0x6173_7472_6106;
    let mut seed = SEED;
    let mut random = || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed as usize
    };
    let signer = key(&signature::ECDSA_P256_SHA256_ASN1_SIGNING)?;
    let der = spki(&signer)?;
    let stored = StoredCredential {
        cred_id: b"demo-credential",
        spki: &der,
    };
    let origins = vec![ORIGIN.into()];
    let rp = RelyingParty {
        rp_id: RP,
        allowed_origins: &origins,
    };
    let bind = |fields: &[String; 9]| {
        webauthn_challenge(&ChallengeInput {
            method: &fields[4],
            action: &fields[5],
            tier: &fields[6],
            nonce: &fields[0],
            device_id: &fields[1],
            session_id: &fields[2],
            request_id: &fields[3],
            confirm_digest: &fields[7],
            params_digest: &fields[8],
        })
        .map_err(|_| "challenge")
    };
    let initial = [
        B64.encode([1; 32]),
        PHONE.into(),
        hex::encode([2; 16]),
        REQUEST.into(),
        "orch.start".into(),
        "run.dispatch".into(),
        "t2".into(),
        "demo-confirm".into(),
        "demo-params".into(),
    ];
    let challenge = bind(&initial)?;
    let original = assertion(&signer, challenge, &initial[0], 6)?;
    assert!(verify_assertion(&original, &rp, &challenge, &stored).is_ok());
    for i in 0..10_000 {
        let mut fields = initial.clone();
        let mut proof = original.clone();
        let s = match i % 13 {
            0 => &mut proof.authenticator_data,
            1 => &mut proof.client_data_json,
            2 => &mut proof.signature,
            3 => &mut proof.cred_id,
            n => &mut fields[n - 4],
        };
        let index = random() % s.len();
        match random() % 3 {
            0 => {
                let b = s.as_bytes()[index] ^ 1;
                s.replace_range(index..index + 1, &char::from(b).to_string());
            }
            1 => s.truncate(index),
            _ => s.push('x'),
        }
        assert!(
            verify_assertion(&proof, &rp, &bind(&fields)?, &stored).is_err(),
            "seed={SEED} case={i}"
        );
    }
    Ok(())
}

use std::sync::{Arc, Mutex};

struct Phone {
    id: SessionId,
    device: EcdsaKeyPair,
    credential: EcdsaKeyPair,
    code: Arc<Mutex<String>>,
}

fn counter(lab: &Lab) -> Result<u32> {
    Ok(lab.sql.query_row(
        "SELECT webauthn_sign_count FROM companion_devices WHERE id=?1",
        [PHONE],
        |r| r.get(0),
    )?)
}

impl Phone {
    async fn connected(barrier: Barrier) -> Result<(Lab, Rig, Self)> {
        let (mut lab, id, device, credential) = setup().await?;
        let rig = Rig::new(&lab, barrier)?;
        let code = Arc::new(Mutex::new(String::new()));
        let screen = code.clone();
        lab.router.configure_methods(
            rig.services(&lab),
            RpConfig {
                rp_id: RP.into(),
                allowed_origins: vec![ORIGIN.into()],
            },
            move |_, value| {
                *screen.lock().unwrap_or_else(|e| e.into_inner()) = value.into();
            },
        );
        Ok((
            lab,
            rig,
            Self {
                id,
                device,
                credential,
                code,
            },
        ))
    }

    async fn approve(
        &self,
        lab: &mut Lab,
        method: &str,
        mut raw: Value,
        rid: &str,
    ) -> Result<(Value, Value)> {
        let before = counter(lab)?;
        let first = lab
            .call(
                self.id,
                method,
                signed(&self.device, self.id, method, raw.clone(), rid)?,
            )
            .await?;
        assert_eq!(
            first["error"]["data"]["code"], "CONFIRMATION_REQUIRED",
            "{first}"
        );
        assert_eq!(counter(lab)?, before);
        let detail = &first["error"]["data"]["detail"];
        let nonce = detail["webauthn"]["nonce"].as_str().ok_or("nonce")?;
        let t3 = detail["confirmCode"]["length"] == 4;
        let challenge = webauthn_challenge(&ChallengeInput {
            method,
            action: if method == "orch.start" {
                "run.dispatch"
            } else {
                method
            },
            tier: if t3 { "t3" } else { "t2" },
            nonce,
            device_id: PHONE,
            session_id: &self.id.hex(),
            request_id: rid,
            confirm_digest: detail["confirm"]["digest"].as_str().ok_or("confirm")?,
            params_digest: detail["params"]["digest"].as_str().ok_or("params")?,
        })
        .map_err(|_| "challenge")?;
        raw["confirm"] =
            json!({"reason":detail["confirm"]["reason"],"digest":detail["confirm"]["digest"]});
        let mut second = signed(&self.device, self.id, method, raw, rid)?;
        second["auth"]["webauthn"] =
            json!(assertion(&self.credential, challenge, nonce, before + 1)?);
        if t3 {
            second["auth"]["confirmCode"] = json!(self.code.lock().map_err(|_| "screen")?.as_str());
        }
        Ok((
            second,
            json!({
                "confirmDigest":detail["confirm"]["digest"], "paramsDigest":detail["params"]["digest"],
                "challenge":B64.encode(challenge), "signCount":before+1,
                "credIdSha256":hex::encode(Sha256::digest(b"demo-credential")), "path":"lan",
                "nonceId":hex::encode(Sha256::digest(nonce.as_bytes()))
            }),
        ))
    }

    fn audit(&self, lab: &Lab, rid: &str, expected: &Value) -> Result<Value> {
        let raw: String = lab.sql.query_row(
            "SELECT detail_json FROM approval_audit
            WHERE actor_device_id=?1 AND request_id=?2 AND outcome='succeeded' AND webauthn_used=1
            ORDER BY seq DESC LIMIT 1",
            params![PHONE, rid],
            |r| r.get(0),
        )?;
        let actual: Value = serde_json::from_str(&raw)?;
        for (k, v) in expected.as_object().ok_or("metadata")? {
            assert_eq!(&actual[k], v, "{k}: {actual}");
        }
        assert_eq!(expected["signCount"], counter(lab)?);
        Ok(actual)
    }
}

#[tokio::test]
async fn decision_crosses_actor_and_replays_only_the_committed_raise() -> Result {
    let (mut lab, rig, phone) = Phone::connected(Barrier::Summary).await?;
    let run = rig.start(&lab, false, false, false).await?;
    let pending = rig.summary(&run).await?;
    let d = engine::decision(&pending, "raise_budget")?;
    lab.sql.execute(
        "UPDATE companion_devices SET max_task_budget_tokens=10 WHERE id=?1",
        [PHONE],
    )?;
    let method = "decision.resolve";
    for amount in [0, 20] {
        let raw = json!({"runId":run,"decisionId":d.decision_id,"expectedRev":d.rev,
            "choice":"raise_budget","newMaxTokens":amount});
        let (second, _) = phone
            .approve(&mut lab, method, raw, &arr_kernel::ids::new_id())
            .await?;
        let denied = lab.call(phone.id, method, second).await?;
        assert_eq!(
            denied["error"]["data"]["detail"]["reason"], "MissingCapability",
            "{denied}"
        );
        assert_eq!(counter(&lab)?, 5);
    }
    lab.sql.execute(
        "UPDATE companion_devices SET grants_json=json_insert(grants_json,'$[#]','budget_override')
        WHERE id=?1",
        [PHONE],
    )?;
    let raw = json!({"runId":run,"decisionId":d.decision_id,"expectedRev":d.rev,
        "choice":"raise_budget","newMaxTokens":20});
    let (second, expected) = phone.approve(&mut lab, method, raw, REQUEST).await?;
    for _ in 0..2 {
        let response = lab.call(phone.id, method, second.clone()).await?;
        assert_eq!(response["result"], json!({}), "{response}");
        phone.audit(&lab, REQUEST, &expected)?;
    }
    assert!(lab.sql.query_row(
        "SELECT json_array_length(COALESCE(budget_v2_json, budget_json),'$.raised')=1
        AND json_extract(COALESCE(budget_v2_json, budget_json),'$.maxTokens')=20 AND state='completed'
        FROM orchestration_runs WHERE id=?1",
        [&run],
        |r| r.get::<_, bool>(0)
    )?);
    rig.engine.stop().await;
    Ok(())
}

#[tokio::test]
async fn merge_crosses_spawn_and_commits_the_reviewed_output() -> Result {
    use arr_kernel::{ipc::dto::SandboxMergePreviewReq, sandbox::FilesystemSandboxStore};
    let (mut lab, _rig, phone) = Phone::connected(Barrier::None).await?;
    lab.harvest().await?;
    let preview = FilesystemSandboxStore::new(&lab.paths)
        .merge_preview(
            &lab.db,
            SandboxMergePreviewReq {
                run_id: lab.runs[0].clone(),
                task_card_id: lab.cards[0].clone(),
                attempt: None,
                target_worktree_id: None,
            },
        )
        .await?;
    let rid = arr_kernel::ids::new_id();
    let raw = json!({"runId":lab.runs[0],"taskCardId":lab.cards[0],
        "expectedOutputsDigest":preview.outputs_digest,"expectedTargetHead":preview.target_head,
        "expectedTargetState":preview.target_state,"approvedOutOfScopePaths":preview.out_of_scope_paths,
        "allowRemerge":false,"idempotencyKey":rid});
    let (second, expected) = phone.approve(&mut lab, "merge.apply", raw, &rid).await?;
    let reply = lab.call(phone.id, "merge.apply", second).await?;
    assert!(reply["result"]["mergeId"].is_string(), "{reply}");
    assert_eq!(std::fs::read(lab.root.join("outside.txt"))?, b"outside");
    phone.audit(&lab, &rid, &expected)?;
    Ok(())
}

#[tokio::test]
async fn discard_crosses_spawn_with_and_without_snapshot() -> Result {
    use engine::{git, oid};
    for snapshot in [true, false] {
        let (mut lab, _rig, phone) = Phone::connected(Barrier::None).await?;
        let run = lab.runs[0].clone();
        git(&lab.root, None, &["init"])?;
        git(&lab.root, None, &["commit", "--allow-empty", "-m", "base"])?;
        let base = oid(git(&lab.root, None, &["rev-parse", "HEAD"])?)?;
        let branch = format!("arrangement/wt-{}", run[19..].replace('-', ""));
        let checkout = lab.paths.data_dir.join("worktrees").join(&run);
        git(
            &lab.root,
            None,
            &[
                "worktree",
                "add",
                "-b",
                &branch,
                checkout.to_str().ok_or("path")?,
                &base,
            ],
        )?;
        lab.sql.execute(
            "INSERT INTO project_worktrees(run_id,branch,base_sha,created_at) VALUES(?1,?2,?3,1)",
            params![run, branch, base],
        )?;
        if !snapshot {
            lab.sql.execute(
                "UPDATE companion_devices SET grants_json=json_insert(grants_json,'$[#]','discard_without_snapshot')
                 WHERE id=?1",
                [PHONE],
            )?;
        }
        let method = "worktree.discard";
        let rid = arr_kernel::ids::new_id();
        let (second, expected) = phone
            .approve(
                &mut lab,
                method,
                json!({"worktreeId":run,"snapshot":snapshot}),
                &rid,
            )
            .await?;
        let reply = lab.call(phone.id, method, second).await?;
        assert_eq!(reply["result"], json!({}), "{reply}");
        assert!(!checkout.exists());
        let audit = phone.audit(&lab, &rid, &expected)?;
        let refs = oid(git(
            &lab.root,
            None,
            &[
                "for-each-ref",
                "--format=%(refname)",
                "refs/kordox/shadows/pre-discard/",
            ],
        )?)?;
        if snapshot {
            assert_eq!(refs, format!("refs/kordox/shadows/pre-discard/{run}"));
            assert_eq!(audit["shadowRef"], refs);
        } else {
            assert!(refs.is_empty(), "unexpected shadow refs: {refs}");
            assert!(audit.get("shadowRef").is_none());
        }
    }
    Ok(())
}

#[tokio::test]
async fn signed_second_round_rejects_substituted_intent_and_burns_nonce() -> Result {
    let (mut lab, _rig, phone) = Phone::connected(Barrier::None).await?;
    lab.sql.execute(
        "INSERT INTO project_worktrees(run_id,branch,base_sha,created_at) VALUES(?1,'test',?2,0)",
        params![lab.runs[0], "a".repeat(40)],
    )?;
    lab.sql.execute("UPDATE companion_devices SET grants_json=json_insert(grants_json,'$[#]','discard_without_snapshot')
        WHERE id=?1", [PHONE])?;
    for field in [
        "snapshot",
        "seats",
        "maxBudgetTokens",
        "confirm",
        "notBefore",
    ] {
        let mut raw = task();
        let method = match field {
            "snapshot" => {
                raw = json!({"worktreeId":lab.runs[0], "snapshot":true});
                "worktree.discard"
            }
            "seats" => {
                raw["mode"] = json!("race");
                raw["seats"] = json!([{"seatId":"a","model":"sol"},{"seatId":"b","model":"sol"}]);
                "orch.start"
            }
            _ => "orch.start",
        };
        let rid = arr_kernel::ids::new_id();
        let (second, _) = phone.approve(&mut lab, method, raw, &rid).await?;
        let mut changed = second.clone();
        changed.as_object_mut().ok_or("payload")?.remove("auth");
        match field {
            "snapshot" => changed[field] = json!(false),
            "seats" => changed[field][0]["model"] = json!("other"),
            "confirm" => changed[field]["digest"] = json!("0".repeat(64)),
            _ => changed[field] = json!(101),
        }
        let mut changed = signed(&phone.device, phone.id, method, changed, &rid)?;
        changed["auth"]["webauthn"] = second["auth"]["webauthn"].clone();
        let before: i64 = lab.sql.query_row(
            "SELECT count(*) FROM approval_audit
            WHERE request_id=?1 AND outcome='rejected'",
            [&rid],
            |r| r.get(0),
        )?;
        let rejected = lab.call(phone.id, method, changed).await?;
        if field == "notBefore" {
            assert_eq!(rejected["error"]["code"], -32602);
        } else {
            assert_eq!(
                rejected["error"]["data"]["code"], "CONFIRMATION_REQUIRED",
                "{field}: {rejected}"
            );
            assert_ne!(
                rejected["error"]["data"]["detail"]["webauthn"]["nonce"],
                second["auth"]["webauthn"]["nonce"]
            );
            assert!(lab.sql.query_row(
                "SELECT count(*)>?1 FROM approval_audit WHERE outcome='rejected'
                AND request_id=?2",
                params![before, rid],
                |r| r.get::<_, bool>(0)
            )?);
        }
        let retry = lab.call(phone.id, method, second).await?;
        assert_eq!(
            retry["error"]["data"]["code"], "CONFIRMATION_REQUIRED",
            "{retry}"
        );
        assert_eq!(counter(&lab)?, 5);
        assert!(lab.sql.query_row(
            "SELECT discarded_at IS NULL AND (SELECT count(*) FROM orchestration_runs)=2
            AND (SELECT count(*) FROM sessions)=2 FROM project_worktrees",
            [],
            |r| r.get::<_, bool>(0)
        )?);
    }
    Ok(())
}

#[tokio::test]
async fn nonce_quota_is_per_session_and_expires() -> Result {
    let (mut lab, id, key, _) = setup().await?;
    for i in 0..=64 {
        let request = signed(&key, id, "orch.start", task(), &format!("quota-{i}"))?;
        let reply = lab.call(id, "orch.start", request).await?;
        let expected = if i == 64 {
            "RATE_LIMITED"
        } else {
            "CONFIRMATION_REQUIRED"
        };
        assert_eq!(reply["error"]["data"]["code"], expected, "{reply}");
    }
    lab.advance(120_000);
    let request = signed_at(&key, id, "orch.start", task(), REQUEST, 180_000)?;
    let reply = lab.call(id, "orch.start", request).await?;
    assert_eq!(reply["error"]["data"]["code"], "CONFIRMATION_REQUIRED");
    lab.router.configure_relying_party(
        RpConfig {
            rp_id: String::new(),
            allowed_origins: vec![ORIGIN.into()],
        },
        |_, _| {},
    );
    let request = signed_at(&key, id, "orch.start", task(), REQUEST, 180_000)?;
    let reply = lab.call(id, "orch.start", request).await?;
    assert_eq!(reply["error"]["code"], -32603);
    assert!(reply["error"]["data"]["detail"]["retryAfterMs"].is_null());
    Ok(())
}

#[tokio::test]
async fn stop_compares_live_state_before_admitting_cancellation() -> Result {
    let (mut lab, rig, phone) = Phone::connected(Barrier::Summary).await?;
    let run = rig.start(&lab, false, false, false).await?;
    rig.summary(&run).await?;
    let stop = |state: &str| {
        signed(
            &phone.device,
            phone.id,
            "run.stop",
            json!({"runId":run,"expectedState":state}),
            REQUEST,
        )
    };
    let stale = lab.call(phone.id, "run.stop", stop("reporting")?).await?;
    assert_eq!(stale["error"]["data"]["code"], "RUN_STATE_STALE", "{stale}");
    assert_eq!(
        stale["error"]["data"]["detail"]["state"],
        "awaiting_decision"
    );
    assert!(!lab.sql.query_row(
        "SELECT EXISTS(SELECT 1 FROM approval_audit
        WHERE request_id=?1 AND outcome='succeeded')",
        [REQUEST],
        |r| r.get::<_, bool>(0)
    )?);
    let reply = lab
        .call(phone.id, "run.stop", stop("awaiting_decision")?)
        .await?;
    assert_eq!(reply["result"], json!({}), "{reply}");
    let duplicate = lab
        .call(phone.id, "run.stop", stop("awaiting_decision")?)
        .await?;
    assert_eq!(duplicate["error"]["data"]["code"], "REQUEST_REPLAYED");
    rig.engine.stop().await;
    Ok(())
}

async fn start_race(barrier: Barrier) -> Result<(Lab, Rig, Value)> {
    let (mut lab, rig, phone) = Phone::connected(barrier).await?;
    engine::git(&lab.root, None, &["init"])?;
    engine::git(&lab.root, None, &["commit", "--allow-empty", "-m", "base"])?;
    let mut raw = task();
    raw["mode"] = json!("race");
    raw["seats"] = json!([{"seatId":"a","model":"sol"},{"seatId":"b","model":"sol"}]);
    raw["maxBudgetTokens"] = json!(10);
    let (second, expected) = phone.approve(&mut lab, "orch.start", raw, REQUEST).await?;
    let reply = lab.call(phone.id, "orch.start", second).await?;
    assert_eq!(reply["result"]["independence"], "low", "{reply}");
    let audit = phone.audit(&lab, REQUEST, &expected)?;
    assert_eq!(audit["execution"], "sandbox");
    assert_eq!(audit["maxBudgetTokens"], 10);
    assert!(audit["workflowId"].is_string());
    assert_eq!(
        lab.sql.query_row(
            "SELECT count(*) FROM approval_audit WHERE action='run.dispatch'
             AND request_id=?1 AND outcome='succeeded'",
            [REQUEST],
            |r| r.get::<_, u32>(0)
        )?,
        1
    );
    Ok((lab, rig, reply))
}

#[tokio::test]
async fn race_writers_use_their_reserved_worktrees_concurrently() -> Result {
    use std::time::Duration;
    let (lab, rig, reply) = start_race(Barrier::ParallelWrites).await?;
    let run = reply["result"]["runId"].as_str().ok_or("run")?;
    tokio::time::timeout(Duration::from_secs(30), rig.replay.writers.wait()).await?;
    let mut paths = std::collections::HashSet::new();
    for (index, seat) in ["a", "b"].into_iter().enumerate() {
        let started = &reply["result"]["seats"][index];
        assert_eq!(started["seatId"], seat);
        let (tree, path, span): (String, String, String) = lab.sql.query_row(
            "SELECT w.id, w.path, s.span_id FROM orchestration_runs r
             JOIN orchestration_steps s ON s.run_id=r.id
             JOIN card_worktrees w ON w.run_id=r.id AND w.task_card_id=s.task_card_id
                 AND w.attempt=s.attempt
             JOIN json_each(r.pins_json,'$.raceWorktrees') t
                 ON t.key=json_extract(s.output_json,'$.workflowNodeId') AND t.value=w.id
             WHERE r.id=?1 AND json_type(r.pins_json,'$.raceWorktrees')='object'
                 AND t.key=?2 AND w.state='executing' AND s.state='running'",
            params![run, format!("seat-{index}")],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        assert_eq!(started["worktreeId"], tree);
        let root = std::fs::canonicalize(path)?;
        assert_eq!(std::fs::read_to_string(root.join("source.txt"))?, span);
        assert!(paths.insert(root));
    }
    assert!(!lab.root.join("source.txt").exists());
    rig.replay.writers.wait().await;
    rig.until(run, |v| {
        v.steps.len() == 2
            && v.steps
                .iter()
                .all(|s| s.state == arr_kernel::ipc::dto::StepState::Done)
    })
    .await?;
    rig.engine.stop().await;
    Ok(())
}

#[tokio::test]
async fn race_has_one_dispatch_audit_and_one_shared_budget() -> Result {
    use std::time::Duration;
    let (lab, rig, reply) = start_race(Barrier::Slot).await?;
    let run = reply["result"]["runId"].as_str().ok_or("run")?;
    tokio::time::timeout(Duration::from_secs(30), rig.replay.started.notified()).await?;
    rig.until(run, |v| {
        v.steps.len() == 2
            && v.steps
                .iter()
                .all(|s| s.state == arr_kernel::ipc::dto::StepState::Running)
    })
    .await?;
    rig.replay.release.notify_one();
    let view = rig
        .until(run, |v| {
            v.steps
                .iter()
                .any(|s| s.state == arr_kernel::ipc::dto::StepState::Pending)
                && v.state == arr_kernel::ipc::dto::OrchestrationState::AwaitingDecision
        })
        .await?;
    assert_eq!(rig.replay.calls.lock().map_err(|_| "calls")?.len(), 1);
    assert_eq!(
        view.decisions
            .iter()
            .filter(|d| d.kind == arr_kernel::ipc::dto::DecisionKind::BudgetExceeded)
            .count(),
        1
    );
    rig.decide(engine::decision(&view, "raise_budget")?).await?;
    rig.until(run, |v| {
        v.steps
            .iter()
            .filter(|s| s.state == arr_kernel::ipc::dto::StepState::Done)
            .count()
            == 2
    })
    .await?;
    let seats = reply["result"]["seats"].as_array().ok_or("seats")?;
    assert_eq!(seats.len(), 2);
    assert_ne!(seats[0]["worktreeId"], seats[1]["worktreeId"]);
    assert!(lab.sql.query_row(
        "SELECT count(*)=2 AND count(DISTINCT task_card_id)=2 AND count(DISTINCT path)=2
         FROM card_worktrees WHERE run_id=?1",
        [run],
        |r| r.get::<_, bool>(0)
    )?);
    for seat in seats {
        assert!(lab.sql.query_row(
            "SELECT EXISTS(SELECT 1 FROM card_worktrees WHERE id=?1 AND run_id=?2)",
            params![seat["worktreeId"].as_str(), run],
            |r| r.get::<_, bool>(0)
        )?);
    }
    assert_eq!(rig.replay.calls.lock().map_err(|_| "calls")?.len(), 2);
    rig.engine.stop().await;
    Ok(())
}

mod sink {
    use super::{setup, signed, support, Arc, Result, PHONE};
    use arr_ccp::frame::{self, FrameKind};
    use arr_kernel::companion::{devices, CompanionSink};
    use arr_kernel_api::{companion::*, TestOnly};
    use serde_json::{json, Value};
    use tokio::sync::Mutex;

    #[derive(Default)]
    struct Wire {
        sent: Mutex<Vec<(PipeId, Vec<u8>)>>,
        closed: Mutex<Vec<PipeId>>,
    }

    #[async_trait::async_trait]
    impl CompanionTransport for Wire {
        async fn send(
            &self,
            pipe: PipeId,
            frame: Vec<u8>,
        ) -> std::result::Result<(), TransportError> {
            self.sent.lock().await.push((pipe, frame));
            Ok(())
        }
        async fn close(&self, pipe: PipeId) {
            self.closed.lock().await.push(pipe);
        }
        async fn apply(
            &self,
            _: TransportConfig,
        ) -> std::result::Result<TransportStatus, TransportError> {
            unreachable!()
        }
    }

    #[tokio::test]
    async fn ik_push_revocation_and_protocol_failure_close_the_correct_lane() -> Result {
        let vector: Value =
            serde_json::from_str(include_str!("../../arr-ccp/vectors/noise-ik.json"))?;
        let p = &vector["prologue"];
        let local = Some(support::bytes(&p["dtls_fp_responder_hex"])?);
        let remote = Some(support::bytes(&p["dtls_fp_initiator_hex"])?);
        let first = hex::decode(vector["messages"][0]["ciphertext"].as_str().ok_or("ik")?)?;
        let handshake = frame::encode(FrameKind::NoiseHandshake, &first).map_err(|_| "frame")?;
        for cause in ["bad_frame", "bad_aead", "desktop", "self"] {
            let (lab, _, key, _) = setup().await?;
            let dir = lab.paths.data_dir.join("companion");
            std::fs::create_dir_all(&dir)?;
            std::fs::write(
                dir.join("gateway.noise"),
                support::bytes::<32>(&vector["resp_static"])?,
            )?;
            let router = Arc::new(Mutex::new(lab.router));
            let wire = Arc::new(Wire::default());
            let sink = CompanionSink::new(router.clone(), wire.clone());
            let pipe = PipeId(3);
            sink.on_open(PipeId(1), PathTag::Lan, local, None).await;
            sink.on_open(PipeId(2), PathTag::Lan, local, remote).await;
            sink.on_frame(PipeId(2), vec![1, 0x10, 0]).await;
            assert_eq!(*wire.closed.lock().await, vec![PipeId(1), PipeId(2)]);
            sink.on_open(pipe, PathTag::Lan, local, remote).await;
            assert!(sink.session_for_test(TestOnly::new(), pipe).await.is_none());
            sink.on_frame(pipe, handshake.clone()).await;
            let id = sink
                .session_for_test(TestOnly::new(), pipe)
                .await
                .ok_or("open")?;
            sink.push_to_session(id, b"{}").await?;
            match cause {
                "desktop" => devices::revoke(router.lock().await.sessions(), PHONE).await?,
                "self" => {
                    let params = signed(&key, id, "device.self_revoke", json!({}), "self-revoke")?;
                    let request = json!({"jsonrpc":"2.0","id":"1","method":"device.self_revoke","params":params});
                    let reply = router
                        .lock()
                        .await
                        .handle(id, request.to_string().as_bytes())
                        .await;
                    assert!(serde_json::from_slice::<Value>(&reply)?["result"].is_object());
                }
                "bad_frame" => sink.on_frame(pipe, vec![1, 0xff]).await,
                _ => sink.on_frame(pipe, vec![1, 0x20, 1, 2, 3]).await,
            }
            sink.flush_closures().await;
            sink.on_close(pipe).await;
            assert!(sink.push_to_session(id, b"{}").await.is_err());
            assert_eq!(*wire.closed.lock().await, vec![PipeId(1), PipeId(2), pipe]);
            let frames = wire.sent.lock().await;
            let kinds: Vec<_> = frames
                .iter()
                .map(|(target, f)| {
                    assert_eq!(*target, pipe);
                    frame::decode(f).map(|(k, _)| k).map_err(|_| "frame")
                })
                .collect::<std::result::Result<_, _>>()?;
            assert_eq!(
                kinds,
                [
                    FrameKind::NoiseHandshake,
                    FrameKind::NoiseTransport,
                    FrameKind::NoiseTransport,
                    FrameKind::Close
                ]
            );
            if cause.starts_with("bad") {
                let reason: String = lab.sql.query_row(
                    "SELECT close_reason FROM companion_sessions WHERE id=?1",
                    [id.hex()],
                    |r| r.get(0),
                )?;
                assert_eq!(reason, "protocol_error");
            }
        }
        Ok(())
    }
}
