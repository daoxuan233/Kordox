use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

use crate::{AppError, CapabilityId};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Tier {
    T0,
    T1,
    T2,
    T3,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Channel {
    Desktop,
    CompanionDirect,
    CompanionRelay,
    System,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActorKind {
    User,
    System,
}

pub const SELF_SCOPED: CapabilityId = "self_scoped";
pub const COMPANION_ADMIN: CapabilityId = "companion_admin";

impl Channel {
    pub fn is_companion(self) -> bool {
        matches!(self, Self::CompanionDirect | Self::CompanionRelay)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WebAuthnEvidence {
    pub challenge: [u8; 32],
    pub cred_id_sha256: [u8; 32],
    pub sign_count: u32,
}

fn matches_fixed<const N: usize>(a: &[u8; N], b: &[u8; N]) -> bool {
    let mut diff = 0;
    for i in 0..N {
        diff |= std::hint::black_box(a[i] ^ b[i]);
    }
    diff == 0
}

impl WebAuthnEvidence {
    pub fn binds(&self, expected: &[u8; 32]) -> bool {
        matches_fixed(&self.challenge, expected)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionEvidence {
    pub session_id: [u8; 16],
    pub path: crate::companion::PathTag,
}

pub struct VerifiedCompanion {
    pub device_id: String,
    pub session: SessionEvidence,
    pub request_id: String,
    pub sig: String,
    pub webauthn: Option<WebAuthnEvidence>,
}

fn ser_webauthn_used<S: serde::Serializer>(
    evidence: &Option<WebAuthnEvidence>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    serializer.serialize_bool(evidence.is_some())
}

/// Identity is injected by the server, never decoded from a request.
/// ```
/// use arr_kernel_api::{ActorContext, Channel};
/// let actor = ActorContext::desktop();
/// assert_eq!(actor.channel(), Channel::Desktop);
/// ```
/// ```compile_fail
/// use arr_kernel_api::{ActorContext, Channel};
/// let actor = ActorContext { channel: Channel::Desktop, ..ActorContext::desktop() };
/// assert_eq!(actor.channel(), Channel::Desktop);
/// ```
/// ```
/// use arr_kernel_api::ActorContext;
/// let wire = serde_json::to_string(&ActorContext::desktop()).unwrap_or_default();
/// let _ = serde_json::from_str::<serde_json::Value>(&wire);
/// ```
/// ```compile_fail
/// use arr_kernel_api::ActorContext;
/// let wire = serde_json::to_string(&ActorContext::desktop()).unwrap_or_default();
/// let _ = serde_json::from_str::<ActorContext>(&wire);
/// ```
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ActorContext {
    kind: ActorKind,
    channel: Channel,
    device_id: Option<String>,
    request_id: Option<String>,
    sig: Option<String>,
    #[serde(serialize_with = "ser_webauthn_used")]
    webauthn: Option<WebAuthnEvidence>,
    #[serde(skip)]
    session: Option<SessionEvidence>,
    #[cfg(any(test, feature = "test-util"))]
    #[serde(skip)]
    test_factors: Option<CompanionFactors>,
}

impl ActorContext {
    pub fn desktop() -> Self {
        Self {
            kind: ActorKind::User,
            channel: Channel::Desktop,
            device_id: None,
            request_id: None,
            sig: None,
            webauthn: None,
            session: None,
            #[cfg(any(test, feature = "test-util"))]
            test_factors: None,
        }
    }

    pub fn system() -> Self {
        Self {
            kind: ActorKind::System,
            channel: Channel::System,
            ..Self::desktop()
        }
    }

    pub fn desktop_with_request(id: String) -> Self {
        Self::desktop().fill_request_id(id)
    }

    #[must_use]
    pub fn fill_request_id(mut self, id: String) -> Self {
        if matches!(self.channel, Channel::Desktop | Channel::System) {
            self.request_id.get_or_insert(id);
        }
        self
    }

    #[doc(hidden)]
    pub fn from_verified_companion(v: VerifiedCompanion) -> Self {
        use crate::companion::PathTag;
        Self {
            kind: ActorKind::User,
            channel: match v.session.path {
                PathTag::Relay => Channel::CompanionRelay,
                PathTag::Lan | PathTag::Tailnet => Channel::CompanionDirect,
            },
            device_id: Some(v.device_id),
            request_id: Some(v.request_id),
            sig: Some(v.sig),
            webauthn: v.webauthn,
            session: Some(v.session),
            #[cfg(any(test, feature = "test-util"))]
            test_factors: None,
        }
    }

    #[cfg(any(test, feature = "test-util"))]
    pub fn companion_for_test(v: VerifiedCompanion) -> Self {
        Self::from_verified_companion(v)
    }

    #[cfg(any(test, feature = "test-util"))]
    pub fn desktop_for_test(device_id: Option<&str>, request_id: Option<&str>) -> Self {
        Self {
            device_id: device_id.map(str::to_owned),
            request_id: request_id.map(str::to_owned),
            ..Self::desktop()
        }
    }

    // Integration tests supply independent server expectations, never inferred from evidence.
    #[cfg(any(test, feature = "test-util"))]
    #[must_use]
    pub fn with_test_factors(mut self, factors: CompanionFactors) -> Self {
        self.test_factors = Some(factors);
        self
    }

    #[doc(hidden)]
    pub fn test_factors(&self) -> Option<CompanionFactors> {
        #[cfg(any(test, feature = "test-util"))]
        {
            self.test_factors
        }
        #[cfg(not(any(test, feature = "test-util")))]
        {
            None
        }
    }

    pub fn kind(&self) -> ActorKind {
        self.kind
    }

    pub fn channel(&self) -> Channel {
        self.channel
    }

    pub fn device_id(&self) -> Option<&str> {
        self.device_id.as_deref()
    }

    pub fn request_id(&self) -> Option<&str> {
        self.request_id.as_deref()
    }

    pub fn sig(&self) -> Option<&str> {
        self.sig.as_deref()
    }

    pub fn webauthn(&self) -> Option<&WebAuthnEvidence> {
        self.webauthn.as_ref()
    }

    pub fn session(&self) -> Option<&SessionEvidence> {
        self.session.as_ref()
    }
}

pub struct TestOnly {
    _sealed: (),
}

#[cfg(any(test, feature = "test-util"))]
impl TestOnly {
    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        Self { _sealed: () }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DispatchClaim {
    pub budget_tokens: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CompanionFactors {
    pub webauthn_challenge: [u8; 32],
    pub confirm_code: Option<ConfirmCodePair>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ConfirmCodePair {
    pub expected: [u8; 4],
    pub provided: [u8; 4],
}

impl ConfirmCodePair {
    pub fn matches(&self) -> bool {
        matches_fixed(&self.expected, &self.provided)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConfirmReason {
    RemoteRedispatch,
    AcceptBlockingReview,
    SandboxMerge,
    OutOfScopeMerge,
    DiscardWorktree,
    PlacementConfirm,
    PolicyChange,
    ConsentChange,
    VerifyTrust,
    AcceptUnverified,
    HarvestFindings,
    UnverifiedSeat,
    UnsandboxedWrite,
    LegacyRefCleanup,
    TaskDispatch,
    BudgetOverride,
    MergeRollback,
    RunWeakIsolation,
    NetworkAccess,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConfirmGate {
    pub reason: ConfirmReason,
    pub digest: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GuardedAction {
    pub name: &'static str,
    pub tier: Tier,
    pub target_id: String,
    pub capability: CapabilityId,
    pub confirm: Option<ConfirmReason>,
    pub external_approval_only: bool,
    pub desktop_only: bool,
    pub dispatch: Option<DispatchClaim>,
    pub confirm_code: bool,
    pub factors: Option<CompanionFactors>,
}

pub type GrantSet = BTreeSet<String>;

/// Opaque result of the guard's pure authorization step.
///
/// ```compile_fail
/// use arr_kernel_api::Authorization;
/// let _ = Authorization { _sealed: () };
/// ```
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Authorization {
    _sealed: (),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuditOutcome {
    Succeeded,
    Replayed,
    Stale,
    Rejected,
    Forbidden,
}

pub trait ApprovalGuard: Send + Sync {
    fn authorize(
        &self,
        actor: &ActorContext,
        action: &GuardedAction,
        grants: &GrantSet,
    ) -> Result<Authorization, AppError> {
        self.check_grants(actor, action, grants)?;
        Ok(Authorization { _sealed: () })
    }

    fn check_grants(
        &self,
        actor: &ActorContext,
        action: &GuardedAction,
        grants: &GrantSet,
    ) -> Result<(), AppError>;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fill_request_id_never_overwrites_identity() {
        for actor in [ActorContext::desktop(), ActorContext::system()] {
            let actor = actor
                .fill_request_id("first".into())
                .fill_request_id("other".into());
            assert_eq!(actor.request_id(), Some("first"));
        }
        assert_eq!(
            ActorContext::desktop_with_request("id".into()).request_id(),
            Some("id")
        );
    }

    #[test]
    fn signed_request_and_private_evidence() {
        use crate::companion::PathTag;
        for path in [PathTag::Lan, PathTag::Tailnet, PathTag::Relay] {
            let actor = ActorContext::companion_for_test(VerifiedCompanion {
                device_id: "d".into(),
                request_id: "signed".into(),
                sig: "sig".into(),
                session: SessionEvidence {
                    session_id: [1; 16],
                    path,
                },
                webauthn: Some(WebAuthnEvidence {
                    challenge: [2; 32],
                    cred_id_sha256: [3; 32],
                    sign_count: 1,
                }),
            });
            assert_eq!(actor.clone().fill_request_id("other".into()), actor);
            assert_eq!(
                actor.channel() == Channel::CompanionRelay,
                path == PathTag::Relay
            );
            let audit = serde_json::json!(actor);
            assert_eq!(audit["webauthn"], true);
            assert!(audit.get("session").is_none());
        }
    }
}
