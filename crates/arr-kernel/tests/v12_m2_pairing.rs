#[path = "../src/companion/test_support.rs"]
pub mod support;

use std::fs;

use arr_ccp::{
    kdf::{mailbox_auth_key, role_proof, Role},
    noise::PairingResult,
};
use arr_kernel::companion::{pairing, relay::Relay};
use arr_kernel_api::TestOnly;
use rusqlite::params;
use serde_json::Value;
use support::{bytes, ik, Lab, Result, PEER};

fn vector() -> Result<Value> {
    Ok(serde_json::from_str(include_str!(
        "../../arr-ccp/vectors/noise-xxpsk3.json"
    ))?)
}

async fn handshaken(lab: &Lab) -> Result<(String, pairing::Handshaken)> {
    let vector = vector()?;
    let pending = pairing::begin(lab.db.clone(), &lab.paths.data_dir, lab.clock.clone()).await?;
    let id = pending.id().to_string();
    let state = || {
        lab.sql.query_row(
            "SELECT state FROM companion_pairings WHERE id=?1",
            [&id],
            |r| r.get::<_, String>(0),
        )
    };
    assert_eq!(state()?, "pending");
    let messages = &vector["messages"];
    let first = hex::decode(messages[0]["ciphertext"].as_str().ok_or("first")?)?;
    let (_, responded) = pending.respond(&first)?;
    let payload = hex::decode(messages[2]["payload"].as_str().ok_or("payload")?)?;
    let ik = ik()?;
    let result = PairingResult {
        device: serde_json::from_slice(&payload)?,
        device_static: *ik.verified.device_static(),
        handshake_hash: bytes(&vector["handshake_hash"])?,
        transport: ik.transport,
    };
    let paired = responded.finish_for_test(TestOnly::new(), result).await?;
    assert_eq!(state()?, "handshaken");
    assert_eq!(paired.sas(), vector["sas_code"]);
    Ok((id, paired))
}

async fn start(lab: &Lab) -> Result<Relay> {
    lab.sql.execute(
        "UPDATE companion_settings SET relay_enabled=1,relay_kind='self_hosted',
         relay_url='wss://pwa-preview.example.com',relay_consented_at=1",
        [],
    )?;
    Ok(Relay::start(lab.db.clone(), &lab.paths.data_dir, lab.clock.clone()).await?)
}

#[tokio::test]
async fn registration_restart_boundaries_and_corrupt_or_missing_key() -> Result {
    let lab = Lab::new()?;
    let (id, pending) = handshaken(&lab).await?;
    let confirmed = pending.confirm(true).await?;
    let device = confirmed.device_id;
    let vector = vector()?;
    let key = mailbox_auth_key(&bytes(&vector["handshake_hash"])?);
    assert!(key == bytes::<32>(&vector["mailbox_auth_hex"])?);
    assert!(fs::read(lab.key(&device))? == key);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(lab.key(&device))?.permissions().mode() & 0o077,
            0
        );
    }
    assert!(lab.sql.execute(
        "INSERT INTO companion_pairings(id,psk_sha256,state,device_id,confirmed_at,created_at,expires_at)
         VALUES(?1,?2,'confirmed',?3,1,0,2)",
        params!["A".repeat(22),"0".repeat(64),device],
    ).is_err());
    for minute in [1, 1, 2] {
        let relay = start(&lab).await?;
        let boxes = relay.reconnect().await?;
        let mailbox = boxes.get(&device).ok_or("no mailbox")?;
        assert_eq!(mailbox.mailbox_id, id);
        assert!(mailbox.registration == key);
        assert!(mailbox.role_proof == role_proof(&key, Role::Gateway, minute));
        let debug = format!("{mailbox:?}");
        assert!(!debug.contains(&format!("{:?}", mailbox.registration)));
        assert!(!debug.contains(&format!("{:?}", mailbox.role_proof)));
        if (lab.clock)() == 60_000 {
            lab.advance(59_999);
        } else {
            lab.advance(1);
        }
    }
    let relay = start(&lab).await?;
    fs::write(lab.key(&device), [0; 7])?;
    assert!(relay.reconnect().await?.is_empty());
    fs::remove_file(lab.key(&device))?;
    assert!(relay.reconnect().await?.is_empty());
    assert!(!lab.key(&device).exists());
    Ok(())
}

