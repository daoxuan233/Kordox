use super::*;
use crate::kdf::{mailbox_auth_key, sas_code};
use serde_json::{json, Value};
use snow::{
    params::DHChoice,
    resolvers::{CryptoResolver, DefaultResolver},
};

#[path = "../../tests/support/vectors.rs"]
mod vectors;

fn bytes(v: &Value) -> Vec<u8> {
    hex::decode(v.as_str().unwrap()).unwrap()
}
fn array(v: &Value) -> [u8; 32] {
    bytes(v).try_into().unwrap()
}
fn static_private(seed: [u8; 32]) -> StaticPrivate {
    StaticPrivate::new(Zeroizing::new(seed))
}
fn public(seed: &[u8; 32]) -> [u8; 32] {
    let mut dh = DefaultResolver.resolve_dh(&DHChoice::Curve25519).unwrap();
    dh.set(seed);
    dh.pubkey().try_into().unwrap()
}
fn send(state: &mut HandshakeState, payload: &[u8]) -> Vec<u8> {
    let mut out = vec![0; payload.len() + 128];
    let n = state.write_message(payload, &mut out).unwrap();
    out.truncate(n);
    out
}
fn message(payload: &[u8], ciphertext: &[u8]) -> Value {
    json!({"payload":hex::encode(payload), "ciphertext":hex::encode(ciphertext)})
}

