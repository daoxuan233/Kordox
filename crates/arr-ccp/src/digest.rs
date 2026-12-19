use crate::jcs::{canonical_json, JcsError};
use ring::digest::{digest, SHA256};
use serde::Serialize;
use serde_json::{json, Value};

pub(crate) fn sha256(bytes: &[u8]) -> [u8; 32] {
    digest(&SHA256, bytes).as_ref().try_into().expect("SHA-256")
}

fn message(domain: &[u8], body: &Value) -> Result<Vec<u8>, JcsError> {
    Ok([domain, canonical_json(body)?.as_bytes()].concat())
}

/// Preimage, not a prehash: the ECDSA signing/verification algorithm hashes it once.
pub fn request_message(
    method: &str,
    params_without_auth: &Value,
    request_id: &str,
    session_id: &[u8; 16],
    device_id: &str,
    ts: i64,
) -> Result<Vec<u8>, JcsError> {
    message(
        b"kordox.ccp.req.v1\x1f",
        &json!({
            "m":method, "p":params_without_auth, "rid":request_id, "sid":hex::encode(session_id),
            "did":device_id, "ts":ts
        }),
    )
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChallengeInput<'a> {
    pub method: &'a str,
    pub action: &'a str,
    pub tier: &'a str,
    pub confirm_digest: &'a str,
    pub params_digest: &'a str,
    pub nonce: &'a str,
    pub device_id: &'a str,
    pub session_id: &'a str,
    pub request_id: &'a str,
}

pub fn webauthn_challenge(input: &ChallengeInput<'_>) -> Result<[u8; 32], JcsError> {
    Ok(sha256(&message(
        b"kordox.ccp.webauthn.v1\x1f",
        &json!(input),
    )?))
}

pub fn confirm_gate_digest(
    reason: &str,
    tier: &str,
    payload: &Value,
) -> Result<[u8; 32], JcsError> {
    Ok(sha256(&message(
        b"kordox.confirm_gate.v1\x1f",
        &json!({"reason":reason,"tier":tier,"payload":payload}),
    )?))
}
