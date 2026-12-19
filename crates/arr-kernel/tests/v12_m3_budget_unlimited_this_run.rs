#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

use arr_ccp::{
    digest::{request_message, webauthn_challenge, ChallengeInput},
    wire::WebAuthnAssertion,
};
use arr_kernel::{
    approval::confirm,
    companion::session::RpConfig,
    error::ErrorCode,
    ipc::dto::{
        DecisionState, OrchStartReq, OrchestrationRunView, OrchestrationState, ReviewConfig,
    },
    orchestrator::workflow::builtin_layout_design_template,
    storage::repo::settings::budget::{load, BudgetLimits, Dimension},
};
use arr_kernel_api::{ActorContext, ConfirmReason, Tier};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine as _};
use engine::{Barrier, Rig};
use ring::{rand::SystemRandom, signature};
use rusqlite::params;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use support::{Lab, Result, PHONE};

async fn pending_cost_override(lab: &Lab) -> Result<(Rig, OrchestrationRunView)> {
    let mut rig = Rig::new(lab, Barrier::None)?;
    Arc::make_mut(&mut rig.config)
        .aliases
        .get_mut("sol")
        .ok_or("sol")?
        .cli_model = Some("unpriced-fixture".into());
    let mut template = builtin_layout_design_template();
    template.id = "cost-override-fixture".into();
    template.builtin = false;
    template.dispatcher.enabled = false;
    template.edges.clear();
    template.gates.clear();
    template.nodes.retain(|n| n.id == "summarize");
    let node = template.nodes.first_mut().ok_or("summary")?;
    node.role_slot = Some("codex".into());
    node.binding = Some(serde_json::from_value(json!({"driverId":"codex"}))?);
    lab.db.save_workflow_template(template.clone()).await?;
    lab.db
        .set_project_budget_default("p1", BudgetLimits::new(10_000, 10))
        .await?;
    let start: OrchStartReq = serde_json::from_value(json!({
        "sessionId":"p1", "prompt":"Review.", "workflowId":template.id, "mode":"auto",
        "execution":"plan_only", "refs":[], "pins":{},
        "review":ReviewConfig { master: false, ..Default::default() }
    }))?;
    let run = rig.engine.start(rig.config.clone(), start).await?.run_id;
    let pending = rig
        .until(&run, |v| v.state == OrchestrationState::AwaitingDecision)
        .await?;
    Ok((rig, pending))
}

