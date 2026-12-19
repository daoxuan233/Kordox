use arr_ccp::digest::{webauthn_challenge, ChallengeInput};
use arr_kernel_api::{guard::ConfirmCodePair, ActorContext, CompanionFactors, ConfirmGate, Tier};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine as _};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

use super::{
    invalid, keys,
    session::{SessionId, Sessions},
};
use crate::{
    approval::{confirm, params_digest},
    error::{AppError, ErrorCode},
};

const CAPACITY: usize = 4096;
const PER_SESSION: usize = 64;
const PER_DEVICE: usize = 128;
const LIFETIME_MS: i64 = 120_000;
const SWEEP_MS: i64 = 10_000;

#[derive(Default)]
pub(super) struct Table {
    entries: HashMap<String, Ticket>,
    sweep_at: i64,
}

pub(super) struct Ticket {
    session: SessionId,
    device: String,
    request: String,
    expires: i64, // expiresAt is exclusive.
    nonce: String,
    pub challenge: [u8; 32],
    pub code: Option<[u8; 4]>,
}

pub(super) struct Intent<'a> {
    pub method: &'a str,
    pub params: &'a Value,
    pub action: &'a str,
    pub tier: Tier,
    pub gate: &'a ConfirmGate,
}

impl Intent<'_> {
    pub fn audit_meta(&self, ticket: &Ticket, actor: &ActorContext) -> Result<Value, AppError> {
        use arr_kernel_api::companion::PathTag;
        let evidence = actor.webauthn().ok_or_else(invalid)?;
        let path = match actor.session().ok_or_else(invalid)?.path {
            PathTag::Lan => "lan",
            PathTag::Tailnet => "tailnet",
            PathTag::Relay => "relay",
        };
        Ok(json!({
            "confirmDigest": self.gate.digest,
            "paramsDigest": hex::encode(params_digest::params_digest(self.method, self.params)?),
            "challenge": B64.encode(evidence.challenge),
            "credIdSha256": hex::encode(evidence.cred_id_sha256),
            "signCount": evidence.sign_count,
            "path": path,
            "nonceId": hex::encode(Sha256::digest(ticket.nonce.as_bytes())),
        }))
    }

    fn digest(&self, ticket: &Ticket) -> Result<[u8; 32], AppError> {
        webauthn_challenge(&ChallengeInput {
            method: self.method,
            action: self.action,
            tier: match self.tier {
                Tier::T2 => "t2",
                Tier::T3 => "t3",
                _ => return Err(invalid()),
            },
            confirm_digest: &self.gate.digest,
            params_digest: &hex::encode(params_digest::params_digest(self.method, self.params)?),
            nonce: &ticket.nonce,
            device_id: &ticket.device,
            session_id: &ticket.session.hex(),
            request_id: &ticket.request,
        })
        .map_err(|_| invalid())
    }

    pub fn factors(
        &self,
        ticket: &Ticket,
        actor: &ActorContext,
        code: Option<&str>,
    ) -> Result<CompanionFactors, AppError> {
        let expected = self.digest(ticket)?;
        if !actor.webauthn().is_some_and(|e| e.binds(&expected)) {
            return Err(AppError::new(
                ErrorCode::ConfirmationRequired,
                "Intent changed",
            ));
        }
        Ok(CompanionFactors {
            webauthn_challenge: expected,
            confirm_code: ticket.code.and_then(|expected| {
                Some(ConfirmCodePair {
                    expected,
                    provided: code?.as_bytes().try_into().ok()?,
                })
            }),
        })
    }
}

pub(super) fn abbreviated(mut value: Value) -> Result<Value, AppError> {
    let mut full = json!({});
    for key in ["approvedOutOfScopePaths", "paths", "refs"] {
        if let Some(paths) = value
            .get_mut(key)
            .and_then(Value::as_array_mut)
            .filter(|v| v.len() > 50)
        {
            full[key] = json!(paths);
            paths.truncate(50);
        }
    }
    if full != json!({}) {
        value["pathsDigest"] = json!(hex::encode(
            Sha256::new()
                .chain_update(b"kordox.paths.v1\x1f")
                .chain_update(confirm::canonical_json(&full)?)
                .finalize()
        ));
    }
    Ok(value)
}

pub(super) struct IssueRequest<'a> {
    pub rp: &'a str,
    pub intent: Intent<'a>,
    pub summary: Value,
}

impl Table {
    pub fn forget(&mut self, id: SessionId) {
        self.entries.retain(|_, t| t.session != id);
    }
    pub fn retain_live(&mut self, sessions: &Sessions, now: i64) {
        let sweep = now >= self.sweep_at || self.entries.len() >= CAPACITY;
        self.entries
            .retain(|_, t| sessions.contains(t.session) && (!sweep || now < t.expires));
        if sweep {
            self.sweep_at = now.saturating_add(SWEEP_MS);
        }
    }

    pub fn take(
        &mut self,
        id: SessionId,
        device: &str,
        request: &str,
        nonce: &str,
        now: i64,
    ) -> Option<Ticket> {
        self.entries.remove(nonce).filter(|t| {
            t.session == id
                && t.device == device
                && t.request == request
                && now < t.expires
                && now >= t.expires.saturating_sub(LIFETIME_MS)
        })
    }

    pub fn issue(
        &mut self,
        id: SessionId,
        actor: &ActorContext,
        now: i64,
        input: IssueRequest<'_>,
        show: &dyn Fn(&str, &str),
    ) -> Result<Value, AppError> {
        let IssueRequest {
            rp,
            intent,
            summary,
        } = input;
        let device = actor.device_id().ok_or_else(invalid)?.to_owned();
        let request = actor.request_id().ok_or_else(invalid)?.to_owned();
        if rp.trim().is_empty() {
            return Err(AppError::new(
                ErrorCode::ConfigInvalid,
                "Missing WebAuthn RP ID",
            ));
        }
        self.entries
            .retain(|_, t| now < t.expires && (t.session != id || t.request != request));
        if self.entries.len() >= CAPACITY
            || self.entries.values().filter(|t| t.session == id).count() >= PER_SESSION
            || self.entries.values().filter(|t| t.device == device).count() >= PER_DEVICE
        {
            let mut e = AppError::new(ErrorCode::RateLimited, "Challenge limit");
            e.detail = Some(json!({"retryAfterMs":SWEEP_MS}));
            return Err(e);
        }
        let nonce = B64.encode(keys::random::<32>()?);
        let mut ticket = Ticket {
            session: id,
            device,
            request,
            nonce: nonce.clone(),
            expires: now.saturating_add(LIFETIME_MS),
            challenge: [0; 32],
            code: None,
        };
        ticket.challenge = intent.digest(&ticket)?;
        let mut detail = json!({
            "confirm":{"reason":intent.gate.reason,"digest":intent.gate.digest,"summary":abbreviated(summary)?},
            "params":{"digest":hex::encode(params_digest::params_digest(intent.method,intent.params)?),
                "normalized":abbreviated(params_digest::normalize(intent.method,intent.params)?)?},
            "webauthn":{"nonce":nonce,"rpId":rp,"expiresAt":ticket.expires}
        });
        if intent.tier == Tier::T3 {
            let number = loop {
                let n = u16::from_be_bytes(keys::random()?);
                if n < 60_000 {
                    break n % 10_000;
                }
            };
            let code = format!("{number:04}");
            ticket.code = Some(code.as_bytes().try_into().map_err(|_| invalid())?);
            show(&ticket.request, &code);
            detail["confirmCode"] = json!({"length":4});
        }
        self.entries.insert(nonce, ticket);
        Ok(detail)
    }
}
