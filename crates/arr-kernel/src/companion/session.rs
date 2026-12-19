use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
};

use arr_ccp::{
    digest,
    error::SessionExpiredReason,
    frame,
    noise::{self, CcpTransport, SessionResult},
    p256,
    proof::WebAuthnProof,
    webauthn::{verify_assertion, RelyingParty, StoredCredential},
    wire::*,
};
use arr_kernel_api::{
    companion::{PathTag, TransportStatus},
    ActorContext, SessionEvidence, VerifiedCompanion, WebAuthnEvidence,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine as _};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use tokio::sync::watch;

use super::{
    devices::purge_mailbox_key,
    invalid, outbox,
    projects::Bucket,
    relay,
    router::{error, ShutdownGate},
    Clock,
};
use crate::{
    error::{AppError, ErrorCode},
    storage::{
        repo::{
            approval_audit::db_error,
            companion_devices::{self, Device},
            companion_sessions::{self as ledger, CloseReason},
            companion_settings,
        },
        Storage,
    },
};

const IDLE_MS: i64 = 15 * 60_000;
const MAX_AGE_MS: i64 = 12 * 60 * 60_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct SessionId([u8; 16]);

impl SessionId {
    pub fn hex(self) -> String {
        hex::encode(self.0)
    }
}

#[derive(Clone)]
struct Session {
    id: SessionId,
    device_id: String,
    path: PathTag,
    after_seq: u64,
}

struct Live {
    session: Session,
    epoch: i64,
    created_at: i64,
    last_activity: i64,
    last_touch: i64,
    transport: CcpTransport,
    search: Bucket,
    subscription: Option<InboxSubscribeParams>,
}

impl Live {
    fn encrypt(&mut self, plaintext: &[u8]) -> Result<Vec<u8>, AppError> {
        let body = self.transport.encrypt(plaintext).map_err(|_| invalid())?;
        self.rekey();
        frame::encode(frame::FrameKind::NoiseTransport, &body).map_err(|_| invalid())
    }

    fn rekey(&mut self) {
        if self.transport.needs_rekey() {
            self.transport.rekey();
        }
    }
}

pub struct Closing {
    pub id: SessionId,
    pub notification: Option<Vec<u8>>,
    pub close_frame: Vec<u8>,
}

#[derive(Default)]
struct Table {
    live: HashMap<SessionId, Live>,
    closed: Vec<Closing>,
}

impl Table {
    fn close(&mut self, id: SessionId, reason: &str) {
        if let Some(mut entry) = self.live.remove(&id) {
            let event = ServerNotification::SessionClosing {
                jsonrpc: RpcVersion::V2,
                params: SessionClosing {
                    reason: reason.into(),
                },
            };
            let notification = serde_json::to_vec(&event)
                .ok()
                .and_then(|bytes| entry.encrypt(&bytes).ok());
            self.closed.push(Closing {
                id,
                notification,
                close_frame: vec![frame::VERSION, frame::FrameKind::Close as u8],
            });
        }
    }
}

#[derive(Clone, Default)]
pub(super) struct Book(Arc<Mutex<Table>>);

impl Book {
    fn lock(&self) -> MutexGuard<'_, Table> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub(super) fn evict(&self, device: &str) -> usize {
        let mut table = self.lock();
        let ids: Vec<_> = table
            .live
            .iter()
            .filter_map(|(id, s)| (s.session.device_id == device).then_some(*id))
            .collect();
        for id in &ids {
            table.close(*id, "DEVICE_REVOKED");
        }
        ids.len()
    }
}

pub struct Sessions {
    pub(super) gate: Arc<ShutdownGate>,
    pub(super) db: Storage,
    pub(super) data: PathBuf,
    pub(super) clock: Clock,
    pub(super) book: Book,
    pub(super) changes: watch::Sender<i64>,
}

pub(super) struct Admission {
    session: Session,
    device: Device,
    pub scopes: Vec<String>,
    pub now: i64,
}

impl Admission {
    pub fn device_id(&self) -> &str {
        &self.session.device_id
    }
}