#[tokio::test]
async fn cost_exception_is_t2_atomic_dimension_scoped_and_replays_without_writes() -> Result {
    let lab = Lab::new()?;
    let (rig, pending) = pending_cost_override(&lab).await?;
    let run = pending.id.clone();
    let decide = |req| {
        rig.engine
            .decide_as(ActorContext::desktop(), Some(rig.config.clone()), req)
    };
    let card = pending
        .decisions
        .iter()
        .find(|d| d.state == DecisionState::Pending)
        .ok_or("budget card")?;
    let context: Value = serde_json::from_str(&card.context)?;
    assert_eq!(context["exceededDims"], json!(["cost"]));
    assert!(rig.replay.calls.lock().map_err(|_| "calls")?.is_empty());
    let req = engine::decision(&pending, "unlimited_this_run")?;
    let error = decide(req.clone()).await.err().ok_or("T2 is required")?;
    assert_eq!(error.code, ErrorCode::ConfirmationRequired);
    let payload = json!({"runId":run,"decisionId":card.id,"rev":card.rev.to_string(),
        "choice":"unlimited_this_run","dims":["cost"],"note":null});
    let mut raw = serde_json::to_value(req)?;
    raw["confirm"] = json!(confirm::issue(
        ConfirmReason::BudgetOverride,
        Tier::T2,
        &payload
    )?);
    let req = serde_json::from_value::<arr_kernel::ipc::dto::OrchDecideReq>(raw)?;
    lab.sql.execute_batch(
        "CREATE TRIGGER reject_override BEFORE UPDATE OF choice ON decisions
         WHEN NEW.choice='unlimited_this_run' BEGIN SELECT RAISE(ABORT,'fixture'); END;",
    )?;
    assert_eq!(
        decide(req.clone())
            .await
            .err()
            .ok_or("injected abort")?
            .code,
        ErrorCode::DbError
    );
    lab.sql.execute_batch("DROP TRIGGER reject_override;")?;
    assert!(!load(&lab.sql, &run)?
        .ok_or("budget")?
        .unlimited(Dimension::Cost));
    let audit = || {
        lab.sql.query_row(
            "SELECT count(*) FROM approval_audit WHERE request_id=?1 AND action='budget.override'
         AND tier='t2' AND outcome='succeeded' AND json_extract(detail_json,'$.dims[0]')='cost'",
            [&req.request_id],
            |row| row.get::<_, u32>(0),
        )
    };
    assert_eq!(audit()?, 0);
    let accepted = serde_json::to_value(decide(req.clone()).await?)?;
    let done = rig.until(&run, |v| v.ended_at.is_some()).await?;
    assert_eq!(done.state, OrchestrationState::Completed);
    let state = load(&lab.sql, &run)?.ok_or("budget")?;
    assert!(state.unlimited(Dimension::Cost));
    assert!(!state.unlimited(Dimension::Tokens));
    assert_eq!(state.limits.max_tokens, 10_000);
    assert_eq!(audit()?, 1);
    let events = lab.db.events_since(&run, 0, 100).await?;
    let unlimited = events
        .iter()
        .find(|e| e.kind == "budget.unlimited")
        .ok_or("unlimited event")?;
    assert_eq!(unlimited.payload["dims"], json!(["cost"]));
    let data_version = || {
        lab.sql
            .pragma_query_value(None, "data_version", |r| r.get::<_, i64>(0))
    };
    let before = data_version()?;
    assert_eq!(serde_json::to_value(decide(req.clone()).await?)?, accepted);
    assert_eq!(data_version()?, before);
    let mut changed = req.clone();
    changed.note = Some("different".into());
    assert_eq!(
        decide(changed)
            .await
            .err()
            .ok_or("conflicting replay")?
            .code,
        ErrorCode::IdempotencyConflict
    );
    assert_eq!(audit()?, 1);
    rig.engine.stop().await;
    Ok(())
}

