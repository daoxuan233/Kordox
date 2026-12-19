use crate::noise::PathTag;

/// Evidence issued after assertion signature verification.
///
/// ```compile_fail,E0451
/// use arr_ccp::proof::WebAuthnProof;
/// let _ = WebAuthnProof { cred_id_sha256: [0;32], challenge: [0;32], sign_count: 0, flags: 5 };
/// ```
///
/// ```compile_fail,E0277
/// let _ = serde_json::from_str::<arr_ccp::proof::WebAuthnProof>("{}");
/// ```
#[derive(Debug)]
pub struct WebAuthnProof {
    cred_id_sha256: [u8; 32],
    challenge: [u8; 32],
    sign_count: u32,
    flags: u8,
}

impl WebAuthnProof {
    pub(crate) fn verified(
        cred_id_sha256: [u8; 32],
        challenge: [u8; 32],
        sign_count: u32,
        flags: u8,
    ) -> Self {
        Self {
            cred_id_sha256,
            challenge,
            sign_count,
            flags,
        }
    }
    pub fn cred_id_sha256(&self) -> &[u8; 32] {
        &self.cred_id_sha256
    }
    pub fn challenge(&self) -> &[u8; 32] {
        &self.challenge
    }
    pub fn sign_count(&self) -> u32 {
        self.sign_count
    }
    pub fn flags(&self) -> u8 {
        self.flags
    }
}

/// Evidence of the peer's Noise static, not of its database enrollment.
///
/// ```compile_fail,E0451
/// use arr_ccp::{noise::PathTag, proof::VerifiedSession};
/// let _ = VerifiedSession { device_static: [0;32], handshake_hash: [0;32], session_id: [0;16], path: PathTag::Lan };
/// ```
///
/// ```compile_fail,E0277
/// let _ = serde_json::from_str::<arr_ccp::proof::VerifiedSession>("{}");
/// ```
#[derive(Debug)]
pub struct VerifiedSession {
    device_static: [u8; 32],
    handshake_hash: [u8; 32],
    session_id: [u8; 16],
    path: PathTag,
}

impl VerifiedSession {
    pub(crate) fn verified(
        device_static: [u8; 32],
        handshake_hash: [u8; 32],
        path: PathTag,
    ) -> Self {
        Self {
            device_static,
            session_id: crate::kdf::session_id(&handshake_hash),
            handshake_hash,
            path,
        }
    }
    pub fn device_static(&self) -> &[u8; 32] {
        &self.device_static
    }
    pub fn handshake_hash(&self) -> &[u8; 32] {
        &self.handshake_hash
    }
    pub fn session_id(&self) -> &[u8; 16] {
        &self.session_id
    }
    pub fn path(&self) -> PathTag {
        self.path
    }
}