fn provisioned(device: Option<Device>) -> Result<Device, AppError> {
    let device = device.ok_or_else(error::unprovisioned)?;
    if let Some(at) = device.revoked_at {
        return Err(error::revoked(at));
    }
    if device.sign_pub_spki.is_none() {
        return Err(error::unprovisioned());
    }
    Ok(device)
}

impl Sessions {
    pub fn new(db: Storage, data: &Path, clock: Clock) -> Self {
        Self {
            gate: Arc::default(),
            db,
            data: data.into(),
            clock,
            book: Book::default(),
            changes: watch::channel(0).0,
        }
    }

    pub fn changes(&self) -> watch::Receiver<i64> {
        self.changes.subscribe()
    }

    pub fn contains(&self, id: SessionId) -> bool {
        self.book.lock().live.contains_key(&id)
    }

    pub fn active_count(&self) -> usize {
        self.book.lock().live.len()
    }

    pub(super) async fn close_app_exit(&mut self) -> Result<(), AppError> {
        let now = (self.clock)();
        let book = self.book.clone();
        let (code, text) = End::AppExit.reason();
        self.db
            .write(move |conn| {
                let tx = conn
                    .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                    .map_err(db_error)?;
                // Include committed opens whose caller was cancelled before publication.
                let devices: HashSet<_> = ledger::list_open(&tx, None)?
                    .into_iter()
                    .map(|row| row.device_id)
                    .collect();
                for device in devices {
                    ledger::close_all_for_device(&tx, &device, code, now)?;
                }
                tx.commit().map_err(db_error)?;
                let mut table = book.lock();
                for id in table.live.keys().copied().collect::<Vec<_>>() {
                    table.close(id, text);
                }
                Ok(())
            })
            .await
    }

    pub fn drain_closures(&mut self) -> Vec<Closing> {
        std::mem::take(&mut self.book.lock().closed)
    }

    /// Consume the proof and its transport together; a claimed ID alone is never sufficient.
    pub async fn open(&mut self, result: SessionResult) -> Result<(SessionId, Vec<u8>), AppError> {
        self.establish(result, || {}).await
    }

    #[doc(hidden)]
    pub async fn open_with_hook(
        &mut self,
        _: arr_kernel_api::TestOnly,
        result: SessionResult,
        after_read: impl FnOnce(),
    ) -> Result<(SessionId, Vec<u8>), AppError> {
        self.establish(result, after_read).await
    }

    async fn establish(
        &mut self,
        result: SessionResult,
        after_read: impl FnOnce(),
    ) -> Result<(SessionId, Vec<u8>), AppError> {
        if self.gate.closed() {
            return Err(invalid());
        }
        let key = hex::encode(result.verified.device_static());
        let (device, epoch) = self
            .db
            .read(move |conn| {
                let tx = conn.unchecked_transaction().map_err(db_error)?;
                let device = provisioned(companion_devices::by_pubkey(&tx, &key)?)?;
                let epoch = companion_settings::get(&tx)?.revocation_epoch;
                tx.commit().map_err(db_error)?;
                Ok((device, epoch))
            })
            .await?;
        if device.id != result.device.device_id {
            return Err(error::unprovisioned());
        }
        after_read();
        let id = SessionId(*result.verified.session_id());
        let (path, label) = match result.verified.path() {
            noise::PathTag::Lan => (PathTag::Lan, "lan"),
            noise::PathTag::Tailnet => (PathTag::Tailnet, "tailnet"),
            noise::PathTag::Relay => (PathTag::Relay, "relay"),
        };
        let now = (self.clock)();
        let device_id = device.id.clone();
        self.db
            .write(move |conn| {
                let tx = conn
                    .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                    .map_err(db_error)?;
                // Close the snapshot-to-publication window, including a queued guard revocation.
                let current = provisioned(companion_devices::by_id(&tx, &device_id)?)?;
                if current.pubkey != device.pubkey {
                    return Err(error::unprovisioned());
                }
                ledger::open(&tx, &id.0, &device_id, label, now)?;
                tx.execute(
                    "UPDATE companion_devices SET last_path=?2,last_seen_at=?3 WHERE id=?1",
                    params![device_id, label, now],
                )
                .map_err(db_error)?;
                tx.commit().map_err(db_error)
            })
            .await?;
        let session = Session {
            id,
            device_id: device.id,
            path,
            after_seq: result.device.after_seq,
        };
        self.book.lock().live.insert(
            id,
            Live {
                session,
                epoch,
                created_at: now,
                last_activity: now,
                last_touch: now,
                transport: result.transport,
                search: Bucket::new(now),
                subscription: None,
            },
        );
        Ok((id, result.reply))
    }

