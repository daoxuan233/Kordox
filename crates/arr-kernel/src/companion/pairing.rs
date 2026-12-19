use std::path::{Path, PathBuf};

use arr_ccp::{
    kdf,
    noise::{
        CcpTransport, PairingDevicePayload, PairingFinal, PairingResponder, PairingResult,
        StaticPrivate,
    },
};
use arr_kernel_api::AuditOutcome;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine as _};
use serde_json::json;
use sha2::{Digest, Sha256};

use super::{
    devices::{admin, purge_mailbox_key},
    invalid,
    keys::{self, Secret},
    Clock,
};
use crate::{
    approval::guard::CompanionAdmin,
    error::AppError,
    storage::{
        repo::{companion_devices::ConfirmedDevice, companion_pairings as records},
        Storage,
    },
};

pub fn gateway_key(data: &Path) -> Result<StaticPrivate, AppError> {
    let file = keys::directory(data)?.join("gateway.noise");
    if !file.try_exists().map_err(|_| keys::unavailable())? {
        let bytes = Secret(keys::random()?);
        keys::install(&file, &bytes)?;
    }
    let bytes = keys::load(&file)?;
    Ok(StaticPrivate::new(bytes.0.into()))
}

#[derive(Clone)]
pub(super) struct Pairing {
    id: String,
    db: Storage,
    data: PathBuf,
    clock: Clock,
    expires_at: i64,
}

pub struct Pending {
    pub(super) pairing: Pairing,
    responder: PairingResponder,
    psk: Secret,
    pub expires_at: i64,
}

pub struct Responded {
    pub(super) pairing: Pairing,
    responder: PairingFinal,
}

pub struct Handshaken {
    pub(super) pairing: Pairing,
    device: PairingDevicePayload,
    peer: [u8; 32],
    hash: Secret,
    transport: CcpTransport,
}

pub struct Confirmed {
    pub device_id: String,
    pub transport: CcpTransport,
    pub(super) registration: Registration,
}

// Never persisted or sent to the phone. Only a successful local SAS check
// can mint this grant, and it cannot outlive the original pairing offer.
#[derive(Clone)]
pub(super) struct Registration {
    pub pairing_id: String,
    pub expires_at: i64,
    pub pubkey: String,
    pub sign_pub_spki: String,
}

pub async fn begin(db: Storage, data: &Path, clock: Clock) -> Result<Pending, AppError> {
    let key = gateway_key(data)?;
    let psk = Secret(keys::random()?);
    let responder = PairingResponder::new(&key, &psk.0).map_err(|_| invalid())?;
    let id = B64.encode(keys::random::<16>()?);
    let hash = hex::encode(Sha256::digest(psk.0));
    let now = clock();
    let expires_at = now.saturating_add(120_000);
    let pending = id.clone();
    db.guarded(admin(CompanionAdmin::Pair, "pairing"), move |guard, tx| {
        guard.authorize(tx, None)?;
        records::expire_due(tx, now)?;
        records::create_pending(tx, &pending, &hash, now, expires_at)?;
        guard.append(tx, AuditOutcome::Succeeded, json!({"phase":"begin"}))?;
        Ok(())
    })
    .await?;
    Ok(Pending {
        pairing: Pairing {
            id,
            db,
            data: data.to_owned(),
            clock,
            expires_at,
        },
        responder,
        psk,
        expires_at,
    })
}

impl Pending {
    pub fn id(&self) -> &str {
        &self.pairing.id
    }

    pub fn qr_psk(&self) -> &[u8; 32] {
        &self.psk.0
    }

    pub fn respond(self, first: &[u8]) -> Result<(Vec<u8>, Responded), AppError> {
        if self.pairing.expired() {
            return Err(invalid());
        }
        let (message, responder) = self.responder.respond(first).map_err(|_| invalid())?;
        Ok((
            message,
            Responded {
                pairing: self.pairing,
                responder,
            },
        ))
    }
}

