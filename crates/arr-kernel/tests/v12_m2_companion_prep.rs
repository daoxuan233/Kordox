#[path = "../src/companion/test_support.rs"]
pub mod support;

use std::{sync::Arc, time::Duration};

use arr_ccp::{
    frame::{self, FrameKind},
    kdf, noise,
    wire::DeviceTier,
};
use arr_kernel::companion::{admin, devices, pairing, CompanionSink};
use arr_kernel_api::companion::{
    CompanionTransport, FrameSink, PathTag, PipeId, TransportConfig, TransportError,
    TransportStatus,
};
use ring::{aead, agreement, hkdf};
use serde_json::Value;
use sha2::{Digest, Sha256};
use support::{bytes, Lab, Result, PHONE};
use tokio::{
    sync::{Mutex, Notify},
    time::timeout,
};

fn relay(kind: &str, consent: bool) -> admin::Settings {
    admin::Settings {
        tailnet_wss_enabled: false,
        keep_awake_pinned: true,
        listen_port: None,
        relay_enabled: true,
        relay_kind: Some(kind.into()),
        relay_url: Some("wss://relay.example.com".into()),
        relay_consent: consent,
    }
}

#[tokio::test]
async fn gateway_is_idempotent_and_status_is_read_only() -> Result {
    let lab = Lab::new()?;
    let db = &lab.db;
    let status = admin::status_snapshot(db).await?;
    assert!(!status.gateway_enabled && !status.relay_enabled);
    assert_eq!(status.paired_device_count, 0);
    assert_eq!(status.session_count, 0);
    assert_eq!(status.pending_count, 0);
    assert!(admin::sessions_list(db).await?.is_empty());
    for now in [1, 2] {
        admin::gateway_set(db, true, true, false, Some(9060), now).await?;
    }
    let status = admin::status_snapshot(db).await?;
    assert!(status.gateway_enabled && status.tailnet_wss_enabled);
    assert_eq!(status.listen_port, Some(9060));
    assert_eq!(status.updated_at, Some(1));
    admin::gateway_set(db, false, true, false, Some(9060), 3).await?;
    assert!(!admin::status_snapshot(db).await?.gateway_enabled);
    let audits: i64 = lab.sql.query_row(
        "SELECT count(*) FROM approval_audit WHERE channel='desktop' AND tier='t3'
         AND action='companion.admin.gateway' AND outcome='succeeded'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(audits, 3);
    Ok(())
}

#[tokio::test]
async fn stopped_gateway_counts_only_unrevoked_devices_without_sessions() -> Result {
    let lab = Lab::new()?;
    lab.seed()?;
    assert_eq!(
        lab.sql.execute(
            "UPDATE companion_devices SET revoked_at=2 WHERE id=?1",
            [support::PEER],
        )?,
        1
    );
    let status = admin::status_snapshot(&lab.db).await?;
    assert!(!status.gateway_enabled);
    assert_eq!(status.paired_device_count, 1);
    assert_eq!(status.session_count, 0);
    assert_eq!(status.pending_count, 0);
    Ok(())
}

#[tokio::test]
async fn relay_requires_explicit_endpoint_bound_consent_and_atomic_settings() -> Result {
    let lab = Lab::new()?;
    let db = &lab.db;
    for input in [
        relay("official", false),
        relay("self_hosted", false),
        relay("other", true),
        admin::Settings {
            relay_url: None,
            ..relay("official", true)
        },
        admin::Settings {
            relay_kind: None,
            ..relay("official", true)
        },
        admin::Settings {
            relay_url: Some("ws://test.example.com".into()),
            ..relay("self_hosted", true)
        },
        admin::Settings {
            listen_port: Some(1),
            ..relay("official", true)
        },
    ] {
        assert!(admin::settings_set(db, input, 1).await.is_err());
        let status = admin::status_snapshot(db).await?;
        assert!(!status.relay_enabled && status.relay_consented_at.is_none());
    }
    admin::settings_set(db, relay("official", true), 2).await?;
    admin::settings_set(
        db,
        admin::Settings {
            relay_enabled: false,
            ..relay("official", false)
        },
        3,
    )
    .await?;
    admin::settings_set(db, relay("official", false), 4).await?;
    assert_eq!(
        admin::status_snapshot(db).await?.relay_consented_at,
        Some(2)
    );
    assert!(admin::settings_set(db, relay("self_hosted", false), 5)
        .await
        .is_err());
    admin::settings_set(db, relay("self_hosted", true), 6).await?;
    let mut input = relay("self_hosted", false);
    input.relay_url = Some("wss://new.example.com".into());
    assert!(admin::settings_set(db, input, 7).await.is_err());
    let status = admin::status_snapshot(db).await?;
    assert!(status.relay_enabled && status.keep_awake_pinned && !status.gateway_enabled);
    assert_eq!(status.relay_consented_at, Some(6));
    assert_eq!(status.relay_kind.as_deref(), Some("self_hosted"));
    let counts: (i64, i64, i64) = lab.sql.query_row(
        "SELECT sum(outcome='rejected'),sum(outcome='succeeded'),sum(detail_json LIKE '%relay.example.com%')
         FROM approval_audit WHERE action='companion.admin.gateway'",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    assert_eq!(counts, (9, 4, 0));
    Ok(())
}

#[tokio::test]
async fn rejected_webauthn_downgrade_is_committed_once_and_revocation_evicts() -> Result {
    let mut lab = Lab::new()?;
    lab.seed()?;
    let id = lab.open().await?;
    let policy = |required| devices::Policy {
        scopes: vec!["p1".into()],
        tier_max: DeviceTier::T1,
        grants: vec![],
        allow_task_dispatch: false,
        max_task_budget_tokens: 200_000,
        require_webauthn_t2: required,
    };
    assert!(devices::update(&lab.db, PHONE, policy(false))
        .await
        .is_err());
    // Lab.sql is a separate connection, outside both Guard transactions.
    assert!(lab.sql.query_row(
        "SELECT count(*)=1 AND min(outcome)='rejected' FROM approval_audit
         WHERE channel='desktop' AND action='companion.admin.update_grants' AND target_id=?1",
        [PHONE],
        |r| r.get::<_, bool>(0)
    )?);
    assert!(lab.sql.query_row(
        "SELECT require_webauthn_t2=1 AND tier_max='t3_guarded' FROM companion_devices WHERE id=?1",
        [PHONE],
        |r| r.get::<_, bool>(0)
    )?);
    devices::update(&lab.db, PHONE, policy(true)).await?;
    let sessions = admin::sessions_list(&lab.db).await?;
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].id, id.hex());
    assert_eq!(sessions[0].device_id, PHONE);
    assert_eq!(sessions[0].path, "lan");
    devices::revoke(lab.router.sessions(), PHONE).await?;
    assert!(!lab.router.sessions().contains(id));
    assert_eq!(devices::evict(lab.router.sessions(), PHONE), 0);
    assert!(admin::sessions_list(&lab.db).await?.is_empty());
    Ok(())
}

