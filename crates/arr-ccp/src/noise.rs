use crate::{frame::MAX_FRAME_BYTES, p256::parse_spki, proof::VerifiedSession};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine as _};
use serde::{Deserialize, Serialize};
use snow::{Builder, HandshakeState, TransportState};
use std::fmt;
use zeroize::Zeroizing;

#[cfg(test)]
mod fixed_ephemeral;
#[cfg(test)]
mod tests;

pub const PAIRING_SUITE: &str = "Noise_XXpsk3_25519_ChaChaPoly_SHA256";
pub const SESSION_SUITE: &str = "Noise_IK_25519_ChaChaPoly_SHA256";
const MAX_BODY: usize = MAX_FRAME_BYTES - 2;
const AEAD_TAG: usize = 16;
pub const MAX_PLAINTEXT: usize = MAX_BODY - AEAD_TAG;
pub const REKEY_INTERVAL: u32 = 1 << 20;

#[derive(Debug, PartialEq)]
pub enum NoiseError {
    DeviceId,
    Fingerprints,
    Payload,
    TooLarge,
    Handshake,
    Noise(snow::Error),
}
impl From<snow::Error> for NoiseError {
    fn from(e: snow::Error) -> Self {
        Self::Noise(e)
    }
}

pub struct StaticPrivate(Zeroizing<[u8; 32]>);
impl StaticPrivate {
    pub fn new(bytes: Zeroizing<[u8; 32]>) -> Self {
        Self(bytes)
    }
}
impl fmt::Debug for StaticPrivate {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("StaticPrivate([REDACTED])")
    }
}

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
#[repr(u8)]
pub enum PathTag {
    Lan = 1,
    Tailnet = 2,
    Relay = 3,
}

pub fn ik_prologue(
    device_id: &str,
    path: PathTag,
    dtls_fp_initiator: &[u8; 32],
    dtls_fp_responder: &[u8; 32],
) -> Result<Vec<u8>, NoiseError> {
    let len = u16::try_from(device_id.len()).map_err(|_| NoiseError::DeviceId)?;
    if len == 0 {
        return Err(NoiseError::DeviceId);
    }
    if path != PathTag::Lan && (dtls_fp_initiator != &[0; 32] || dtls_fp_responder != &[0; 32]) {
        return Err(NoiseError::Fingerprints);
    }
    Ok([
        b"kordox-ccp/1\x1f".as_slice(),
        &len.to_be_bytes(),
        device_id.as_bytes(),
        &[path as u8],
        dtls_fp_initiator,
        dtls_fp_responder,
    ]
    .concat())
}

pub(crate) enum EphemeralSource {
    Random,
    #[cfg(test)]
    Fixed([u8; 32]),
}

fn builder<'a>(
    suite: &str,
    static_private: &'a StaticPrivate,
    prologue: &'a [u8],
    ephemeral: &'a EphemeralSource,
) -> Result<Builder<'a>, NoiseError> {
    let builder = Builder::new(suite.parse()?)
        .local_private_key(static_private.0.as_slice())?
        .prologue(prologue)?;
    Ok(match ephemeral {
        EphemeralSource::Random => builder,
        #[cfg(test)]
        EphemeralSource::Fixed(bytes) => fixed_ephemeral::inject(builder, bytes),
    })
}

fn read_handshake(state: &mut HandshakeState, body: &[u8]) -> Result<Vec<u8>, NoiseError> {
    if body.len() > MAX_BODY {
        return Err(NoiseError::TooLarge);
    }
    let mut out = vec![0; body.len()];
    let n = state.read_message(body, &mut out)?;
    out.truncate(n);
    Ok(out)
}

fn empty_reply(state: &mut HandshakeState) -> Result<Vec<u8>, NoiseError> {
    // XX and IK empty second flights contain at most e, encrypted s and a tag.
    let mut out = [0; 96];
    let n = state.write_message(&[], &mut out)?;
    Ok(out[..n].to_vec())
}