#[test]
fn upstream_transcripts() {
    let suite = vectors::read("noise-upstream.json");
    let cases = suite["vectors"].as_array().unwrap();
    assert_eq!(cases.len(), 2);
    for protocol in [PAIRING_SUITE, SESSION_SUITE] {
        let c = cases
            .iter()
            .find(|c| c["protocol_name"] == protocol)
            .unwrap();
        let party = |side, initiator| {
            let get = |field| &c[format!("{side}_{field}")];
            let sk = static_private(array(get("static")));
            let e = EphemeralSource::Fixed(array(get("ephemeral")));
            let p = bytes(get("prologue"));
            let mut b = builder(protocol, &sk, &p, &e).unwrap();
            let (psk, remote);
            if protocol == PAIRING_SUITE {
                psk = array(&get("psks")[0]);
                b = b.psk(3, &psk).unwrap();
            } else if initiator {
                remote = array(get("remote_static"));
                b = b.remote_public_key(&remote).unwrap();
            }
            if initiator {
                b.build_initiator()
            } else {
                b.build_responder()
            }
            .unwrap()
        };
        let (mut i, mut r) = (party("init", true), party("resp", false));
        let messages = c["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 6);
        let mut iter = messages.iter().enumerate();
        while !i.is_handshake_finished() {
            let (n, m) = iter.next().unwrap();
            let (tx, rx) = if n % 2 == 0 {
                (&mut i, &mut r)
            } else {
                (&mut r, &mut i)
            };
            let payload = bytes(&m["payload"]);
            let ct = send(tx, &payload);
            assert_eq!(ct, bytes(&m["ciphertext"]));
            assert_eq!(read_handshake(rx, &ct).unwrap(), payload);
        }
        for s in [&i, &r] {
            assert_eq!(s.get_handshake_hash(), bytes(&c["handshake_hash"]));
        }
        let (mut i, mut r) = (
            CcpTransport::from_handshake(i).unwrap(),
            CcpTransport::from_handshake(r).unwrap(),
        );
        for (n, m) in iter {
            let (tx, rx) = if n % 2 == 0 {
                (&mut i, &mut r)
            } else {
                (&mut r, &mut i)
            };
            let payload = bytes(&m["payload"]);
            let ct = tx.encrypt(&payload).unwrap();
            assert_eq!(ct, bytes(&m["ciphertext"]));
            assert_eq!(rx.decrypt(&ct).unwrap(), payload);
        }
    }
}

fn seed(n: u8) -> [u8; 32] {
    std::array::from_fn(|i| n + i as u8)
}
fn fixture(suite: &str, prologue: &[u8]) -> Value {
    json!({"protocol_name":suite, "init_prologue":hex::encode(prologue), "init_static":hex::encode(seed(0)),
        "init_ephemeral":hex::encode(seed(32)), "resp_static":hex::encode(seed(64)), "resp_ephemeral":hex::encode(seed(96))})
}
fn client(suite: &str, prologue: &[u8]) -> HandshakeState {
    let private = static_private(seed(0));
    let e = EphemeralSource::Fixed(seed(32));
    let b = builder(suite, &private, prologue, &e).unwrap();
    let remote = public(&seed(64));
    let psk = seed(128);
    if suite == SESSION_SUITE {
        b.remote_public_key(&remote)
    } else {
        b.psk(3, &psk)
    }
    .unwrap()
    .build_initiator()
    .unwrap()
}
fn pairing(device_name: &str, responder_psk: &[u8; 32]) -> Result<Value, NoiseError> {
    let mut i = client(PAIRING_SUITE, &[]);
    let r = PairingResponder::start(
        &static_private(seed(64)),
        responder_psk,
        &EphemeralSource::Fixed(seed(96)),
    )?;
    let m1 = send(&mut i, &[]);
    let (m2, r) = r.respond(&m1)?;
    assert!(read_handshake(&mut i, &m2)?.is_empty());
    // The P-256 base point is a public encoding fixture, not a signing credential.
    let spki = hex::decode(concat!(
        "3059301306072a8648ce3d020106082a8648ce3d03010703420004",
        "6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296",
        "4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5"
    ))
    .unwrap();
    let payload = serde_json::to_vec(&PairingDevicePayload {
        device_name: device_name.into(),
        sign_pub_spki: B64.encode(spki),
    })
    .unwrap();
    let m3 = send(&mut i, &payload);
    let result = r.finish(&m3)?;
    let h = result.handshake_hash;
    assert_eq!(result.device.device_name, device_name);
    assert_eq!(result.device_static, public(&seed(0)));
    assert_eq!(i.get_handshake_hash(), h);
    let mut v = fixture(PAIRING_SUITE, &[]);
    v["init_psks"] = json!([hex::encode(seed(128))]);
    v["messages"] = json!([message(&[], &m1), message(&[], &m2), message(&payload, &m3)]);
    v["handshake_hash"] = hex::encode(h).into();
    v["sas_code"] = sas_code(&h).into();
    v["mailbox_auth_hex"] = hex::encode(mailbox_auth_key(&h)).into();
    Ok(v)
}

// Independent phone-side encoder. The gateway sees the same fingerprints
// with opposite local/remote meanings, but must produce identical bytes.
fn phone_prologue(id: &str, path: PathTag, local: &[u8; 32], peer: &[u8; 32]) -> Vec<u8> {
    let mut out = b"kordox-ccp/1\x1f".to_vec();
    out.extend(u16::try_from(id.len()).unwrap().to_be_bytes());
    out.extend(id.as_bytes());
    out.push(match path {
        PathTag::Lan => 1,
        PathTag::Tailnet => 2,
        PathTag::Relay => 3,
    });
    out.extend(local);
    out.extend(peer);
    out
}
fn prologue_case(id: &str, path: PathTag, phone: [u8; 32], gateway: [u8; 32]) -> Value {
    let from_phone = phone_prologue(id, path, &phone, &gateway);
    let (local, peer) = (gateway, phone);
    assert_eq!(ik_prologue(id, path, &peer, &local).unwrap(), from_phone);
    json!({"device_id":id,"path_tag":path as u8,"dtls_fp_initiator_hex":hex::encode(phone),
        "dtls_fp_responder_hex":hex::encode(gateway),"prologue_hex":hex::encode(from_phone)})
}

const ID: &str = "demo-phone-1";
fn session(
    payload: &[u8],
    swapped: bool,
) -> Result<(Value, CcpTransport, CcpTransport), NoiseError> {
    let (phone, gateway) = (seed(1), seed(33));
    let p = phone_prologue(ID, PathTag::Lan, &phone, &gateway);
    let mut i = client(SESSION_SUITE, &p);
    let (peer, local) = if swapped {
        (&gateway, &phone)
    } else {
        (&phone, &gateway)
    };
    let r = SessionResponder::start(
        &static_private(seed(64)),
        ID,
        PathTag::Lan,
        peer,
        local,
        &EphemeralSource::Fixed(seed(96)),
    )?;
    let m1 = send(&mut i, payload);
    let result = r.respond(&m1)?;
    assert!(read_handshake(&mut i, &result.reply)?.is_empty());
    let proof = result.verified;
    assert_eq!(i.get_handshake_hash(), proof.handshake_hash());
    assert_eq!(proof.device_static(), &public(&seed(0)));
    assert_eq!(proof.path(), PathTag::Lan);
    let mut v = fixture(SESSION_SUITE, &p);
    let first = prologue_case(ID, PathTag::Lan, phone, gateway);
    v["prologue_hex"] = first["prologue_hex"].clone();
    v["prologue"] = first.clone();
    v["prologue"]
        .as_object_mut()
        .unwrap()
        .remove("prologue_hex");
    v["prologue_cases"] = json!([
        first,
        prologue_case(ID, PathTag::Tailnet, [0; 32], [0; 32]),
        prologue_case("demo-phone-\u{4e09}", PathTag::Relay, [0; 32], [0; 32])
    ]);
    v["init_remote_static"] = hex::encode(public(&seed(64))).into();
    v["messages"] = json!([message(payload, &m1), message(&[], &result.reply)]);
    v["handshake_hash"] = hex::encode(proof.handshake_hash()).into();
    v["session_id_hex"] = hex::encode(proof.session_id()).into();
    Ok((v, CcpTransport::from_handshake(i)?, result.transport))
}

fn hello() -> Value {
    json!({"deviceId":ID, "afterSeq":42, "clientNonce":B64.encode(seed(160))})
}
fn ik_fixture() -> Value {
    let (mut v, mut i, mut r) = session(&serde_json::to_vec(&hello()).unwrap(), false).unwrap();
    let mut messages = Vec::new();
    for (n, data) in [b"one".as_slice(), b"two", b"three"]
        .into_iter()
        .enumerate()
    {
        if n == 2 {
            i.rekey();
            r.rekey();
        }
        let (tx, rx) = if n % 2 == 0 {
            (&mut i, &mut r)
        } else {
            (&mut r, &mut i)
        };
        let ct = tx.encrypt(data).unwrap();
        assert_eq!(rx.decrypt(&ct).unwrap(), data);
        messages.push(message(data, &ct));
    }
    v["rekey_before_transport_index"] = 2.into();
    v["transport_messages"] = messages.into();
    v
}

fn golden() -> [(&'static str, Value); 2] {
    [
        ("noise-xxpsk3.json", pairing(ID, &seed(128)).unwrap()),
        ("noise-ik.json", ik_fixture()),
    ]
}
#[test]
fn ccp_transcripts() {
    for (file, v) in golden() {
        assert_eq!(v, vectors::read(file), "{file}");
    }
}
#[test]
#[ignore = "explicit maintenance of deterministic Noise transcripts"]
fn regenerate_vectors() {
    for (file, v) in golden() {
        vectors::write(file, &v);
    }
}

#[test]
fn rejects_wrong_psk_swapped_fingerprints_and_invalid_payloads() {
    assert!(matches!(
        session(br#"["demo-phone-1",42,"nonce"]"#, false),
        Err(NoiseError::Payload)
    ));
    assert!(matches!(pairing(ID, &seed(129)), Err(NoiseError::Noise(_))));
    assert!(pairing(&"\u{e9}".repeat(32), &seed(128)).is_ok());
    assert_eq!(
        pairing(&"\u{e9}".repeat(33), &seed(128)),
        Err(NoiseError::Payload)
    );
    assert!(matches!(
        session(&serde_json::to_vec(&hello()).unwrap(), true),
        Err(NoiseError::Noise(_))
    ));
    let mut extra = hello();
    extra["unexpected"] = true.into();
    assert!(matches!(
        session(&serde_json::to_vec(&extra).unwrap(), false),
        Err(NoiseError::Payload)
    ));
    let mut other = hello();
    other["deviceId"] = "demo-phone-2".into();
    assert!(matches!(
        session(&serde_json::to_vec(&other).unwrap(), false),
        Err(NoiseError::DeviceId)
    ));
    for id in ["".into(), "a".repeat(65536)] {
        assert_eq!(
            ik_prologue(&id, PathTag::Lan, &[0; 32], &[0; 32]),
            Err(NoiseError::DeviceId)
        );
    }
    assert!(ik_prologue(&"a".repeat(65535), PathTag::Relay, &[0; 32], &[0; 32]).is_ok());
    assert_eq!(
        ik_prologue(ID, PathTag::Relay, &seed(1), &[0; 32]),
        Err(NoiseError::Fingerprints)
    );
    assert_eq!(
        format!("{:?}", static_private(seed(0))),
        "StaticPrivate([REDACTED])"
    );
}

#[test]
fn transport_size_and_successful_message_count() {
    let (_, mut i, mut r) = session(&serde_json::to_vec(&hello()).unwrap(), false).unwrap();
    r.messages = REKEY_INTERVAL - 2;
    assert_eq!(r.encrypt(&vec![0; 65_518]), Err(NoiseError::TooLarge));
    assert_eq!(r.decrypt(&vec![0; 65_534]), Err(NoiseError::TooLarge));
    assert!(r.decrypt(&[0; 15]).is_err());
    let data = vec![0; 65_517];
    assert_eq!(r.decrypt(&i.encrypt(&data).unwrap()).unwrap(), data);
    assert!(!r.needs_rekey());
    assert!(i.decrypt(&r.encrypt(&[]).unwrap()).unwrap().is_empty());
    assert!(r.needs_rekey());
    i.rekey();
    r.rekey();
    assert!(!r.needs_rekey());
    assert_eq!(i.decrypt(&r.encrypt(b"new").unwrap()).unwrap(), b"new");
}