#[derive(Default)]
struct Wire {
    sending: Notify,
    sent: Mutex<Vec<Vec<u8>>>,
    closed: Mutex<Vec<PipeId>>,
}

#[async_trait::async_trait]
impl CompanionTransport for Wire {
    async fn send(&self, _: PipeId, frame: Vec<u8>) -> std::result::Result<(), TransportError> {
        self.sending.notify_one();
        self.sent.lock().await.push(frame);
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

fn vectors(lab: &Lab) -> Result<(Value, Value)> {
    let ik: Value = serde_json::from_str(include_str!("../../arr-ccp/vectors/noise-ik.json"))?;
    let xx: Value = serde_json::from_str(include_str!("../../arr-ccp/vectors/noise-xxpsk3.json"))?;
    let dir = lab.paths.data_dir.join("companion");
    std::fs::create_dir_all(&dir)?;
    std::fs::write(dir.join("gateway.noise"), bytes::<32>(&ik["resp_static"])?)?;
    Ok((ik, xx))
}

fn first(v: &Value) -> Result<Vec<u8>> {
    let body = hex::decode(v["messages"][0]["ciphertext"].as_str().ok_or("first")?)?;
    Ok(frame::encode(FrameKind::NoiseHandshake, &body).unwrap())
}

// Only the responder is exported by arr-ccp. Continue the published initiator
// vectors against a fresh second flight; no test hook into the sink or its keys.
#[allow(
    deprecated,
    reason = "ring's test RNG replays only the public vector seeds"
)]
fn key(seed: &[u8]) -> agreement::EphemeralPrivateKey {
    agreement::EphemeralPrivateKey::generate(
        &agreement::X25519,
        &ring::test::rand::FixedSliceRandom { bytes: seed },
    )
    .unwrap()
}

