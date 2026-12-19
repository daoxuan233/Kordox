#[path = "../src/companion/test_support.rs"]
pub mod support;

use std::{
    fs,
    time::{Duration, Instant},
};

use arr_ccp::wire::DeviceTier;
use arr_kernel::{
    companion::devices::{self, Policy},
    error::ErrorCode,
    ids::new_id,
    ipc::dto::{SandboxMergePreviewReq, SandboxMergeReq},
    projects::write_lock::ProjectWriteLock,
    sandbox::FilesystemSandboxStore,
};
use arr_kernel_api::{
    companion::PathTag, ActorContext, CompanionFactors, SessionEvidence, TestOnly,
    VerifiedCompanion, WebAuthnEvidence,
};
use serde_json::json;
use support::{ik, Lab, Result, PEER, PHONE};

fn files(lab: &Lab) -> Result {
    fs::create_dir_all(lab.paths.data_dir.join("companion"))?;
    fs::write(lab.key(PHONE), [2; 32])?;
    fs::write(lab.key(PEER), [3; 32])?;
    Ok(())
}

#[tokio::test]
async fn committed_revocation_precedes_dispatch_and_leaves_other_device_live() -> Result {
    let mut lab = Lab::new()?;
    lab.seed()?;
    files(&lab)?;
    let id = lab.open().await?;
    let other = lab.open().await?;
    devices::revoke(lab.router.sessions(), PEER).await?;
    assert!(!lab.key(PEER).exists() && lab.key(PHONE).exists());
    assert!(lab.call(id, "project.list", json!({})).await?["result"].is_object());
    assert!(lab.router.sessions().contains(other));
    // run.start is registered: the live session reaches parameter validation,
    // while the same malformed request below must lose to revocation.
    assert_eq!(
        lab.call(id, "run.start", json!({})).await?["error"]["code"],
        -32602
    );
    assert_eq!(
        lab.call(id, "companion.unimplemented", json!({})).await?["error"]["code"],
        -32601
    );
    devices::revoke(lab.router.sessions(), PHONE).await?;
    lab.advance(1);
    for session in [id, other] {
        assert!(!lab.router.sessions().contains(session));
        let denied = lab.call(session, "run.start", json!({})).await?;
        assert_eq!(denied["error"]["data"]["code"], "DEVICE_REVOKED");
    }
    let closed = lab.router.sessions().drain_closures();
    assert_eq!(closed.len(), 2);
    for c in closed {
        assert_eq!(c.close_frame, [1, 0x30]);
        assert_eq!(c.notification.ok_or("closing missing")?[..2], [1, 0x20]);
    }
    assert!(!lab.key(PHONE).exists());
    let rows: i64 = lab.sql.query_row(
        "SELECT count(*) FROM companion_sessions WHERE close_reason='revoked'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(rows, 2);
    Ok(())
}

#[tokio::test]
async fn evict_p99_measures_only_removal_and_closing_frames() -> Result {
    let mut lab = Lab::new()?;
    lab.seed()?;
    let mut timings = Vec::with_capacity(1000);
    for _ in 0..1000 {
        lab.open().await?;
        let start = Instant::now();
        let removed = devices::evict(lab.router.sessions(), PHONE);
        timings.push(start.elapsed());
        assert_eq!(removed, 1);
        assert_eq!(lab.router.sessions().drain_closures().len(), 1);
    }
    timings.sort_unstable();
    let p99 = timings[989];
    eprintln!("evict n=1000 p50={:?} p99={p99:?}", timings[499]);
    assert!(p99 < Duration::from_millis(50));
    Ok(())
}

#[tokio::test]
async fn unchanged_epoch_never_short_circuits_revoked_at() -> Result {
    let mut lab = Lab::new()?;
    lab.seed()?;
    files(&lab)?;
    let id = lab.open().await?;
    lab.sql.execute(
        "UPDATE companion_devices SET revoked_at=1 WHERE id=?1",
        [PHONE],
    )?;
    let response = lab.call(id, "run.start", json!({})).await?;
    assert_eq!(response["error"]["data"]["code"], "DEVICE_REVOKED");
    assert!(!lab.router.sessions().contains(id));
    assert!(!lab.key(PHONE).exists() && lab.key(PEER).exists());
    Ok(())
}

#[tokio::test]
async fn revoke_on_either_side_of_the_establishment_snapshot() -> Result {
    for before in [true, false] {
        let mut lab = Lab::new()?;
        lab.seed()?;
        let revoke = || {
            lab.sql.execute_batch(
                "BEGIN IMMEDIATE;
             UPDATE companion_devices SET revoked_at=1,revoke_reason='desktop';
             UPDATE companion_settings SET revocation_epoch=revocation_epoch+1;
             COMMIT;",
            )
        };
        if before {
            revoke()?;
        }
        let mut injected = Ok(());
        let result = lab
            .router
            .sessions()
            .open_with_hook(TestOnly::new(), ik()?, || {
                if !before {
                    injected = revoke();
                }
            })
            .await;
        injected?;
        assert!(matches!(result, Err(e) if e.code == ErrorCode::DeviceRevoked));
        let count: i64 = lab
            .sql
            .query_row("SELECT count(*) FROM companion_sessions", [], |r| r.get(0))?;
        assert_eq!(count, 0);
    }
    Ok(())
}

#[tokio::test]
async fn mandatory_webauthn_is_locked_at_both_boundaries() -> Result {
    let lab = Lab::new()?;
    lab.seed()?;
    let policy = |enabled| Policy {
        scopes: vec!["p1".into()],
        tier_max: DeviceTier::T2,
        grants: vec![],
        allow_task_dispatch: false,
        max_task_budget_tokens: 100,
        require_webauthn_t2: enabled,
    };
    assert!(
        matches!(devices::update(&lab.db, PHONE, policy(false)).await,
        Err(e) if e.code == ErrorCode::InvalidArgument)
    );
    assert!(lab
        .sql
        .execute("UPDATE companion_devices SET require_webauthn_t2=0", [])
        .is_err());
    devices::update(&lab.db, PHONE, policy(true)).await?;
    Ok(())
}

#[tokio::test]
async fn regressed_guard_counter_rolls_back_merge_then_epoch_gate_purges_key() -> Result {
    let mut lab = Lab::new()?;
    lab.seed()?;
    lab.harvest().await?;
    files(&lab)?;
    let id = lab.open().await?;
    lab.sql.execute(
        "UPDATE companion_devices SET webauthn_sign_count=5 WHERE id=?1",
        [PHONE],
    )?;
    let store = FilesystemSandboxStore::new(&lab.paths);
    let req = SandboxMergePreviewReq {
        run_id: lab.runs[0].clone(),
        task_card_id: lab.cards[0].clone(),
        attempt: None,
        target_worktree_id: None,
    };
    let preview = store.clone().merge_preview(&lab.db, req.clone()).await?;
    let request = new_id();
    let actor = ActorContext::companion_for_test(VerifiedCompanion {
        device_id: PHONE.into(),
        session: SessionEvidence {
            session_id: [1; 16],
            path: PathTag::Lan,
        },
        request_id: request.clone(),
        sig: "demo".into(),
        webauthn: Some(WebAuthnEvidence {
            challenge: [2; 32],
            cred_id_sha256: [3; 32],
            sign_count: 4,
        }),
    })
    .with_test_factors(CompanionFactors {
        webauthn_challenge: [2; 32],
        confirm_code: None,
    });
    let result = store
        .merge_outputs_as(
            &lab.db,
            &ProjectWriteLock::default(),
            actor,
            SandboxMergeReq {
                run_id: req.run_id,
                task_card_id: req.task_card_id,
                attempt: None,
                target_worktree_id: None,
                expected_outputs_digest: preview.outputs_digest,
                expected_target_head: preview.target_head,
                expected_target_state: preview.target_state,
                idempotency_key: request,
                confirm: preview.confirm,
                approved_out_of_scope_paths: vec![],
                allow_remerge: false,
            },
        )
        .await;
    let Err(error) = result else {
        return Err("counter regression accepted".into());
    };
    assert_eq!(error.code, ErrorCode::GuardForbidden);
    assert_eq!(
        error.detail.ok_or("missing detail")?["reason"],
        "WebAuthnCounterRegressed"
    );
    let persisted: bool = lab.sql.query_row(
        "SELECT revoke_reason='counter_regressed' AND webauthn_sign_count=5
         AND (SELECT revocation_epoch FROM companion_settings)=1
         AND NOT EXISTS(SELECT 1 FROM sandbox_merges)
         FROM companion_devices WHERE id=?1",
        [PHONE],
        |r| r.get(0),
    )?;
    assert!(persisted && lab.key(PHONE).exists());
    let response = lab.call(id, "run.start", json!({})).await?;
    assert_eq!(response["error"]["data"]["code"], "DEVICE_REVOKED");
    assert!(!lab.key(PHONE).exists() && lab.key(PEER).exists());
    Ok(())
}
