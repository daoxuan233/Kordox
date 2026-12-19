//! In-process contracts between the Companion kernel and transport adapters.

use std::fmt;

/// Version byte in the CCP frame header.
pub const CCP_FRAME_VERSION: u8 = 0x01;
/// Maximum size of a CCP frame, including its two-byte header.
pub const CCP_MAX_FRAME_BYTES: usize = 65_535;

/// Kind byte in the CCP frame header.
#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameKind {
    NoiseHandshake = 0x10,
    NoiseTransport = 0x20,
    Close = 0x30,
}

impl FrameKind {
    /// Decode a kind byte, returning `None` for unknown values.
    pub const fn from_byte(b: u8) -> Option<Self> {
        match b {
            0x10 => Some(Self::NoiseHandshake),
            0x20 => Some(Self::NoiseTransport),
            0x30 => Some(Self::Close),
            _ => None,
        }
    }
}

/// Network path used by a pipe.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PathTag {
    Lan,
    Tailnet,
    Relay,
}

/// Opaque identifier for an open transport pipe.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct PipeId(pub u64);

/// Relay mailbox address and credentials for a gateway connection.
#[derive(Clone, PartialEq, Eq)]
pub struct RelayMailbox {
    pub url: String,
    pub mailbox_id: String,
    pub role_proof: [u8; 32],
    pub registration: [u8; 32],
}

impl fmt::Debug for RelayMailbox {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RelayMailbox")
            .field("url", &self.url)
            .field("mailbox_id", &self.mailbox_id)
            .finish_non_exhaustive()
    }
}

/// Requested listener and relay configuration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransportConfig {
    pub listen_port: Option<u16>,
    pub ice_lite: bool,
    pub tailnet_wss: Option<String>,
    pub relay: Option<RelayMailbox>,
}

/// Active listener and relay state after applying configuration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransportStatus {
    pub udp_port: Option<u16>,
    pub dtls_fp: Option<[u8; 32]>,
    pub relay_connected: bool,
}

/// Web Push subscription endpoint and key material.
#[derive(Clone, PartialEq, Eq)]
pub struct PushTarget {
    pub endpoint: String,
    pub p256dh: String,
    pub auth: String,
}

impl fmt::Debug for PushTarget {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PushTarget")
            .field("endpoint", &self.endpoint)
            .field("p256dh", &self.p256dh)
            .finish_non_exhaustive()
    }
}

/// Result of a Web Push delivery attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PushOutcome {
    Delivered,
    Gone,
    Retry,
}

/// Transport failure categories independent of the adapter.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransportErrorKind {
    PipeClosed,
    FrameRejected,
    ConfigInvalid,
    Unavailable,
}

/// Transport failure with a diagnostic detail.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransportError {
    pub kind: TransportErrorKind,
    pub detail: String,
}

impl fmt::Display for TransportError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:?}: {}", self.kind, self.detail)
    }
}

impl std::error::Error for TransportError {}

/// Kernel callbacks for inbound frames and pipe lifecycle events.
#[async_trait::async_trait]
pub trait FrameSink: Send + Sync {
    async fn on_open(
        &self,
        pipe: PipeId,
        path: PathTag,
        dtls_fp_local: Option<[u8; 32]>,
        dtls_fp_remote: Option<[u8; 32]>,
    );
    async fn on_frame(&self, pipe: PipeId, frame: Vec<u8>);
    async fn on_close(&self, pipe: PipeId);
}

/// Adapter operations for outbound frames, pipe teardown, and configuration.
#[async_trait::async_trait]
pub trait CompanionTransport: Send + Sync {
    async fn send(&self, pipe: PipeId, frame: Vec<u8>) -> Result<(), TransportError>;
    async fn close(&self, pipe: PipeId);
    async fn apply(&self, cfg: TransportConfig) -> Result<TransportStatus, TransportError>;
}

/// Acquires a guard that prevents system sleep while held.
pub trait KeepAwake: Send + Sync {
    fn hold(&self, reason: &'static str) -> Box<dyn KeepAwakeGuard>;
}

/// Releases its sleep inhibition when dropped.
pub trait KeepAwakeGuard: Send {}

/// Adapter for delivering opaque Web Push payloads.
#[async_trait::async_trait]
pub trait PushSender: Send + Sync {
    async fn deliver(
        &self,
        target: PushTarget,
        payload: Vec<u8>,
        ttl_secs: u32,
    ) -> Result<PushOutcome, TransportError>;
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;

    #[test]
    fn ccp_frame_constants_and_kinds_match_wire_values() {
        assert_eq!(CCP_FRAME_VERSION, 0x01);
        assert_eq!(CCP_MAX_FRAME_BYTES, 65_535);
        for (kind, byte) in [
            (FrameKind::NoiseHandshake, 0x10),
            (FrameKind::NoiseTransport, 0x20),
            (FrameKind::Close, 0x30),
        ] {
            assert_eq!(kind as u8, byte);
            assert_eq!(FrameKind::from_byte(kind as u8), Some(kind));
        }
        assert_eq!(FrameKind::from_byte(0x11), None);
    }

    #[test]
    fn transport_traits_support_shared_objects() {
        fn assert_send_sync<T: Send + Sync>() {}
        fn assert_send<T: Send>() {}

        assert_send_sync::<Arc<dyn FrameSink>>();
        assert_send_sync::<Arc<dyn CompanionTransport>>();
        assert_send_sync::<Arc<dyn KeepAwake>>();
        assert_send_sync::<Arc<dyn PushSender>>();
        assert_send::<Box<dyn KeepAwakeGuard>>();
    }

    #[test]
    fn debug_omits_transport_credentials() {
        let mailbox = RelayMailbox {
            url: "wss://relay.example".into(),
            mailbox_id: "mailbox".into(),
            role_proof: [0x3c; 32],
            registration: [0xa5; 32],
        };
        let target = PushTarget {
            endpoint: "https://push.example".into(),
            p256dh: "public-key".into(),
            auth: "push-auth-secret".into(),
        };

        let mailbox_debug = format!("{mailbox:?}");
        assert!(!mailbox_debug.contains(&format!("{:?}", mailbox.role_proof)));
        assert!(!mailbox_debug.contains(&format!("{:?}", mailbox.registration)));
        assert!(!format!("{target:?}").contains(target.auth.as_str()));
    }
}