fn dh(seed: &[u8], peer: &[u8]) -> Vec<u8> {
    let peer = agreement::UnparsedPublicKey::new(&agreement::X25519, peer);
    agreement::agree_ephemeral(key(seed), &peer, |k| k.to_vec()).unwrap()
}

fn mix(ck: &mut [u8; 32], input: &[u8]) -> ([u8; 32], [u8; 32]) {
    struct Three;
    impl hkdf::KeyType for Three {
        fn len(&self) -> usize {
            96
        }
    }
    let mut parts = [0; 96];
    hkdf::Salt::new(hkdf::HKDF_SHA256, ck)
        .extract(input)
        .expand(&[], Three)
        .unwrap()
        .fill(&mut parts)
        .unwrap();
    ck.copy_from_slice(&parts[..32]);
    (
        parts[32..64].try_into().unwrap(),
        parts[64..].try_into().unwrap(),
    )
}

fn seal(key: &[u8], nonce: u8, hash: &[u8], payload: &[u8]) -> Vec<u8> {
    let cipher =
        aead::LessSafeKey::new(aead::UnboundKey::new(&aead::CHACHA20_POLY1305, key).unwrap());
    let mut n = [0; 12];
    n[4] = nonce;
    let mut body = payload.to_vec();
    cipher
        .seal_in_place_append_tag(
            aead::Nonce::assume_unique_for_key(n),
            aead::Aad::from(hash),
            &mut body,
        )
        .unwrap();
    body
}

fn third(ik: &Value, xx: &Value, reply: &[u8], psk: &[u8]) -> Result<(Vec<u8>, String)> {
    let (kind, second) = frame::decode(reply).unwrap();
    assert_eq!(kind, FrameKind::NoiseHandshake);
    assert_eq!(second.len(), 96);
    let first = first(xx)?;
    let e = bytes::<32>(&xx["init_ephemeral"])?;
    let s = bytes::<32>(&xx["init_static"])?;
    let gateway = bytes::<32>(&ik["init_remote_static"])?;
    let mut ck: [u8; 32] = Sha256::digest(noise::PAIRING_SUITE).into();
    let mut h = ck;
    let hash = |h: &mut [u8; 32], data: &[u8]| {
        *h = Sha256::new()
            .chain_update(*h)
            .chain_update(data)
            .finalize()
            .into();
    };
    for data in [
        &[][..],
        &first[2..34],
        &first[34..],
        &second[..32],
        &second[32..80],
        &second[80..],
    ] {
        hash(&mut h, data);
    }
    for secret in [&first[2..34], &second[..32], &dh(&e, &second[..32])] {
        mix(&mut ck, secret);
    }
    let (es, _) = mix(&mut ck, &dh(&e, &gateway));
    let mut body = seal(&es, 1, &h, key(&s).compute_public_key().unwrap().as_ref());
    hash(&mut h, &body);
    mix(&mut ck, &dh(&s, &second[..32]));
    let (temp, cipher) = mix(&mut ck, psk);
    hash(&mut h, &temp);
    let payload = hex::decode(xx["messages"][2]["payload"].as_str().ok_or("payload")?)?;
    let encrypted = seal(&cipher, 0, &h, &payload);
    hash(&mut h, &encrypted);
    body.extend(encrypted);
    Ok((
        frame::encode(FrameKind::NoiseHandshake, &body).unwrap(),
        kdf::sas_code(&h),
    ))
}