    pub fn decrypt(&mut self, id: SessionId, body: &[u8]) -> Result<Vec<u8>, AppError> {
        let mut table = self.book.lock();
        let live = table.live.get_mut(&id).ok_or_else(error::unprovisioned)?;
        let bytes = live.transport.decrypt(body).map_err(|_| invalid())?;
        live.rekey();
        Ok(bytes)
    }

    pub fn encrypt(&mut self, id: SessionId, bytes: &[u8]) -> Result<Vec<u8>, AppError> {
        self.book
            .lock()
            .live
            .get_mut(&id)
            .ok_or_else(error::unprovisioned)?
            .encrypt(bytes)
    }

    pub(super) fn search_token(&mut self, id: SessionId, now: i64) -> Result<(), AppError> {
        self.book
            .lock()
            .live
            .get_mut(&id)
            .ok_or_else(error::unprovisioned)?
            .search
            .take(now)
    }

    pub(super) fn subscribe(
        &mut self,
        id: SessionId,
        request: InboxSubscribeParams,
    ) -> Result<(), AppError> {
        let mut table = self.book.lock();
        let live = table.live.get_mut(&id).ok_or_else(error::unprovisioned)?;
        live.subscription = Some(request);
        Ok(())
    }

    /// Recheck revocation and the current project scope even for server-initiated pages.
    pub async fn poll(&mut self, id: SessionId) -> Result<outbox::Page, AppError> {
        let mut admission = self.admit(id, false).await?;
        let mut params = self
            .book
            .lock()
            .live
            .get(&id)
            .and_then(|s| s.subscription.clone())
            .ok_or_else(invalid)?;
        if let Some(filter) = &params.project_ids {
            admission.scopes.retain(|p| filter.contains(p));
        }
        let page = self
            .db
            .read(move |conn| {
                let tx = conn.unchecked_transaction().map_err(db_error)?;
                outbox::stream(&tx, &admission.scopes, params.after_seq)
            })
            .await?;
        params.after_seq = page.after_seq;
        self.subscribe(id, params)?;
        Ok(page)
    }

    pub async fn ack(&mut self, id: SessionId, seq: u64) -> Result<(), AppError> {
        let admission = self.admit(id, true).await?;
        outbox::ack(&self.db, admission.device_id(), seq).await
    }

    pub async fn rekey_device(&mut self, device: &str) -> Result<(), AppError> {
        let ids: Vec<_> = self
            .book
            .lock()
            .live
            .iter()
            .filter_map(|(id, s)| (s.session.device_id == device).then_some(*id))
            .collect();
        for id in ids {
            self.close(id, End::Rekey).await?;
        }
        Ok(())
    }

    pub async fn close(&mut self, id: SessionId, reason: End) -> Result<(), AppError> {
        let (code, text) = if self.gate.closed() {
            End::AppExit.reason()
        } else {
            reason.reason()
        };
        self.finish(id, code, text).await
    }

    async fn finish(
        &mut self,
        id: SessionId,
        code: CloseReason,
        text: &str,
    ) -> Result<(), AppError> {
        self.book.lock().close(id, text);
        let now = (self.clock)();
        self.db
            .write(move |conn| ledger::close(conn, &id.0, code, now).map(|_| ()))
            .await
    }