#[tokio::test]
async fn companion_t2_confirms_the_same_frozen_dimensions_as_desktop() -> Result {
    use signature::{EcdsaKeyPair, KeyPair as _};

    const METHOD: &str = "decision.resolve";
    const RP: &str = "pwa-preview.example.com";
    const ORIGIN: &str = "https://pwa-preview.example.com";
    const CREDENTIAL: &[u8] = b"budget-override-fixture";
    let rng = SystemRandom::new();
    let key = |alg: &'static signature::EcdsaSigningAlgorithm| -> Result<EcdsaKeyPair> {
        let pkcs8 = EcdsaKeyPair::generate_pkcs8(alg, &rng).map_err(|_| "generate key")?;
        EcdsaKeyPair::from_pkcs8(alg, pkcs8.as_ref(), &rng).map_err(|_| "load key".into())
    };
    let spki = |key: &EcdsaKeyPair| -> Result<String> {
        let mut der = hex::decode("3059301306072a8648ce3d020106082a8648ce3d030107034200")?;
        der.extend_from_slice(key.public_key().as_ref());
        Ok(B64.encode(der))
    };
    let mut lab = Lab::new()?;
    let (rig, pending) = pending_cost_override(&lab).await?;
    let req = engine::decision(&pending, "unlimited_this_run")?;
    let desktop = rig
        .engine
        .decide_as(
            ActorContext::desktop(),
            Some(rig.config.clone()),
            req.clone(),
        )
        .await
        .err()
        .ok_or("desktop should require confirmation")?;
    assert_eq!(desktop.code, ErrorCode::ConfirmationRequired);
    let desktop = desktop.detail.ok_or("desktop challenge")?;
    assert_eq!(desktop["tier"], "t2");

    lab.seed()?;
    let device = key(&signature::ECDSA_P256_SHA256_FIXED_SIGNING)?;
    let credential = key(&signature::ECDSA_P256_SHA256_ASN1_SIGNING)?;
    lab.sql.execute(
        "UPDATE companion_devices SET sign_pub_spki=?1, webauthn_pub_spki=?2,
         webauthn_alg=-7, webauthn_cred=?3, webauthn_registered_at=1,
         grants_json=json_insert(grants_json,'$[#]','budget_override') WHERE id=?4",
        params![
            spki(&device)?,
            spki(&credential)?,
            B64.encode(CREDENTIAL),
            PHONE
        ],
    )?;
    let id = lab.open().await?;
    let services = rig.services(&lab);
    lab.router.configure_methods(
        services,
        RpConfig {
            rp_id: RP.into(),
            allowed_origins: vec![ORIGIN.into()],
        },
        |_, _| {},
    );
    let sid = id.hex();
    let mut session = [0; 16];
    hex::decode_to_slice(&sid, &mut session)?;
    let rid = &req.request_id;
    let ts = (lab.clock)();
    let signed = |mut raw: Value| -> Result<Value> {
        let msg = request_message(METHOD, &raw, rid, &session, PHONE, ts)
            .map_err(|_| "request message")?;
        let sig = device.sign(&rng, &msg).map_err(|_| "request signature")?;
        raw["auth"] = json!({"requestId":rid,"ts":ts,"sig":B64.encode(sig.as_ref())});
        Ok(raw)
    };
    let mut raw = json!({"runId":req.run_id,"decisionId":req.decision_id,
        "expectedRev":req.rev,"choice":"unlimited_this_run"});
    let first = lab.call(id, METHOD, signed(raw.clone())?).await?;
    assert_eq!(
        first["error"]["data"]["code"], "CONFIRMATION_REQUIRED",
        "{first}"
    );
    let detail = &first["error"]["data"]["detail"];
    let gate = &detail["confirm"];
    assert_eq!(gate["reason"], "budget_override");
    assert_eq!(gate["digest"], desktop["digest"]);
    assert_eq!(gate["summary"]["dims"], json!(["cost"]));
    assert!(detail.get("confirmCode").is_none());
    let nonce = detail["webauthn"]["nonce"].as_str().ok_or("nonce")?;
    let challenge = webauthn_challenge(&ChallengeInput {
        method: METHOD,
        action: METHOD,
        tier: "t2",
        nonce,
        device_id: PHONE,
        session_id: &sid,
        request_id: rid,
        confirm_digest: gate["digest"].as_str().ok_or("confirm digest")?,
        params_digest: detail["params"]["digest"].as_str().ok_or("params digest")?,
    })
    .map_err(|_| "WebAuthn challenge")?;
    raw["confirm"] = json!({"reason":gate["reason"],"digest":gate["digest"]});
    let mut approved = signed(raw)?;
    let client = json!({"type":"webauthn.get","origin":ORIGIN,"challenge":B64.encode(challenge)})
        .to_string();
    let mut authenticator = Sha256::digest(RP.as_bytes()).to_vec();
    authenticator.push(5);
    authenticator.extend(1u32.to_be_bytes());
    let mut message = authenticator.clone();
    message.extend(Sha256::digest(client.as_bytes()));
    let sig = credential
        .sign(&rng, &message)
        .map_err(|_| "WebAuthn signature")?;
    approved["auth"]["webauthn"] = serde_json::to_value(WebAuthnAssertion {
        cred_id: B64.encode(CREDENTIAL),
        nonce: nonce.into(),
        authenticator_data: B64.encode(authenticator),
        client_data_json: B64.encode(client),
        signature: B64.encode(sig.as_ref()),
    })?;
    let accepted = lab.call(id, METHOD, approved.clone()).await?;
    assert_eq!(accepted["result"], json!({}), "{accepted}");
    rig.until(&req.run_id, |v| v.ended_at.is_some()).await?;
    let state = load(&lab.sql, &req.run_id)?.ok_or("budget")?;
    assert!(state.unlimited(Dimension::Cost));
    assert!(!state.unlimited(Dimension::Tokens));
    let audit: u32 = lab.sql.query_row(
        "SELECT count(*) FROM approval_audit WHERE request_id=?1 AND action='budget.override'
         AND actor_device_id=?2 AND tier='t2' AND outcome='succeeded' AND webauthn_used=1",
        params![rid, PHONE],
        |row| row.get(0),
    )?;
    assert_eq!(audit, 1);
    let version = |db: &rusqlite::Connection| {
        db.pragma_query_value(None, "data_version", |r| r.get::<_, i64>(0))
    };
    let before = version(&lab.sql)?;
    let replay = lab.call(id, METHOD, approved).await?;
    assert_eq!(replay, accepted);
    assert_eq!(version(&lab.sql)?, before);
    rig.engine.stop().await;
    Ok(())
}
