mod challenge;
mod sink;
pub use sink::CompanionSink;
pub mod admin;
pub mod devices;
pub mod inbox;
mod keys;
pub mod outbox;
pub mod pairing;
pub mod projects;
pub mod relay;
pub mod router;
pub mod session;

use arr_ccp::{frame, noise};
use arr_kernel_api::companion as api;

use crate::error::{AppError, ErrorCode};

pub type Clock = std::sync::Arc<dyn Fn() -> i64 + Send + Sync>;

pub fn system_clock() -> Clock {
    std::sync::Arc::new(crate::clock::now_utc_ms)
}

fn invalid() -> AppError {
    AppError::new(ErrorCode::InvalidArgument, "Invalid Companion input")
}

pub const fn noise_path(path: api::PathTag) -> noise::PathTag {
    match path {
        api::PathTag::Lan => noise::PathTag::Lan,
        api::PathTag::Tailnet => noise::PathTag::Tailnet,
        api::PathTag::Relay => noise::PathTag::Relay,
    }
}

const _: () = {
    assert!(frame::VERSION == api::CCP_FRAME_VERSION);
    assert!(frame::MAX_FRAME_BYTES == api::CCP_MAX_FRAME_BYTES);
    assert!(frame::FrameKind::NoiseHandshake as u8 == api::FrameKind::NoiseHandshake as u8);
    assert!(frame::FrameKind::NoiseTransport as u8 == api::FrameKind::NoiseTransport as u8);
    assert!(frame::FrameKind::Close as u8 == api::FrameKind::Close as u8);
    assert!(noise_path(api::PathTag::Lan) as u8 == 1);
    assert!(noise_path(api::PathTag::Tailnet) as u8 == 2);
    assert!(noise_path(api::PathTag::Relay) as u8 == 3);
};

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use arr_ccp::error::{CcpErrorCode, GuardForbiddenReason};

    use super::{
        router::error::{reason, GUARD_REASON_WIRE},
        session::seal::{production, root},
        *,
    };

    #[test]
    fn protocol_constants_and_errors() -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(frame::VERSION, api::CCP_FRAME_VERSION);
        assert_eq!(frame::MAX_FRAME_BYTES, api::CCP_MAX_FRAME_BYTES);
        for kind in [
            frame::FrameKind::NoiseHandshake,
            frame::FrameKind::NoiseTransport,
            frame::FrameKind::Close,
        ] {
            assert_eq!(
                api::FrameKind::from_byte(kind as u8).map(|k| k as u8),
                Some(kind as u8)
            );
        }
        use CcpErrorCode::*;
        let codes = [
            ProtocolVersion,
            DeviceNotProvisioned,
            DeviceRevoked,
            SessionExpired,
            SignatureInvalid,
            RequestExpired,
            RequestReplayed,
            ConfirmationRequired,
            GuardForbidden,
            DecisionStale,
            RunStateStale,
            IdempotencyConflict,
            RollbackTargetDrifted,
            ShadowMissing,
            WebauthnAlgUnsupported,
            RateLimited,
        ];
        assert_eq!(codes.len(), 16);
        for code in codes {
            let wire: String = serde_json::from_value(serde_json::to_value(code)?)?;
            assert_ne!(ErrorCode::from_wire(&wire), ErrorCode::Legacy);
            assert_eq!(ErrorCode::normalize_wire(wire.clone()), wire);
        }
        Ok(())
    }

    #[derive(Clone, Copy)]
    enum ReasonSite {
        InternalForbidden,
        WireDirect,
    }

    const GUARD_REASON_SOURCES: &[(&str, ReasonSite)] = &[
        (
            "crates/arr-kernel/src/approval/grants.rs",
            ReasonSite::InternalForbidden,
        ),
        (
            "crates/arr-kernel/src/sandbox/merge.rs",
            ReasonSite::InternalForbidden,
        ),
    ];
    const DEFERRED: &[&str; 0] = &[];

    fn collect(path: &str, source: &str, site: ReasonSite) -> Result<Vec<String>, String> {
        let path = path.replace('\\', "/").to_ascii_lowercase();
        let tokens = production(source)?;
        if path.ends_with("router/error.rs") || tokens.contains(&"GUARD_REASON_WIRE") {
            return Err("wire mapping cannot prove coverage".into());
        }
        let mut found = Vec::new();
        for parts in tokens.windows(4) {
            let name = match site {
                ReasonSite::InternalForbidden if parts.starts_with(&["forbidden", "("]) => {
                    let literal = parts[2];
                    if literal == "reason" && parts[3] == ":" {
                        continue; // fn forbidden(reason: &str)
                    }
                    let name: String = serde_json::from_str(literal).map_err(|e| e.to_string())?;
                    if GUARD_REASON_WIRE
                        .iter()
                        .filter(|(key, _)| *key == name)
                        .count()
                        != 1
                    {
                        return Err(format!("missing or duplicate reason: {name}"));
                    }
                    reason(&name)
                }
                ReasonSite::WireDirect
                    if parts.starts_with(&["GuardForbiddenReason", ":", ":"]) =>
                {
                    serde_json::from_value(serde_json::json!(parts[3]))
                        .map_err(|e| e.to_string())?
                }
                _ => continue,
            };
            found.push(format!("{name:?}"));
        }
        Ok(found)
    }

    #[test]
    fn all_business_guard_reasons_are_mapped() -> Result<(), Box<dyn std::error::Error>> {
        let mut used = HashSet::new();
        for &(path, site) in GUARD_REASON_SOURCES {
            assert!(!path
                .replace('\\', "/")
                .to_ascii_lowercase()
                .ends_with("router/error.rs"));
            let source = std::fs::read_to_string(root().join(path))?;
            assert!(!production(&source)?.contains(&"GUARD_REASON_WIRE"));
            used.extend(collect(path, &source, site)?);
        }
        let mut keys = HashSet::new();
        let mut wires = HashSet::new();
        for &(internal, wire) in GUARD_REASON_WIRE {
            assert!(keys.insert(internal));
            let value = serde_json::to_value(wire)?;
            assert_eq!(value, format!("{wire:?}"));
            assert_eq!(serde_json::from_value::<GuardForbiddenReason>(value)?, wire);
            wires.insert(format!("{wire:?}"));
        }
        assert_eq!(wires.len(), 14);
        for wire in &wires {
            assert!(keys.contains(wire.as_str()));
            assert_eq!(format!("{:?}", reason(wire)), *wire);
            assert_eq!(
                used.contains(wire),
                !DEFERRED.contains(&wire.as_str()),
                "{wire}"
            );
        }
        assert_eq!(used.len() + DEFERRED.len(), wires.len());
        Ok(())
    }

    #[test]
    fn reject_unmapped_reasons_and_self_proof() -> Result<(), String> {
        use ReasonSite::*;
        assert!(collect("x", r#"forbidden("New")"#, InternalForbidden).is_err());
        assert!(collect("x", "GuardForbiddenReason::New", WireDirect).is_err());
        for site in [InternalForbidden, WireDirect] {
            assert!(collect(r"ROUTER\Error.RS", "", site).is_err());
            assert!(collect(
                "x",
                "const GUARD_REASON_WIRE: X = GuardForbiddenReason::RollbackWindowClosed;",
                site
            )
            .is_err());
        }
        let source = r#"#[cfg(test)] fn x() { GuardForbiddenReason::New }
            fn y() { f(GuardForbiddenReason::RollbackWindowClosed); }"#;
        assert_eq!(collect("x", source, WireDirect)?, ["RollbackWindowClosed"]);
        assert_eq!(reason("New"), GuardForbiddenReason::MissingCapability);
        Ok(())
    }
}