    async fn closed_error(&self, id: SessionId) -> Result<Admission, AppError> {
        self.db
            .read(move |conn| {
                let at: Option<i64> = conn
                    .query_row(
                        "SELECT d.revoked_at FROM companion_sessions s
                 JOIN companion_devices d ON d.id=s.device_id
                 WHERE s.id=?1 AND d.revoked_at IS NOT NULL",
                        [id.hex()],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(db_error)?;
                Err(at.map(error::revoked).unwrap_or_else(error::unprovisioned))
            })
            .await
    }

    // Capture affected IDs under the table lock, never holding it across an await.
    pub(super) async fn admit(
        &mut self,
        id: SessionId,
        activity: bool,
    ) -> Result<Admission, AppError> {
        let info = {
            let table = self.book.lock();
            table.live.get(&id).map(|s| (s.session.clone(), s.epoch))
        };
        let Some((session, epoch)) = info else {
            return self.closed_error(id).await;
        };
        let book = self.book.clone();
        let target = session.device_id.clone();
        let (device, current, revoked) = self
            .db
            .read(move |conn| {
                let tx = conn.unchecked_transaction().map_err(db_error)?;
                let device = companion_devices::by_id(&tx, &target)?;
                let current = companion_settings::get(&tx)?.revocation_epoch;
                let mut revoked = HashSet::new();
                if device.as_ref().is_none_or(|d| d.revoked_at.is_some()) {
                    revoked.insert(target.clone());
                }
                if current != epoch {
                    let others: HashSet<_> = book
                        .lock()
                        .live
                        .values()
                        .map(|s| s.session.device_id.clone())
                        .collect();
                    for other in others {
                        if other != target
                            && companion_devices::by_id(&tx, &other)?
                                .is_none_or(|d| d.revoked_at.is_some())
                        {
                            revoked.insert(other);
                        }
                    }
                }
                tx.commit().map_err(db_error)?;
                Ok((device, current, revoked))
            })
            .await?;

        let now = (self.clock)();
        for device_id in &revoked {
            self.book.evict(device_id);
            purge_mailbox_key(&self.data, device_id);
        }
        if current != epoch || !revoked.is_empty() {
            self.changes.send_replace(current);
            let data = self.data.clone();
            self.db
                .write(move |conn| {
                    for device_id in revoked {
                        ledger::close_all_for_device(conn, &device_id, CloseReason::Revoked, now)?;
                    }
                    relay::reconcile(conn, &data, None)?;
                    Ok(())
                })
                .await?;
            for live in self.book.lock().live.values_mut() {
                live.epoch = current;
            }
        }
        let device = provisioned(device)?;
        let (expired, touch) = {
            let mut table = self.book.lock();
            let s = table.live.get_mut(&id).ok_or_else(error::unprovisioned)?;
            let expired = if now.saturating_sub(s.created_at) >= MAX_AGE_MS {
                Some((CloseReason::MaxAge, SessionExpiredReason::MaxAge))
            } else if now.saturating_sub(s.last_activity) >= IDLE_MS {
                Some((CloseReason::Idle, SessionExpiredReason::Idle))
            } else {
                None
            };
            let touch = activity && now.saturating_sub(s.last_touch) >= 60_000;
            if expired.is_none() && activity {
                s.last_activity = now.max(s.last_activity);
                if touch {
                    s.last_touch = now;
                }
            }
            (expired, touch)
        };
        if let Some((close, reason)) = expired {
            self.finish(id, close, "SESSION_EXPIRED").await?;
            return Err(error::expired(reason));
        }
        if touch {
            self.db
                .write(move |conn| ledger::touch(conn, &id.0, now))
                .await?;
        }
        let scopes = serde_json::from_str(&device.scopes_json).map_err(|_| error::outside())?;
        Ok(Admission {
            session,
            device,
            scopes,
            now,
        })
    }
}

pub enum End {
    Client,
    AppExit,
    PathSwitch,
    Protocol,
    Rekey,
}

impl End {
    fn reason(self) -> (CloseReason, &'static str) {
        match self {
            End::Client => (CloseReason::ClientClose, "client_close"),
            End::AppExit => (CloseReason::AppExit, "app_exit"),
            End::PathSwitch => (CloseReason::PathSwitch, "path_switch"),
            End::Protocol => (CloseReason::ProtocolError, "protocol_error"),
            End::Rekey => (CloseReason::Rekey, "rekey"),
        }
    }
}

pub(super) async fn hello(
    db: &Storage,
    admission: &Admission,
    request: CompanionHelloParams,
) -> Result<CompanionHelloResult, AppError> {
    let d = &admission.device;
    let after = request.after_seq.unwrap_or(admission.session.after_seq);
    let (max_seq, gap, relay) = db
        .read(move |conn| {
            let (last, gap) = outbox::bounds(conn, after)?;
            Ok((last, gap, companion_settings::get(conn)?.relay_enabled))
        })
        .await?;
    Ok(CompanionHelloResult {
        session_id: admission.session.id.hex(),
        server_time: admission.now,
        max_seq,
        gap,
        device: CompanionDevice {
            display_name: d.display_name.clone(),
            tier_max: serde_json::from_value(json!(d.tier_max)).map_err(|_| invalid())?,
            scopes: admission.scopes.clone(),
            allow_task_dispatch: d.allow_task_dispatch,
            max_task_budget_tokens: d.max_task_budget_tokens,
            grants: serde_json::from_str(&d.grants_json).map_err(|_| invalid())?,
            webauthn_registered: d.webauthn_registered_at.is_some()
                && d.webauthn_cred.is_some()
                && d.webauthn_pub_spki.is_some()
                && d.webauthn_alg == Some(-7),
            require_webauthn_t2: d.require_webauthn_t2,
        },
        features: CompanionFeatures {
            relay,
            k1: false,
            k2: false,
        },
        limits: [("maxResponseBytes".into(), MAX_RESPONSE_BYTES as u32)].into(),
    })
}

pub struct Routes {
    pub status: TransportStatus,
    pub direct_host: Option<String>,
    pub tailnet_wss: Option<String>,
}

pub(super) async fn paths(
    db: &Storage,
    routes: &Routes,
    admission: &Admission,
) -> Result<CompanionPathsResult, AppError> {
    let device = admission.device_id().to_owned();
    let settings = db
        .read(move |conn| {
            let settings = companion_settings::get(conn)?;
            let mailbox: Option<String> = conn
                .query_row(
                    "SELECT id FROM companion_pairings WHERE device_id=?1 AND state='confirmed'",
                    [device],
                    |r| r.get(0),
                )
                .optional()
                .map_err(db_error)?;
            Ok((settings, mailbox))
        })
        .await?;
    let (cfg, mailbox) = settings;
    let mut candidates = Vec::new();
    if let (Some(port), Some(fp), Some(host)) = (
        routes.status.udp_port,
        routes.status.dtls_fp,
        &routes.direct_host,
    ) {
        candidates.push(PathCandidate {
            proto: "webrtc".into(),
            url: format!("webrtc://{host}:{port}#{}", hex::encode(fp)),
        });
    }
    if let Some(url) = routes
        .tailnet_wss
        .as_ref()
        .filter(|u| u.starts_with("wss://"))
    {
        candidates.push(PathCandidate {
            proto: "wss".into(),
            url: url.clone(),
        });
    }
    if let (true, Some(url), Some(mailbox)) = (cfg.relay_enabled, cfg.relay_url, mailbox) {
        candidates.push(PathCandidate {
            proto: "wss".into(),
            url: format!("{}/v1/mailbox/{mailbox}", url.trim_end_matches('/')),
        });
    }
    Ok(CompanionPathsResult { candidates })
}

pub struct RpConfig {
    pub rp_id: String,
    pub allowed_origins: Vec<String>,
}

struct VerifiedRequest {
    request_id: String,
    sig: String,
    proof: Option<WebAuthnProof>,
}

fn actor_for(session: &Session, req: &VerifiedRequest) -> ActorContext {
    ActorContext::from_verified_companion(VerifiedCompanion {
        device_id: session.device_id.clone(),
        session: SessionEvidence {
            session_id: session.id.0,
            path: session.path,
        },
        request_id: req.request_id.clone(),
        sig: req.sig.clone(),
        webauthn: req.proof.as_ref().map(|proof| WebAuthnEvidence {
            challenge: *proof.challenge(),
            cred_id_sha256: *proof.cred_id_sha256(),
            sign_count: proof.sign_count(),
        }),
    })
}

impl Admission {
    fn verify(
        &self,
        method: &str,
        params_without_auth: &Value,
        auth: &AuthEnvelope,
        rp: &RpConfig,
        expected: Option<&[u8; 32]>,
    ) -> Result<VerifiedRequest, AppError> {
        let bad = || AppError::new(ErrorCode::SignatureInvalid, "Invalid request signature");
        if auth.ts.abs_diff(self.now) > 120_000 {
            return Err(AppError::new(ErrorCode::RequestExpired, "Request expired"));
        }
        let msg = digest::request_message(
            method,
            params_without_auth,
            &auth.request_id,
            &self.session.id.0,
            self.device_id(),
            auth.ts,
        )
        .map_err(|_| bad())?;
        let decode = |s: &str| B64.decode(s).map_err(|_| bad());
        let key = self
            .device
            .sign_pub_spki
            .as_deref()
            .ok_or_else(error::unprovisioned)?;
        p256::verify_request_sig(&decode(key)?, &msg, &decode(&auth.sig)?).map_err(|_| bad())?;
        let proof = match (&auth.webauthn, expected) {
            (None, None) => None,
            (Some(assertion), Some(challenge)) => {
                let credential = self.device.webauthn_cred.as_deref().ok_or_else(bad)?;
                let spki = self.device.webauthn_pub_spki.as_deref().ok_or_else(bad)?;
                if self.device.webauthn_alg != Some(-7) {
                    return Err(bad());
                }
                Some(
                    verify_assertion(
                        assertion,
                        &RelyingParty {
                            rp_id: &rp.rp_id,
                            allowed_origins: &rp.allowed_origins,
                        },
                        challenge,
                        &StoredCredential {
                            cred_id: &decode(credential)?,
                            spki: &decode(spki)?,
                        },
                    )
                    .map_err(|_| bad())?,
                )
            }
            _ => return Err(bad()),
        };
        Ok(VerifiedRequest {
            request_id: auth.request_id.clone(),
            sig: auth.sig.clone(),
            proof,
        })
    }

