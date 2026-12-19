use arr_ccp::{
    digest::{request_message, webauthn_challenge, ChallengeInput},
    kdf::sas_code,
    p256::{parse_spki, validate_webauthn_registration, verify_request_sig, P256Error},
    webauthn::{verify_assertion, RelyingParty, StoredCredential, WebAuthnError},
    wire::WebAuthnAssertion,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine as _};
use ring::digest::{digest, SHA256};
use serde_json::{json, Value};

#[path = "support/vectors.rs"]
mod vectors;

fn field<'a>(case: &'a Value, k: &str) -> &'a str {
    case[k].as_str().unwrap()
}
fn bytes<const N: usize>(s: &str) -> [u8; N] {
    hex::decode(s).unwrap().try_into().unwrap()
}

fn deterministic() -> [(&'static str, Value); 2] {
    let mut sas = Vec::new();
    for n in 0..=4 {
        let h = [n; 32];
        let code = sas_code(&h);
        sas.push(json!({"handshake_hash_hex":hex::encode(h),"sas_code":code}));
    }
    assert!(sas.iter().any(|c| field(c, "sas_code").starts_with('0')));
    let nonce = B64.encode([17; 32]);
    let confirm = hex::encode([34; 32]);
    let params = hex::encode([51; 32]);
    let session = hex::encode([68; 16]);
    let input = ChallengeInput {
        method: "merge.apply",
        action: "merge.apply",
        tier: "t2",
        confirm_digest: &confirm,
        params_digest: &params,
        nonce: &nonce,
        device_id: "demo-phone-1",
        session_id: &session,
        request_id: "demo-request-1",
    };
    let challenge = webauthn_challenge(&input).unwrap();
    [
        ("sas.json", sas.into()),
        (
            "challenge.json",
            json!({"input":input,"challenge_hex":hex::encode(challenge)}),
        ),
    ]
}

#[test]
fn assertion_returns_the_first_failure() {
    use WebAuthnError::*;
    let rp = RelyingParty {
        rp_id: "example.com",
        allowed_origins: &["https://example.com".into()],
    };
    let stored = StoredCredential {
        cred_id: b"demo-phone-1",
        spki: &[],
    };
    let expected = [0; 32];
    let mut input = WebAuthnAssertion {
        cred_id: "!".into(),
        nonce: "".into(),
        client_data_json: "!".into(),
        authenticator_data: "!".into(),
        signature: "!".into(),
    };
    let error =
        |input: &WebAuthnAssertion| verify_assertion(input, &rp, &expected, &stored).unwrap_err();
    assert_eq!(error(&input), ClientData);
    input.client_data_json = B64.encode(b"[]");
    assert_eq!(error(&input), ClientData);
    let mut client = json!({"type":null,"origin":false,"crossOrigin":true,"challenge":"!"});
    let encode = |value: &Value| B64.encode(serde_json::to_vec(value).unwrap());
    input.client_data_json = encode(&client);
    assert_eq!(error(&input), Type);
    client["type"] = "webauthn.get".into();
    input.client_data_json = encode(&client);
    assert_eq!(error(&input), Origin);
    client["origin"] = "https://example.com".into();
    input.client_data_json = encode(&client);
    assert_eq!(error(&input), CrossOrigin);
    client.as_object_mut().unwrap().remove("crossOrigin");
    for bad in [
        "!".into(),
        B64.encode([0; 31]),
        format!("{}=", B64.encode(expected)),
    ] {
        client["challenge"] = bad.into();
        input.client_data_json = encode(&client);
        assert_eq!(error(&input), Challenge);
    }
    client["challenge"] = B64.encode(expected).into();
    input.client_data_json = encode(&client);
    assert_eq!(error(&input), AuthenticatorData);
    let mut data = [0; 37];
    input.authenticator_data = B64.encode(data);
    assert_eq!(error(&input), RpIdHash);
    data[..32].copy_from_slice(digest(&SHA256, b"example.com").as_ref());
    for (flags, reason) in [(0, UserPresence), (1, UserVerification), (5, CredentialId)] {
        data[32] = flags;
        input.authenticator_data = B64.encode(data);
        assert_eq!(error(&input), reason);
    }
    input.cred_id = B64.encode(stored.cred_id);
    assert_eq!(error(&input), Signature);
}
#[test]
fn deterministic_digests() {
    for (name, v) in deterministic() {
        assert_eq!(v, vectors::read(name), "{name}");
    }
}
#[test]
#[ignore = "explicit maintenance of SAS and challenge fixtures"]
fn regenerate_vectors() {
    for (name, v) in deterministic() {
        vectors::write(name, &v);
    }
}

#[test]
fn request_signature_vectors() {
    let cases = vectors::read("request-sig.json");
    let cases = cases.as_array().unwrap();
    let names = ["valid", "m", "p", "rid", "sid", "did", "ts", "sig"];
    assert_eq!(cases.len(), names.len());
    let valid = cases.iter().find(|c| c["name"] == "valid").unwrap();
    let signed = hex::decode(field(valid, "message_hex")).unwrap();
    let frozen_sig = B64.decode(field(valid, "sig_b64url")).unwrap();
    for name in names {
        let c = cases.iter().find(|c| c["name"] == name).unwrap();
        let msg = request_message(
            field(c, "method"),
            &c["params"],
            field(c, "request_id"),
            &bytes(field(c, "session_id_hex")),
            field(c, "device_id"),
            c["ts"].as_i64().unwrap(),
        )
        .unwrap();
        assert_eq!(hex::encode(&msg), c["message_hex"]);
        assert_eq!(msg.len(), signed.len());
        assert_eq!(
            msg.iter().zip(&signed).filter(|(a, b)| a != b).count(),
            usize::from(!matches!(name, "valid" | "sig"))
        );
        assert_eq!(c["spki_b64url"], valid["spki_b64url"]);
        let spki = B64.decode(field(c, "spki_b64url")).unwrap();
        let sig = B64.decode(field(c, "sig_b64url")).unwrap();
        assert_eq!(sig.len(), 64);
        assert_eq!(
            sig.iter().zip(&frozen_sig).filter(|(a, b)| a != b).count(),
            usize::from(name == "sig")
        );
        assert_eq!(c["valid"], name == "valid");
        assert_eq!(
            verify_request_sig(&spki, &msg, &sig).is_ok(),
            name == "valid",
            "{name}"
        );
        assert!(verify_request_sig(&spki, digest(&SHA256, &msg).as_ref(), &sig).is_err());
    }
}

#[test]
fn strict_spki_and_registration() {
    let valid = &vectors::read("request-sig.json")[0];
    let spki = B64.decode(field(valid, "spki_b64url")).unwrap();
    assert_eq!(spki.len(), 91);
    assert_eq!(validate_webauthn_registration(&spki, -7), Ok(()));
    assert_eq!(
        validate_webauthn_registration(&[], 0),
        Err(P256Error::WebAuthnAlgUnsupported)
    );
    for i in 0..=26 {
        let mut mutated = spki.clone();
        mutated[i] ^= if i == 26 { 6 } else { 1 };
        assert_eq!(parse_spki(&mutated), Err(P256Error::SpkiUnsupported));
    }
    assert_eq!(parse_spki(&spki[..90]), Err(P256Error::SpkiUnsupported));
    assert_eq!(
        parse_spki(&[spki.as_slice(), &[0]].concat()),
        Err(P256Error::SpkiUnsupported)
    );
    let msg = hex::decode(field(valid, "message_hex")).unwrap();
    let sig = B64.decode(field(valid, "sig_b64url")).unwrap();
    assert!(verify_request_sig(&spki, &msg, &sig[..63]).is_err());
    assert!(verify_request_sig(&spki, &msg, &[sig.as_slice(), &[0]].concat()).is_err());
}

#[test]
fn assertion_vectors() {
    use WebAuthnError::*;
    let cases = vectors::read("webauthn.json");
    let expected_challenge = vectors::read("challenge.json");
    let cases = cases.as_array().unwrap();
    let expected = [
        ("valid", None),
        ("type", Some(Type)),
        ("origin", Some(Origin)),
        ("crossOrigin", Some(CrossOrigin)),
        ("challenge", Some(Challenge)),
        ("rpIdHash", Some(RpIdHash)),
        ("UP", Some(UserPresence)),
        ("UV", Some(UserVerification)),
        ("credId", Some(CredentialId)),
        ("signature", Some(Signature)),
        ("der", Some(Signature)),
        ("short", Some(AuthenticatorData)),
    ];
    assert_eq!(cases.len(), expected.len());
    for (name, error) in expected {
        let c = cases.iter().find(|c| c["name"] == name).unwrap();
        let allow = serde_json::from_value::<Vec<String>>(c["allowed_origins"].clone()).unwrap();
        let rp = RelyingParty {
            rp_id: field(c, "rp_id"),
            allowed_origins: &allow,
        };
        let stored = StoredCredential {
            cred_id: &B64.decode(field(c, "credential_id_b64url")).unwrap(),
            spki: &B64.decode(field(c, "credential_spki")).unwrap(),
        };
        let input = WebAuthnAssertion {
            cred_id: field(c, "presented_id_b64url").into(),
            nonce: B64.encode([17; 32]),
            authenticator_data: field(c, "authenticator_data_b64url").into(),
            client_data_json: field(c, "client_data_json_b64url").into(),
            signature: field(c, "signature_b64url").into(),
        };
        assert_eq!(
            c["expected_challenge_hex"],
            expected_challenge["challenge_hex"]
        );
        let challenge = bytes(field(c, "expected_challenge_hex"));
        let result = verify_assertion(&input, &rp, &challenge, &stored);
        if let Some(err) = error {
            assert_eq!(result.unwrap_err(), err, "{name}");
            assert_eq!(c["expect"], format!("{err:?}"));
        } else {
            let proof = result.unwrap();
            assert_eq!(c["expect"], "ok");
            assert_eq!(
                proof.cred_id_sha256(),
                digest(&SHA256, stored.cred_id).as_ref()
            );
            assert_eq!(proof.challenge(), &challenge);
            assert_eq!(proof.sign_count(), 0x01020304);
            assert_eq!(proof.flags(), 0x85);
        }
    }
}