fn ping(ik: &Value, reply: &[u8], nonce: u8) -> Result<Vec<u8>> {
    let mut ck = [0; 32];
    ck.copy_from_slice(noise::SESSION_SUITE.as_bytes());
    let gateway = bytes::<32>(&ik["init_remote_static"])?;
    for peer in [&gateway[..], &reply[2..34]] {
        for field in ["init_ephemeral", "init_static"] {
            mix(&mut ck, &dh(&bytes::<32>(&ik[field])?, peer));
        }
    }
    mix(&mut ck, &[]);
    let plain = br#"{"jsonrpc":"2.0","method":"companion.ping","id":"1","params":{}}"#;
    Ok(frame::encode(FrameKind::NoiseTransport, &seal(&ck, nonce, &[], plain)).unwrap())
}

#[tokio::test]
async fn real_xx_requires_matching_lane_id_sas_and_live_deadline() -> Result {
    for outcome in ["confirm", "reject", "expired", "bad_mac"] {
        let lab = Lab::new()?;
        let (ik, xx) = vectors(&lab)?;
        let wire = Arc::new(Wire::default());
        let pending =
            pairing::begin(lab.db.clone(), &lab.paths.data_dir, lab.clock.clone()).await?;
        let id = pending.id().to_owned();
        let psk = *pending.qr_psk();
        let sink = CompanionSink::new(Arc::new(Mutex::new(lab.router)), wire.clone());
        sink.register_pairing(pending).await?;
        let pipe = PipeId(1);
        sink.on_open(pipe, PathTag::Tailnet, None, None).await;
        sink.on_frame(pipe, first(&xx)?).await;
        assert!(sink.confirm_pairing(&id, true).await.is_err());
        let (mut last, sas) = third(&ik, &xx, &wire.sent.lock().await[0], &psk)?;
        sink.on_open(PipeId(2), PathTag::Relay, None, None).await;
        sink.on_frame(PipeId(2), last.clone()).await;
        assert_eq!(*wire.closed.lock().await, [PipeId(2)]);
        assert!(sink.pairing_sas(&id).await.is_none());
        if outcome == "bad_mac" {
            *last.last_mut().ok_or("empty")? ^= 1;
        }
        sink.on_frame(pipe, last).await;
        assert_eq!(sink.active_count().await, 0);
        assert_eq!(sink.route_calls(), 0);
        let state = || {
            lab.sql.query_row(
                "SELECT state FROM companion_pairings WHERE id=?1",
                [&id],
                |r| r.get::<_, String>(0),
            )
        };
        if outcome == "bad_mac" {
            assert_eq!(state()?, "rejected");
            assert!(wire.closed.lock().await.contains(&pipe));
        } else {
            assert_eq!(state()?, "handshaken");
            assert_eq!(sink.pairing_sas(&id).await, Some(sas));
            assert!(sink.confirm_pairing("wrong-id", true).await.is_err());
        }
        if outcome == "expired" {
            lab.time
                .fetch_add(120_000, std::sync::atomic::Ordering::SeqCst);
            assert!(sink.pairing_sas(&id).await.is_none());
        }
        let confirmed = sink.confirm_pairing(&id, outcome != "reject").await;
        assert!(sink.confirm_pairing(&id, true).await.is_err());
        if outcome == "confirm" {
            let device = confirmed?.device_id;
            assert_eq!(state()?, "confirmed");
            assert!(lab
                .paths
                .data_dir
                .join("companion")
                .join(format!("{device}.mailbox"))
                .is_file());
        } else {
            assert!(confirmed.is_err());
            assert!(wire.closed.lock().await.contains(&pipe));
            assert_eq!(
                state()?,
                if outcome == "expired" {
                    "expired"
                } else {
                    "rejected"
                }
            );
            assert!(lab
                .sql
                .query_row("SELECT count(*)=0 FROM companion_devices", [], |r| r
                    .get::<_, bool>(0))?);
        }
    }
    Ok(())
}