    #[allow(dead_code, reason = "T1+ dispatch begins in M2-B06")]
    pub(super) fn authenticate(
        &self,
        request: &JsonRpcRequest,
        rp: &RpConfig,
        expected: Option<&[u8; 32]>,
    ) -> Result<ActorContext, AppError> {
        let mut params = request.params.clone().ok_or_else(invalid)?;
        let auth = serde_json::from_value(params.remove("auth").ok_or_else(invalid)?)
            .map_err(|_| invalid())?;
        let req = self.verify(&request.method, &Value::Object(params), &auth, rp, expected)?;
        Ok(actor_for(&self.session, &req))
    }
}

#[cfg(test)]
pub(super) mod seal;

#[cfg(test)]
mod tests {
    use super::*;
    use arr_kernel_api::{ActorKind, Channel};
    use sha2::{Digest, Sha256};

    #[test]
    fn actor_is_independent_of_untrusted_params() -> Result<(), Box<dyn std::error::Error>> {
        let vectors: Value =
            serde_json::from_str(include_str!("../../../arr-ccp/vectors/request-sig.json"))?;
        let assertions: Value =
            serde_json::from_str(include_str!("../../../arr-ccp/vectors/webauthn.json"))?;
        let v = &vectors[0];
        let a = &assertions[0];
        let text = |field: &str| a[field].as_str().unwrap_or_default().to_owned();
        let rp = RpConfig {
            rp_id: text("rp_id"),
            allowed_origins: serde_json::from_value(a["allowed_origins"].clone())?,
        };
        let challenge: [u8; 32] = hex::decode(text("expected_challenge_hex"))?
            .try_into()
            .map_err(|_| "invalid challenge")?;
        let auth: AuthEnvelope = serde_json::from_value(json!({
            "requestId":v["request_id"], "sig":v["sig_b64url"], "ts":v["ts"],
            "webauthn":{
                "credId":a["presented_id_b64url"], "nonce":"vector",
                "clientDataJSON":a["client_data_json_b64url"],
                "authenticatorData":a["authenticator_data_b64url"],
                "signature":a["signature_b64url"]
            }
        }))?;
        let conn = rusqlite::Connection::open_in_memory()?;
        conn.execute_batch(
            "CREATE TABLE companion_devices AS SELECT 'demo-phone-1' id,'demo-phone-1' display_name,
            '' pubkey,'' fingerprint,'[]' scopes_json,'t2' tier_max,'[]' grants_json,
            0 allow_task_dispatch,0 max_task_budget_tokens,1 require_webauthn_t2,
            '' webauthn_cred,1 created_at,NULL last_seen_at,NULL revoked_at,'' sign_pub_spki,
            '' webauthn_pub_spki,-7 webauthn_alg,0 webauthn_sign_count,1 webauthn_registered_at,
            NULL revoke_reason,NULL last_path,0 last_acked_seq;",
        )?;
        let mut device =
            companion_devices::by_id(&conn, "demo-phone-1")?.ok_or("missing device")?;
        device.sign_pub_spki = Some(serde_json::from_value(v["spki_b64url"].clone())?);
        device.webauthn_cred = Some(text("credential_id_b64url"));
        device.webauthn_pub_spki = Some(text("credential_spki"));
        let mut admission = Admission {
            session: Session {
                id: SessionId([0xab; 16]),
                device_id: device.id.clone(),
                path: PathTag::Relay,
                after_seq: 0,
            },
            device,
            scopes: vec![],
            now: auth.ts + 120_000,
        };
        let mut params = v["params"].clone();
        let verified = admission.verify("run.stop", &params, &auth, &rp, Some(&challenge))?;
        let actor = actor_for(&admission.session, &verified);
        assert_eq!(actor.kind(), ActorKind::User);
        assert_eq!(actor.channel(), Channel::CompanionRelay);
        assert_eq!(actor.device_id(), Some("demo-phone-1"));
        assert_eq!(actor.request_id(), v["request_id"].as_str());
        assert_eq!(actor.sig(), v["sig_b64url"].as_str());
        assert_eq!(
            actor.session(),
            Some(&SessionEvidence {
                session_id: [0xab; 16],
                path: PathTag::Relay
            })
        );
        assert_eq!(
            actor.webauthn(),
            Some(&WebAuthnEvidence {
                cred_id_sha256: Sha256::digest(B64.decode(text("credential_id_b64url"))?).into(),
                sign_count: 0x01020304,
                challenge,
            })
        );
        params["auth"] = serde_json::to_value(&auth)?;
        let mut req = JsonRpcRequest {
            jsonrpc: RpcVersion::V2,
            method: "run.stop".into(),
            id: "rpc".into(),
            params: params.as_object().cloned(),
        };
        assert_eq!(admission.authenticate(&req, &rp, Some(&challenge))?, actor);
        for key in [
            "deviceId",
            "channel",
            "path",
            "requestId",
            "sig",
            "webauthn",
            "sessionId",
        ] {
            req.params
                .as_mut()
                .ok_or("missing params")?
                .insert(key.into(), json!("forged"));
            assert_eq!(actor_for(&admission.session, &verified), actor);
            assert!(
                matches!(admission.authenticate(&req, &rp, Some(&challenge)),
                Err(e) if e.code == ErrorCode::SignatureInvalid)
            );
        }
        for skew in [-120_001, 120_001] {
            admission.now = auth.ts + skew;
            assert!(
                matches!(admission.verify("run.stop", &v["params"], &auth, &rp, Some(&challenge)),
                Err(e) if e.code == ErrorCode::RequestExpired)
            );
        }
        admission.now = auth.ts;
        assert!(admission
            .verify("run.stop", &v["params"], &auth, &rp, Some(&[0; 32]))
            .is_err());
        Ok(())
    }
}
