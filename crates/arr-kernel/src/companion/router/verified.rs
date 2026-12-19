//! Only verified requests in flight can cross the actor and spawn boundaries.
use std::{
    collections::{hash_map::Entry, HashMap},
    sync::{LazyLock, Mutex, MutexGuard},
};

use arr_kernel_api::{ActorContext, CompanionFactors};
use serde_json::Value;

use super::t2::Approval;
use crate::{companion::invalid, error::AppError};

#[derive(Clone, Eq, Hash, PartialEq)]
struct VerifiedKey {
    device: String,
    session: [u8; 16],
    request: String,
    challenge: [u8; 32],
}

impl VerifiedKey {
    fn from_actor(actor: &ActorContext) -> Option<Self> {
        actor.channel().is_companion().then_some(())?;
        Some(Self {
            device: actor.device_id()?.to_owned(),
            session: actor.session()?.session_id,
            request: actor.request_id()?.to_owned(),
            challenge: actor.webauthn()?.challenge,
        })
    }
}

fn table() -> MutexGuard<'static, HashMap<VerifiedKey, Approval>> {
    static TABLE: LazyLock<Mutex<HashMap<VerifiedKey, Approval>>> = LazyLock::new(Mutex::default);
    TABLE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

pub(super) struct InFlight(VerifiedKey);

impl InFlight {
    pub(super) fn install(actor: &ActorContext, approval: Approval) -> Result<Self, AppError> {
        let key = VerifiedKey::from_actor(actor).ok_or_else(invalid)?;
        if key.challenge != approval.factors.webauthn_challenge {
            return Err(invalid());
        }
        match table().entry(key.clone()) {
            Entry::Vacant(slot) => {
                slot.insert(approval);
                Ok(Self(key))
            }
            Entry::Occupied(_) => Err(invalid()),
        }
    }
}

impl Drop for InFlight {
    fn drop(&mut self) {
        table().remove(&self.0);
    }
}

pub(crate) fn verified_factors(actor: &ActorContext) -> Option<CompanionFactors> {
    Some(table().get(&VerifiedKey::from_actor(actor)?)?.factors)
}

pub(crate) fn verified_audit_meta(actor: &ActorContext) -> Option<Value> {
    Some(
        table()
            .get(&VerifiedKey::from_actor(actor)?)?
            .audit_meta
            .clone(),
    )
}

pub(crate) fn dispatch_context(actor: &ActorContext) -> Option<(CompanionFactors, Value)> {
    let entries = table();
    let approval = entries.get(&VerifiedKey::from_actor(actor)?)?;
    Some((approval.factors, approval.payload.clone()))
}
