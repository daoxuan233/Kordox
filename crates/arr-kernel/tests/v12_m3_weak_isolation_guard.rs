#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

use support::{Lab, Result};

use arr_kernel::{
    approval::{confirm, guard::Action},
    ipc::dto::{DecisionKind, OrchestrationRunView, OrchestrationState},
    storage::repo::decisions::DecisionActor,
};
use arr_kernel_api::{
    companion::PathTag, ActorContext, ConfirmReason, ErrorCode, SessionEvidence, Tier,
    VerifiedCompanion,
};
use serde_json::json;

async fn blocked(lab: &Lab) -> Result<(engine::Rig, OrchestrationRunView)> {
    let rig = engine::Rig::new(lab, engine::Barrier::None)?;
    lab.sql.execute("UPDATE exe_caps SET caps_json=json_set(caps_json,'$.sandbox.declared',json_object('kind','wrappable'))",[])?;
    let run = rig.start(lab, true, false, false).await?;
    let view = rig
        .until(&run, |v| {
            v.state == OrchestrationState::AwaitingDecision || v.ended_at.is_some()
        })
        .await?;
    assert_eq!(view.state, OrchestrationState::AwaitingDecision);
    assert_eq!(view.decisions[0].kind, DecisionKind::SandboxUnavailable);
    Ok((rig, view))
}

#[tokio::test]
async fn no_direct_resolution_no_unconfirmed_dispatch_no_cross_attempt() -> Result {
    let lab = Lab::new()?;
    let (rig, view) = blocked(&lab).await?;
    let mut req = engine::decision(&view, "run_weak_isolation")?;
    assert!(lab
        .db
        .resolve_decision(
            &req.decision_id,
            req.rev,
            req.choice,
            None,
            None,
            DecisionActor::User
        )
        .await
        .is_err());
    let submit = |r| {
        rig.engine
            .decide_as(ActorContext::desktop(), Some(rig.config.clone()), r)
    };
    let challenge = submit(req.clone()).await.err().ok_or("missing T3")?;
    assert_eq!(challenge.code, ErrorCode::ConfirmationRequired);
    let detail = challenge.detail.ok_or("missing challenge")?;
    assert_eq!(detail["tier"], "t3");
    assert_eq!(detail["reason"], "run_weak_isolation");
    let gate = |attempt: u32| {
        confirm::issue(
            ConfirmReason::RunWeakIsolation,
            Tier::T3,
            &json!({"runId":view.id,"decisionId":req.decision_id,"rev":req.rev.to_string(),"stepId":view.steps[0].id,"attempt":attempt,"choice":req.choice}),
        )
    };
    req.confirm = Some(gate(view.steps[0].attempt + 1)?);
    assert_eq!(
        submit(req.clone()).await.err().ok_or("wrong attempt")?.code,
        ErrorCode::ConfirmDigestMismatch
    );
    assert!(rig.replay.calls.lock().map_err(|_| "calls")?.is_empty());
    req.confirm = Some(gate(view.steps[0].attempt)?);
    assert_eq!(detail["digest"], req.confirm.as_ref().ok_or("gate")?.digest);
    submit(req.clone()).await?;
    let done = rig.until(&view.id, |v| v.ended_at.is_some()).await?;
    assert_eq!(done.state, OrchestrationState::Completed);
    let before = lab.db.events_since(&view.id, 0, 100).await?.len();
    assert!(submit(req.clone()).await.is_err());
    req.request_id = arr_kernel::ids::new_id();
    assert!(submit(req.clone()).await.is_err());
    assert_eq!(lab.db.events_since(&view.id, 0, 100).await?.len(), before);
    assert_eq!(rig.replay.calls.lock().map_err(|_| "calls")?.len(), 1);
    let span = lab
        .db
        .get_span(done.steps[0].span_id.as_deref().ok_or("span")?)
        .await?
        .ok_or("span")?;
    assert_eq!(json!(span.view)["sandbox"]["strength"], "Weak");
    let audits:i64=lab.sql.query_row("SELECT count(*) FROM approval_audit WHERE target_id=?1 AND tier='t3' AND outcome='succeeded' AND channel='desktop'",[&req.decision_id],|r|r.get(0))?;
    assert_eq!(audits, 1);
    rig.engine.stop().await;
    Ok(())
}

#[tokio::test]
async fn even_t3_full_is_forbidden_on_both_companion_paths() -> Result {
    let lab = Lab::new()?;
    lab.seed()?;
    lab.sql
        .execute("UPDATE companion_devices SET tier_max='t3_full'", [])?;
    let (rig, view) = blocked(&lab).await?;
    let action = Action::OrchestrationDecision(Some(ConfirmReason::RunWeakIsolation))
        .descriptor(view.decisions[0].id.clone());
    assert!(action.desktop_only);
    assert_eq!(action.tier, Tier::T3);
    for path in [PathTag::Lan, PathTag::Relay] {
        let req = engine::decision(&view, "run_weak_isolation")?;
        let actor = ActorContext::companion_for_test(VerifiedCompanion {
            device_id: support::PHONE.into(),
            request_id: req.request_id.clone(),
            sig: "signed".into(),
            session: SessionEvidence {
                session_id: [1; 16],
                path,
            },
            webauthn: None,
        });
        let err = rig
            .engine
            .decide_as(actor, Some(rig.config.clone()), req)
            .await
            .err()
            .ok_or("accepted companion")?;
        assert_eq!(err.code, ErrorCode::GuardForbidden);
    }
    assert_eq!(lab.sql.query_row("SELECT count(DISTINCT channel) FROM approval_audit WHERE target_id=?1 AND tier='t3' AND outcome='forbidden'",[&view.decisions[0].id],|r|r.get::<_,i64>(0))?,2);
    assert!(rig.replay.calls.lock().map_err(|_| "calls")?.is_empty());
    rig.engine.stop().await;
    Ok(())
}