impl Responded {
    pub async fn finish(self, third: &[u8]) -> Result<Handshaken, AppError> {
        let result = self.responder.finish(third).map_err(|_| invalid())?;
        self.pairing.handshaken(result).await
    }

    // W1 exposes deterministic responder ephemerals only inside arr-ccp's unit
    // tests. Replay its verified transcript at the state transition in integration tests.
    #[doc(hidden)]
    pub async fn finish_for_test(
        self,
        _: arr_kernel_api::TestOnly,
        result: PairingResult,
    ) -> Result<Handshaken, AppError> {
        self.pairing.handshaken(result).await
    }
}

impl Pairing {
    pub(super) fn expired(&self) -> bool {
        (self.clock)() >= self.expires_at
    }

    pub(super) async fn abandon(self) -> Result<(), AppError> {
        self.db
            .write(move |conn| {
                let now = (self.clock)();
                if now >= self.expires_at {
                    records::expire_due(conn, now).map(|_| ())
                } else {
                    records::reject(conn, &self.id)
                }
            })
            .await
    }

    async fn handshaken(self, mut result: PairingResult) -> Result<Handshaken, AppError> {
        let hash = Secret(std::mem::take(&mut result.handshake_hash));
        let id = self.id.clone();
        let clock = self.clock.clone();
        self.db
            .write(move |conn| records::mark_handshaken(conn, &id, clock()))
            .await?;
        Ok(Handshaken {
            pairing: self,
            device: result.device,
            peer: result.device_static,
            hash,
            transport: result.transport,
        })
    }
}

impl Handshaken {
    pub fn id(&self) -> &str {
        &self.pairing.id
    }

    pub fn sas(&self) -> String {
        kdf::sas_code(&self.hash.0)
    }

    pub fn device_name(&self) -> &str {
        &self.device.device_name
    }

    /// Only the local SAS confirmation can consume this state. New devices
    /// start without projects or grants; those require a separate admin action.
    pub async fn confirm(self, sas_matches: bool) -> Result<Confirmed, AppError> {
        let Pairing {
            id,
            db,
            data,
            clock,
            expires_at,
        } = self.pairing;
        if !sas_matches {
            db.guarded(admin(CompanionAdmin::Pair, "pairing"), move |guard, tx| {
                guard.authorize(tx, None)?;
                records::reject(tx, &id)?;
                guard.append(tx, AuditOutcome::Rejected, json!({"phase":"sas"}))?;
                Ok(())
            })
            .await?;
            return Err(invalid());
        }
        let key = Secret(kdf::mailbox_auth_key(&self.hash.0));
        drop(self.hash);
        let device_id = B64.encode(keys::random::<16>()?);
        let target = device_id.clone();
        let registration = Registration {
            pairing_id: id.clone(),
            expires_at,
            pubkey: hex::encode(self.peer),
            sign_pub_spki: self.device.sign_pub_spki.clone(),
        };
        db.write(move |conn| {
            let device = ConfirmedDevice {
                id: &target,
                display_name: &self.device.device_name,
                pubkey: &hex::encode(self.peer),
                fingerprint: &hex::encode(Sha256::digest(self.peer)),
                sign_pub_spki: &self.device.sign_pub_spki,
                scopes_json: "[]",
                tier_max: "t1",
                grants_json: "[]",
                allow_task_dispatch: false,
                max_task_budget_tokens: 200_000,
                require_webauthn_t2: true,
            };
            let guard = admin(CompanionAdmin::Pair, &target);
            let mut installed = false;
            let result = records::confirm(conn, &id, &device, clock(), |tx| {
                guard.authorize(tx, None)?;
                keys::install(&keys::mailbox(&data, &target)?, &key)?;
                installed = true;
                guard.append(tx, AuditOutcome::Succeeded, json!({}))?;
                Ok(())
            });
            if installed && result.is_err() {
                purge_mailbox_key(&data, &target);
            }
            result
        })
        .await?;
        Ok(Confirmed {
            device_id,
            transport: self.transport,
            registration,
        })
    }
}