#[tokio::test]
async fn no_pending_or_expired_qr_rejects_first_flight_without_reply() -> Result {
    let lab = Lab::new()?;
    let (_, xx) = vectors(&lab)?;
    let wire = Arc::new(Wire::default());
    let sink = CompanionSink::new(Arc::new(Mutex::new(lab.router)), wire.clone());
    for pipe in [PipeId(1), PipeId(2)] {
        sink.on_open(pipe, PathTag::Tailnet, None, None).await;
        sink.on_frame(pipe, first(&xx)?).await;
        assert!(wire.closed.lock().await.contains(&pipe));
        assert!(wire.sent.lock().await.is_empty());
        if pipe == PipeId(1) {
            let pending =
                pairing::begin(lab.db.clone(), &lab.paths.data_dir, lab.clock.clone()).await?;
            assert_eq!(pending.expires_at, (lab.clock)() + 120_000);
            sink.register_pairing(pending).await?;
            lab.time
                .fetch_add(120_000, std::sync::atomic::Ordering::SeqCst);
        }
    }
    Ok(())
}

#[tokio::test]
async fn shutdown_waits_for_reply_and_seals_both_routes_before_any_lock() -> Result {
    let mut lab = Lab::new()?;
    lab.seed()?;
    let other = lab.open().await?;
    let (ik, xx) = vectors(&lab)?;
    let pending = pairing::begin(lab.db.clone(), &lab.paths.data_dir, lab.clock.clone()).await?;
    let router = Arc::new(Mutex::new(lab.router));
    let wire = Arc::new(Wire::default());
    let sink = Arc::new(CompanionSink::new(router.clone(), wire.clone()));
    sink.register_pairing(pending).await?;
    let pipe = PipeId(7);
    let p = &ik["prologue"];
    sink.on_open(
        pipe,
        PathTag::Lan,
        Some(bytes(&p["dtls_fp_responder_hex"])?),
        Some(bytes(&p["dtls_fp_initiator_hex"])?),
    )
    .await;
    sink.on_frame(pipe, first(&ik)?).await;
    assert_eq!(sink.active_count().await, 2);
    assert_eq!(admin::status_snapshot(&lab.db).await?.session_count, 2);
    wire.sending.notified().await;
    let sent = wire.sent.lock().await;
    let request = ping(&ik, &sent[0], 0)?;
    let next = ping(&ik, &sent[0], 1)?;
    let in_flight = tokio::spawn({
        let sink = sink.clone();
        async move { sink.on_frame(pipe, request).await }
    });
    timeout(Duration::from_secs(3), wire.sending.notified()).await?;
    assert_eq!(sink.route_calls(), 1);
    let mut queued = std::pin::pin!(sink.on_frame(pipe, next.clone()));
    assert!(timeout(Duration::from_millis(20), &mut queued)
        .await
        .is_err());
    let mut locked = router.lock().await;
    sink.close_gate();
    assert!(sink.gate_closed());
    timeout(Duration::from_secs(1), async {
        sink.on_frame(pipe, next).await;
        sink.on_frame(pipe, frame::encode(FrameKind::Close, &[]).unwrap())
            .await;
        sink.on_close(pipe).await;
        sink.on_open(PipeId(8), PathTag::Relay, None, None).await;
        sink.on_frame(PipeId(8), first(&xx).unwrap()).await;
    })
    .await?;
    assert_eq!(*wire.closed.lock().await, [PipeId(8)]);
    let rejected: Value = serde_json::from_slice(&locked.handle(other, b"{}").await)?;
    assert_eq!(rejected["error"]["message"], "APP_EXIT");
    assert_eq!(locked.route_calls(), 1);
    drop(locked);
    let mut drain = std::pin::pin!(sink.drain_and_close_app_exit());
    assert!(timeout(Duration::from_millis(20), &mut drain)
        .await
        .is_err());
    assert_eq!(admin::sessions_list(&lab.db).await?.len(), 2);
    drop(sent);
    in_flight.await?;
    queued.await;
    timeout(Duration::from_secs(3), drain).await??;
    sink.on_close(pipe).await;
    sink.drain_and_close_app_exit().await?;
    assert_eq!(sink.active_count().await, 0);
    assert_eq!(sink.route_calls(), 1);
    assert_eq!(wire.sent.lock().await.len(), 4);
    assert!(admin::sessions_list(&lab.db).await?.is_empty());
    assert!(lab.sql.query_row(
        "SELECT count(*)=2 AND sum(close_reason='app_exit')=2 FROM companion_sessions",
        [],
        |r| r.get::<_, bool>(0)
    )?);
    Ok(())
}