fn peer_and_hash(state: &HandshakeState) -> Result<([u8; 32], [u8; 32]), NoiseError> {
    let peer = state
        .get_remote_static()
        .and_then(|s| s.try_into().ok())
        .ok_or(NoiseError::Handshake)?;
    let hash = state
        .get_handshake_hash()
        .try_into()
        .map_err(|_| NoiseError::Handshake)?;
    Ok((peer, hash))
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PairingDevicePayload {
    pub device_name: String,
    pub sign_pub_spki: String,
}

pub struct PairingResponder(HandshakeState);
pub struct PairingFinal(HandshakeState);

pub struct PairingResult {
    pub device: PairingDevicePayload,
    pub device_static: [u8; 32],
    pub handshake_hash: [u8; 32],
    pub transport: CcpTransport,
}

impl PairingResponder {
    pub fn new(static_private: &StaticPrivate, psk: &[u8; 32]) -> Result<Self, NoiseError> {
        Self::start(static_private, psk, &EphemeralSource::Random)
    }
    fn start(
        static_private: &StaticPrivate,
        psk: &[u8; 32],
        ephemeral: &EphemeralSource,
    ) -> Result<Self, NoiseError> {
        Ok(Self(
            builder(PAIRING_SUITE, static_private, &[], ephemeral)?
                .psk(3, psk)?
                .build_responder()?,
        ))
    }
    pub fn respond(mut self, first: &[u8]) -> Result<(Vec<u8>, PairingFinal), NoiseError> {
        if !read_handshake(&mut self.0, first)?.is_empty() {
            return Err(NoiseError::Payload);
        }
        Ok((empty_reply(&mut self.0)?, PairingFinal(self.0)))
    }
}

impl PairingFinal {
    pub fn finish(mut self, third: &[u8]) -> Result<PairingResult, NoiseError> {
        let payload = read_handshake(&mut self.0, third)?;
        let device: PairingDevicePayload =
            crate::decode_object(&payload).ok_or(NoiseError::Payload)?;
        if device.device_name.len() > 64 {
            return Err(NoiseError::Payload);
        }
        let spki = B64
            .decode(&device.sign_pub_spki)
            .map_err(|_| NoiseError::Payload)?;
        parse_spki(&spki).map_err(|_| NoiseError::Payload)?;
        let (device_static, handshake_hash) = peer_and_hash(&self.0)?;
        Ok(PairingResult {
            device,
            device_static,
            handshake_hash,
            transport: CcpTransport::from_handshake(self.0)?,
        })
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionDevicePayload {
    pub device_id: String,
    #[serde(with = "crate::wire::check::unsigned")]
    pub after_seq: u64,
    pub client_nonce: String,
}

pub struct SessionResponder {
    state: HandshakeState,
    device_id: String,
    path: PathTag,
}
pub struct SessionResult {
    pub reply: Vec<u8>,
    pub device: SessionDevicePayload,
    pub verified: VerifiedSession,
    pub transport: CcpTransport,
}
impl SessionResponder {
    pub fn new(
        static_private: &StaticPrivate,
        device_id: &str,
        path: PathTag,
        dtls_fp_initiator: &[u8; 32],
        dtls_fp_responder: &[u8; 32],
    ) -> Result<Self, NoiseError> {
        Self::start(
            static_private,
            device_id,
            path,
            dtls_fp_initiator,
            dtls_fp_responder,
            &EphemeralSource::Random,
        )
    }
    fn start(
        static_private: &StaticPrivate,
        device_id: &str,
        path: PathTag,
        initiator: &[u8; 32],
        responder: &[u8; 32],
        ephemeral: &EphemeralSource,
    ) -> Result<Self, NoiseError> {
        let prologue = ik_prologue(device_id, path, initiator, responder)?;
        let state =
            builder(SESSION_SUITE, static_private, &prologue, ephemeral)?.build_responder()?;
        Ok(Self {
            state,
            device_id: device_id.to_owned(),
            path,
        })
    }
    pub fn respond(mut self, first: &[u8]) -> Result<SessionResult, NoiseError> {
        let payload = read_handshake(&mut self.state, first)?;
        let device: SessionDevicePayload =
            crate::decode_object(&payload).ok_or(NoiseError::Payload)?;
        if device.device_id != self.device_id {
            return Err(NoiseError::DeviceId);
        }
        let reply = empty_reply(&mut self.state)?;
        let (peer, hash) = peer_and_hash(&self.state)?;
        let transport = CcpTransport::from_handshake(self.state)?;
        Ok(SessionResult {
            reply,
            device,
            verified: VerifiedSession::verified(peer, hash, self.path),
            transport,
        })
    }
}

pub struct CcpTransport {
    state: TransportState,
    messages: u32,
}
impl CcpTransport {
    fn from_handshake(state: HandshakeState) -> Result<Self, NoiseError> {
        Ok(Self {
            state: state.into_transport_mode()?,
            messages: 0,
        })
    }
    pub fn encrypt(&mut self, plaintext: &[u8]) -> Result<Vec<u8>, NoiseError> {
        if plaintext.len() > MAX_PLAINTEXT {
            return Err(NoiseError::TooLarge);
        }
        let mut out = vec![0; plaintext.len() + AEAD_TAG];
        let n = self.state.write_message(plaintext, &mut out)?;
        out.truncate(n);
        self.messages = self.messages.saturating_add(1);
        Ok(out)
    }
    pub fn decrypt(&mut self, ciphertext: &[u8]) -> Result<Vec<u8>, NoiseError> {
        if ciphertext.len() > MAX_BODY {
            return Err(NoiseError::TooLarge);
        }
        let mut out = vec![0; ciphertext.len().saturating_sub(AEAD_TAG)];
        let n = self.state.read_message(ciphertext, &mut out)?;
        out.truncate(n);
        self.messages = self.messages.saturating_add(1);
        Ok(out)
    }
    pub fn needs_rekey(&self) -> bool {
        self.messages >= REKEY_INTERVAL
    }
    /// Both peers must agree on the same ordered message boundary before calling this.
    pub fn rekey(&mut self) {
        self.state.rekey_outgoing();
        self.state.rekey_incoming();
        self.messages = 0;
    }
}
