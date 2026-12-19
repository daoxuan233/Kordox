#![forbid(unsafe_code)]

pub mod digest;
pub mod error;
pub mod frame;
pub mod jcs;
pub mod kdf;
pub mod noise;
pub mod p256;
pub mod proof;
pub mod webauthn;
pub mod wire;

// serde's derived structs also accept positional arrays. A CCP handshake
// payload and WebAuthn collected client data must be JSON objects.
fn decode_object<T: serde::de::DeserializeOwned>(raw: &[u8]) -> Option<T> {
    if raw.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'{') {
        return None;
    }
    serde_json::from_slice(raw).ok()
}