#[test]
fn gateway_minute_vectors_span_the_relay_window() -> Result {
    let v: Value = serde_json::from_str(include_str!("../../arr-ccp/vectors/frame-v1.json"))?;
    let mut minutes = Vec::new();
    for row in v["role_proof"].as_array().ok_or("role proofs")? {
        if row["role"] == "gw" {
            let minute = row["minute"].as_u64().ok_or("minute")?;
            let key = mailbox_auth_key(&bytes(&row["h_pair_hex"])?);
            assert!(
                role_proof(&key, Role::Gateway, minute) == bytes::<32>(&row["role_proof_hex"])?
            );
            minutes.push(minute);
        }
    }
    for minute in [29_499_999, 29_500_000, 29_500_001] {
        assert!(minutes.contains(&minute));
    }
    Ok(())
}

#[tokio::test]
async fn rejected_sas_and_precommit_audit_failure_leave_no_orphan() -> Result {
    let lab = Lab::new()?;
    let (_, rejected) = handshaken(&lab).await?;
    assert!(rejected.confirm(false).await.is_err());
    let (id, pending) = handshaken(&lab).await?;
    lab.sql.execute_batch(
        "CREATE TRIGGER reject_pair BEFORE INSERT ON approval_audit
         WHEN NEW.action='companion.admin.pair' BEGIN SELECT RAISE(ABORT,'test'); END;",
    )?;
    assert!(pending.confirm(true).await.is_err());
    let state: String = lab.sql.query_row(
        "SELECT state FROM companion_pairings WHERE id=?1",
        [id],
        |r| r.get(0),
    )?;
    assert_eq!(state, "handshaken");
    let count: i64 = lab
        .sql
        .query_row("SELECT count(*) FROM companion_devices", [], |r| r.get(0))?;
    assert_eq!(count, 0);
    assert_eq!(
        fs::read_dir(lab.paths.data_dir.join("companion"))?.count(),
        1
    );
    Ok(())
}

#[tokio::test]
async fn restart_excludes_and_purges_revoked_and_orphan_keys_only() -> Result {
    let lab = Lab::new()?;
    let (_, pending) = handshaken(&lab).await?;
    let device = pending.confirm(true).await?.device_id;
    lab.sql.execute(
        "INSERT INTO companion_devices(id,display_name,pubkey,fingerprint,created_at,sign_pub_spki)
         VALUES(?1,?1,?2,'demo',1,?3)",
        params![PEER, "5".repeat(64), "B".repeat(100)],
    )?;
    lab.sql.execute(
        "INSERT INTO companion_pairings(id,psk_sha256,state,device_id,confirmed_at,created_at,expires_at)
         VALUES(?1,?2,'confirmed',?3,1,0,2)", params!["A".repeat(22),"0".repeat(64),PEER],
    )?;
    fs::write(lab.key(PEER), [5; 32])?;
    fs::write(lab.key("demo-phone-3"), [7; 32])?;
    lab.sql.execute(
        "UPDATE companion_devices SET revoked_at=2,revoke_reason='counter_regressed' WHERE id=?1",
        [&device],
    )?;
    let relay = start(&lab).await?;
    let boxes = relay.reconnect().await?;
    assert!(!boxes.contains_key(&device));
    assert!(boxes.contains_key(PEER));
    assert!(!lab.key(&device).exists() && !lab.key("demo-phone-3").exists());
    assert!(lab.key(PEER).exists());
    Ok(())
}
