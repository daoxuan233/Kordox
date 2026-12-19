use ring::signature::{UnparsedPublicKey, ECDSA_P256_SHA256_FIXED};

const SPKI_PREFIX: &[u8; 26] = b"\x30\x59\x30\x13\x06\x07\x2a\x86\x48\xce\x3d\x02\x01\x06\x08\x2a\x86\x48\xce\x3d\x03\x01\x07\x03\x42\x00";

#[derive(Debug, PartialEq, Eq)]
pub enum P256Error {
    SpkiUnsupported,
    SignatureInvalid,
    WebAuthnAlgUnsupported,
}

impl std::fmt::Display for P256Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::SpkiUnsupported => "unsupported P-256 SPKI",
            Self::SignatureInvalid => "SIGNATURE_INVALID",
            Self::WebAuthnAlgUnsupported => "WEBAUTHN_ALG_UNSUPPORTED",
        })
    }
}
impl std::error::Error for P256Error {}

pub fn parse_spki(spki: &[u8]) -> Result<&[u8; 65], P256Error> {
    spki.strip_prefix(SPKI_PREFIX.as_slice())
        .filter(|point| point.first() == Some(&4))
        .and_then(|point| point.try_into().ok())
        .ok_or(P256Error::SpkiUnsupported)
}

pub fn verify_request_sig(spki: &[u8], msg: &[u8], sig: &[u8]) -> Result<(), P256Error> {
    let public = parse_spki(spki)?;
    UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, public)
        .verify(msg, sig)
        .map_err(|_| P256Error::SignatureInvalid)
}

pub fn validate_webauthn_registration(spki: &[u8], alg: i32) -> Result<(), P256Error> {
    if alg != -7 {
        return Err(P256Error::WebAuthnAlgUnsupported);
    }
    parse_spki(spki).map(|_| ())
}
