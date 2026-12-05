use crate::error::{AppError, ErrorCode};
use base64::{prelude::BASE64_STANDARD, Engine};
use ring::{
    digest,
    rand::{SecureRandom, SystemRandom},
    signature::{self, Ed25519KeyPair, KeyPair},
};

pub fn auth_error() -> AppError {
    AppError::new(
        ErrorCode::BridgeAuthFailed,
        "CNP identity authentication failed",
    )
}

pub fn random<const N: usize>() -> Result<[u8; N], AppError> {
    let mut bytes = [0; N];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| auth_error())?;
    Ok(bytes)
}

pub fn pair_code() -> Result<String, AppError> {
    loop {
        let value = u32::from_be_bytes(random()?);
        if value < 4_294_000_000 {
            return Ok(format!("{:06}", value % 1_000_000));
        }
    }
}

pub fn valid_pair_code(code: &str) -> bool {
    code.len() == 6 && code.bytes().all(|byte| byte.is_ascii_digit())
}

pub struct Identity(Ed25519KeyPair);

impl Identity {
    pub fn generate() -> Result<Vec<u8>, AppError> {
        Ed25519KeyPair::generate_pkcs8(&SystemRandom::new())
            .map(|key| key.as_ref().to_vec())
            .map_err(|_| auth_error())
    }

    pub fn from_pkcs8(bytes: &[u8]) -> Result<Self, AppError> {
        Ed25519KeyPair::from_pkcs8(bytes)
            .map(Self)
            .map_err(|_| auth_error())
    }

    pub fn public_key(&self) -> String {
        BASE64_STANDARD.encode(self.0.public_key().as_ref())
    }

    pub fn fingerprint(&self) -> String {
        sha256(self.0.public_key().as_ref())
    }

    pub fn sign(&self, message: &[u8]) -> String {
        BASE64_STANDARD.encode(self.0.sign(message).as_ref())
    }
}

pub fn sha256(bytes: &[u8]) -> String {
    hex::encode(digest::digest(&digest::SHA256, bytes))
}

fn public_bytes(pubkey: &str) -> Result<[u8; 32], AppError> {
    BASE64_STANDARD
        .decode(pubkey)
        .ok()
        .and_then(|bytes| bytes.try_into().ok())
        .ok_or_else(auth_error)
}

pub fn fingerprint(pubkey: &str) -> Result<String, AppError> {
    Ok(sha256(&public_bytes(pubkey)?))
}

pub fn verify(pubkey: &str, message: &[u8], proof: &str) -> Result<(), AppError> {
    let proof = BASE64_STANDARD.decode(proof).map_err(|_| auth_error())?;
    signature::UnparsedPublicKey::new(&signature::ED25519, public_bytes(pubkey)?)
        .verify(message, &proof)
        .map_err(|_| auth_error())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signs_challenges_with_the_fixed_key() -> Result<(), AppError> {
        let identity = Identity::from_pkcs8(&Identity::generate()?)?;
        let other = Identity::from_pkcs8(&Identity::generate()?)?;
        let challenge = random::<32>()?;
        let proof = identity.sign(&challenge);
        verify(&identity.public_key(), &challenge, &proof)?;
        assert!(verify(&other.public_key(), &challenge, &proof).is_err());
        assert!(verify(&identity.public_key(), &random::<32>()?, &proof).is_err());
        assert_eq!(fingerprint(&identity.public_key())?, identity.fingerprint());
        Ok(())
    }
}
