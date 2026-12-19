use crate::{digest::sha256, p256::parse_spki, proof::WebAuthnProof, wire::WebAuthnAssertion};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine as _};
use ring::signature::{UnparsedPublicKey, ECDSA_P256_SHA256_ASN1};
use serde::Deserialize;
use serde_json::Value;

pub struct RelyingParty<'a> {
    pub rp_id: &'a str,
    pub allowed_origins: &'a [String],
}

pub struct StoredCredential<'a> {
    pub cred_id: &'a [u8],
    pub spki: &'a [u8],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WebAuthnError {
    ClientData,
    Type,
    Origin,
    CrossOrigin,
    Challenge,
    AuthenticatorData,
    RpIdHash,
    UserPresence,
    UserVerification,
    CredentialId,
    Signature,
}

// Parse the signed fields only once, rejecting duplicates. Check their values in
// protocol order rather than letting JSON member order select the audit reason.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CollectedClientData {
    #[serde(default, rename = "type")]
    kind: Value,
    #[serde(default)]
    origin: Value,
    #[serde(default = "same_origin")]
    cross_origin: Value,
    #[serde(default)]
    challenge: Value,
}
fn same_origin() -> Value {
    Value::Bool(false)
}

#[allow(deprecated)] // The pinned ring has no newer public constant-time slice comparison.
fn challenge_matches(actual: &[u8], expected: &[u8; 32]) -> bool {
    actual.len() == 32 && ring::constant_time::verify_slices_are_equal(actual, expected).is_ok()
}

/// Verify the assertion against the caller's transaction-bound challenge. Nonce
/// consumption and the stored counter's compare-and-swap belong to the caller.
pub fn verify_assertion(
    input: &WebAuthnAssertion,
    rp: &RelyingParty<'_>,
    expected_challenge: &[u8; 32],
    stored: &StoredCredential<'_>,
) -> Result<WebAuthnProof, WebAuthnError> {
    use WebAuthnError::*;
    let client_bytes = B64
        .decode(&input.client_data_json)
        .map_err(|_| WebAuthnError::ClientData)?;
    let client: CollectedClientData = crate::decode_object(&client_bytes).ok_or(ClientData)?;
    if client.kind != "webauthn.get" {
        return Err(Type);
    }
    if !rp
        .allowed_origins
        .iter()
        .any(|s| Some(s.as_str()) == client.origin.as_str())
    {
        return Err(Origin);
    }
    if client.cross_origin.as_bool() != Some(false) {
        return Err(CrossOrigin);
    }
    let challenge = B64
        .decode(client.challenge.as_str().ok_or(Challenge)?)
        .map_err(|_| Challenge)?;
    if !challenge_matches(&challenge, expected_challenge) {
        return Err(Challenge);
    }

    let auth = B64
        .decode(&input.authenticator_data)
        .map_err(|_| AuthenticatorData)?;
    if auth.len() < 37 {
        return Err(AuthenticatorData);
    }
    if auth[..32] != sha256(rp.rp_id.as_bytes()) {
        return Err(RpIdHash);
    }
    let flags = auth[32];
    if flags & 1 == 0 {
        return Err(UserPresence);
    }
    if flags & 4 == 0 {
        return Err(UserVerification);
    }
    let id = B64.decode(&input.cred_id).map_err(|_| CredentialId)?;
    if id != stored.cred_id {
        return Err(CredentialId);
    }
    let sig = B64.decode(&input.signature).map_err(|_| Signature)?;
    let signed = [auth.as_slice(), &sha256(&client_bytes)].concat();
    let point = parse_spki(stored.spki).map_err(|_| Signature)?;
    UnparsedPublicKey::new(&ECDSA_P256_SHA256_ASN1, point)
        .verify(&signed, &sig)
        .map_err(|_| Signature)?;
    let count = u32::from_be_bytes(auth[33..37].try_into().expect("length checked"));
    Ok(WebAuthnProof::verified(
        sha256(&id),
        *expected_challenge,
        count,
        flags,
    ))
}
