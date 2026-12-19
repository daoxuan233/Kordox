use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, OnceLock,
    },
};

use arr_ccp::{
    frame::{self, FrameKind},
    noise::SessionResponder,
};
use arr_kernel_api::companion::{CompanionTransport, FrameSink, PathTag, PipeId};
use tokio::sync::{Mutex, RwLock, RwLockReadGuard};

use super::{
    invalid, noise_path, pairing,
    router::{CcpRouter, ShutdownGate},
    session::{End, SessionId},
};
use crate::{error::AppError, storage::repo::approval_audit::db_error};

#[derive(Clone, Copy)]
enum State {
    Opening(PathTag, [u8; 32], [u8; 32]),
    Pairing,
    Open(SessionId),
}

enum PairingSlot {
    Pending(pairing::Pending),
    Responded(PipeId, Arc<Lane>, String, pairing::Responded),
    Handshaken(PipeId, Arc<Lane>, pairing::Handshaken),
}

impl PairingSlot {
    fn record(&self) -> &pairing::Pairing {
        match self {
            Self::Pending(p) => &p.pairing,
            Self::Responded(.., p) => &p.pairing,
            Self::Handshaken(.., p) => &p.pairing,
        }
    }

    fn id(&self) -> &str {
        match self {
            Self::Pending(p) => p.id(),
            Self::Responded(_, _, id, _) => id,
            Self::Handshaken(.., p) => p.id(),
        }
    }

    fn pipe(&self) -> Option<(PipeId, &Arc<Lane>)> {
        match self {
            Self::Pending(_) => None,
            Self::Responded(pipe, lane, ..) | Self::Handshaken(pipe, lane, _) => {
                Some((*pipe, lane))
            }
        }
    }
}

#[derive(Default)]
struct Lane {
    incoming: Mutex<()>,
    outgoing: Mutex<()>,
}

#[derive(Default)]
struct Pipes {
    pipes: HashMap<PipeId, (Arc<Lane>, State)>,
    by_session: HashMap<SessionId, PipeId>,
}

pub struct CompanionSink {
    transport: Arc<dyn CompanionTransport>,
    router: Arc<Mutex<CcpRouter>>,
    index: Mutex<Pipes>,
    pairing: Mutex<Option<PairingSlot>>,
    gate: OnceLock<Arc<ShutdownGate>>,
    closing: AtomicBool,
    in_flight: RwLock<()>,
}

impl CompanionSink {
    #[doc(hidden)]
    pub async fn session_for_test(
        &self,
        _: arr_kernel_api::TestOnly,
        pipe: PipeId,
    ) -> Option<SessionId> {
        match self.index.lock().await.pipes.get(&pipe)?.1 {
            State::Open(id) => Some(id),
            State::Opening(..) | State::Pairing => None,
        }
    }

    /// Attach to an existing shared router without acquiring its lock.
    pub fn new(router: Arc<Mutex<CcpRouter>>, transport: Arc<dyn CompanionTransport>) -> Self {
        Self {
            router,
            transport,
            index: Mutex::default(),
            pairing: Mutex::default(),
            gate: OnceLock::new(),
            closing: AtomicBool::new(false),
            in_flight: RwLock::default(),
        }
    }

    /// Install the shared gate before publishing either half of a new assembly.
    pub fn assemble(
        router: CcpRouter,
        transport: Arc<dyn CompanionTransport>,
    ) -> (Self, Arc<Mutex<CcpRouter>>) {
        let gate = router.gate();
        let router = Arc::new(Mutex::new(router));
        let mut sink = Self::new(router.clone(), transport);
        sink.gate = OnceLock::from(gate);
        (sink, router)
    }

    async fn shared_gate(&self) -> &ShutdownGate {
        let gate = match self.gate.get() {
            Some(gate) => gate,
            None => {
                let gate = self.router.lock().await.gate();
                self.gate.get_or_init(|| gate)
            }
        };
        if self.closing.load(Ordering::Acquire) {
            gate.close();
        }
        gate
    }

    pub fn close_gate(&self) {
        self.closing.store(true, Ordering::Release);
        if let Some(gate) = self.gate.get() {
            gate.close();
        }
    }

    pub fn gate_closed(&self) -> bool {
        self.closing.load(Ordering::Acquire) || self.gate.get().is_some_and(|gate| gate.closed())
    }

    pub fn route_calls(&self) -> u64 {
        self.gate.get().map_or(0, |gate| gate.calls())
    }

    pub async fn active_count(&self) -> usize {
        self.router.lock().await.sessions().active_count()
    }

    // Only the final drain takes the write lock. No admission ever queues behind it.
    fn enter(&self) -> Option<RwLockReadGuard<'_, ()>> {
        let permit = self.in_flight.try_read().ok()?;
        (!self.gate_closed()).then_some(permit)
    }

    pub async fn drain_and_close_app_exit(&self) -> Result<(), AppError> {
        self.close_gate();
        let _drained = self.in_flight.write().await;
        self.shared_gate().await;
        let closed = self.router.lock().await.sessions().close_app_exit().await;
        self.deliver_closures().await;
        *self.index.lock().await = Pipes::default();
        let slot = self.pairing.lock().await.take();
        let abandoned = match slot {
            Some(slot) => slot.record().clone().abandon().await,
            None => Ok(()),
        };
        match (closed, abandoned) {
            (Err(mut close), Err(pairing)) => {
                close.detail = Some(serde_json::json!({
                    "closeSessions": close.code,
                    "abandonPairing": pairing.code,
                }));
                Err(close)
            }
            (Err(error), _) | (_, Err(error)) => Err(error),
            _ => Ok(()),
        }
    }

    pub async fn register_pairing(&self, pending: pairing::Pending) -> Result<(), AppError> {
        let Some(_permit) = self.enter() else {
            pending.pairing.abandon().await?;
            return Err(invalid());
        };
        let mut slot = self.pairing.lock().await;
        if pending.pairing.expired() || slot.as_ref().is_some_and(|s| !s.record().expired()) {
            drop(slot);
            pending.pairing.abandon().await?;
            return Err(invalid());
        }
        let old = slot.replace(PairingSlot::Pending(pending));
        drop(slot);
        if let Some((pipe, lane)) = old.as_ref().and_then(PairingSlot::pipe) {
            // begin() already expired the old durable slot.
            self.end(pipe, lane, End::Protocol).await;
        }
        Ok(())
    }

    pub async fn pairing_sas(&self, id: &str) -> Option<String> {
        let _permit = self.enter()?;
        match self.pairing.lock().await.as_ref()? {
            PairingSlot::Handshaken(.., p) if p.id() == id && !p.pairing.expired() => Some(p.sas()),
            _ => None,
        }
    }

    pub async fn confirm_pairing(
        &self,
        id: &str,
        sas_matches: bool,
    ) -> Result<pairing::Confirmed, AppError> {
        let _permit = self.enter().ok_or_else(invalid)?;
        let mut slot = self.pairing.lock().await;
        let Some(PairingSlot::Handshaken(pipe, lane, p)) =
            slot.take_if(|s| matches!(s, PairingSlot::Handshaken(.., p) if p.id() == id))
        else {
            return Err(invalid());
        };
        drop(slot);
        let result = if p.pairing.expired() {
            p.pairing.abandon().await.and(Err(invalid()))
        } else {
            p.confirm(sas_matches).await
        };
        let result = match result {
            Ok(mut confirmed) => {
                let bytes = serde_json::json!({"deviceId": confirmed.device_id}).to_string();
                let sent = async {
                    let _send = lane.outgoing.lock().await;
                    let body = confirmed
                        .transport
                        .encrypt(bytes.as_bytes())
                        .map_err(|_| invalid())?;
                    let frame =
                        frame::encode(FrameKind::NoiseTransport, &body).map_err(|_| invalid())?;
                    self.transport
                        .send(pipe, frame)
                        .await
                        .map_err(|_| invalid())
                }
                .await;
                if sent.is_ok() {
                    self.router
                        .lock()
                        .await
                        .allow_registration(&confirmed, None);
                }
                sent.map(|()| confirmed)
            }
            Err(error) => Err(error),
        };
        self.end(pipe, &lane, End::Protocol).await;
        result
    }

    /// Cancel the matching live QR offer without waiting for its expiry.
    pub async fn cancel_pairing_by_id(&self, id: &str) -> Result<(), AppError> {
        let _permit = self.enter().ok_or_else(invalid)?;
        let slot = self.pairing.lock().await.take_if(|s| s.id() == id);
        let Some(slot) = slot else {
            return Ok(());
        };
        let result = slot.record().clone().abandon().await;
        if let Some((pipe, lane)) = slot.pipe() {
            self.end(pipe, lane, End::Protocol).await;
        }
        result
    }

    async fn cancel_pairing(&self, lane: &Arc<Lane>) {
        let mut slot = self.pairing.lock().await;
        if let Some(old) = slot.take_if(|s| {
            s.pipe()
                .is_some_and(|(_, current)| Arc::ptr_eq(current, lane))
        }) {
            let _ = old.record().clone().abandon().await;
        }
    }

    // Hold only this pipe's outgoing lane from Noise encryption through transport send.
    async fn send(
        &self,
        pipe: PipeId,
        id: SessionId,
        lane: &Lane,
        bytes: &[u8],
    ) -> Result<(), AppError> {
        let _send = lane.outgoing.lock().await;
        let frame = self.router.lock().await.sessions().encrypt(id, bytes)?;
        self.transport
            .send(pipe, frame)
            .await
            .map_err(|_| invalid())
    }

    pub async fn push_to_session(&self, id: SessionId, payload: &[u8]) -> Result<(), AppError> {
        let _permit = self.enter().ok_or_else(invalid)?;
        self.push_permitted(id, payload).await
    }

    /// Deliver available outbox notifications to subscribed sessions.
    pub async fn deliver_outbox(&self) -> Result<(), AppError> {
        let _permit = self.enter().ok_or_else(invalid)?;
        let sessions: Vec<_> = {
            let index = self.index.lock().await;
            index.by_session.keys().copied().collect()
        };
        for session in sessions {
            if self.gate_closed() {
                break;
            }
            let page = self.router.lock().await.sessions().poll(session).await;
            let Ok(page) = page else { continue };
            for notification in page.events {
                let Ok(bytes) = serde_json::to_vec(&notification) else {
                    break;
                };
                if self.push_permitted(session, &bytes).await.is_err() {
                    break;
                }
            }
        }
        Ok(())
    }

    async fn push_permitted(&self, id: SessionId, payload: &[u8]) -> Result<(), AppError> {
        let (pipe, lane) = {
            let index = self.index.lock().await;
            let pipe = *index.by_session.get(&id).ok_or_else(invalid)?;
            (pipe, index.pipes.get(&pipe).ok_or_else(invalid)?.0.clone())
        };
        let result = async {
            self.router.lock().await.sessions().admit(id, false).await?;
            self.send(pipe, id, &lane, payload).await
        }
        .await;
        if result.is_err() {
            self.end(pipe, &lane, End::Protocol).await;
        }
        // The caller already holds the in-flight permit.
        if !self.gate_closed() {
            self.deliver_closures().await;
        }
        result
    }

    pub async fn flush_closures(&self) {
        if let Some(_permit) = self.enter() {
            self.deliver_closures().await;
        }
    }

    async fn deliver_closures(&self) {
        let closed = {
            let mut router = self.router.lock().await;
            let closed = router.sessions().drain_closures();
            for c in &closed {
                router.forget(c.id);
            }
            closed
        };
        for c in closed {
            let (pipe, lane) = {
                let mut index = self.index.lock().await;
                let Some(pipe) = index.by_session.remove(&c.id) else {
                    continue;
                };
                let Some((lane, _)) = index.pipes.remove(&pipe) else {
                    continue;
                };
                (pipe, lane)
            };
            let _send = lane.outgoing.lock().await;
            if let Some(notification) = c.notification {
                let _ = self.transport.send(pipe, notification).await;
            }
            let _ = self.transport.send(pipe, c.close_frame).await;
            if !self.gate_closed() {
                self.transport.close(pipe).await;
            }
        }
    }

    async fn end(&self, pipe: PipeId, lane: &Arc<Lane>, reason: End) {
        let open = {
            let mut index = self.index.lock().await;
            match index.pipes.get(&pipe) {
                Some((current, state)) if Arc::ptr_eq(current, lane) => match *state {
                    State::Open(id) => Some(id),
                    State::Opening(..) | State::Pairing => {
                        index.pipes.remove(&pipe);
                        None
                    }
                },
                _ => return,
            }
        };
        if let Some(id) = open {
            let mut router = self.router.lock().await;
            if !self.gate_closed() && router.sessions().contains(id) {
                let _ = router.sessions().close(id, reason).await;
            }
        } else {
            self.cancel_pairing(lane).await;
            self.transport.close(pipe).await;
        }
    }

    async fn pair_first(
        &self,
        pipe: PipeId,
        lane: &Arc<Lane>,
        body: &[u8],
    ) -> Result<(), AppError> {
        let mut slot = self.pairing.lock().await;
        let mut index = self.index.lock().await;
        let (_, state) = index
            .pipes
            .get_mut(&pipe)
            .filter(|(current, _)| Arc::ptr_eq(current, lane))
            .ok_or_else(invalid)?;
        let Some(PairingSlot::Pending(pending)) =
            slot.take_if(|s| matches!(s, PairingSlot::Pending(_)))
        else {
            return Err(invalid());
        };
        let record = pending.pairing.clone();
        let id = pending.id().to_owned();
        let Ok((reply, responded)) = pending.respond(body) else {
            drop(index);
            record.abandon().await?;
            return Err(invalid());
        };
        *state = State::Pairing;
        *slot = Some(PairingSlot::Responded(pipe, lane.clone(), id, responded));
        drop(index);
        drop(slot);
        let frame = frame::encode(FrameKind::NoiseHandshake, &reply).map_err(|_| invalid())?;
        self.transport
            .send(pipe, frame)
            .await
            .map_err(|_| invalid())
    }

    async fn pair_final(
        &self,
        pipe: PipeId,
        lane: &Arc<Lane>,
        body: &[u8],
    ) -> Result<(), AppError> {
        let mut slot = self.pairing.lock().await;
        let Some(PairingSlot::Responded(.., responded)) = slot.take_if(
            |s| matches!(s, PairingSlot::Responded(_, current, ..) if Arc::ptr_eq(current, lane)),
        ) else {
            return Err(invalid());
        };
        let record = responded.pairing.clone();
        match responded.finish(body).await {
            Ok(p) => {
                *slot = Some(PairingSlot::Handshaken(pipe, lane.clone(), p));
                Ok(())
            }
            Err(error) => {
                record.abandon().await?;
                Err(error)
            }
        }
    }

    async fn receive(&self, pipe: PipeId, lane: &Arc<Lane>, bytes: &[u8]) -> Result<(), AppError> {
        let state = self
            .index
            .lock()
            .await
            .pipes
            .get(&pipe)
            .filter(|(current, _)| Arc::ptr_eq(current, lane))
            .map(|(_, s)| *s)
            .ok_or_else(invalid)?;
        let (kind, body) = self.router.lock().await.decode_frame(bytes)?;
        if self.gate_closed() {
            return Ok(());
        }
        match (state, kind) {
            // XXpsk3 flight 1 is exactly e + an empty authenticated payload.
            // IK also carries an encrypted static key; never downgrade a failed IK.
            (State::Opening(..), FrameKind::NoiseHandshake) if body.len() == 32 + 16 => {
                self.pair_first(pipe, lane, body).await
            }
            (State::Pairing, FrameKind::NoiseHandshake) => self.pair_final(pipe, lane, body).await,
            (State::Opening(path, local, remote), FrameKind::NoiseHandshake) => {
                let (db, data) = {
                    let mut router = self.router.lock().await;
                    let sessions = router.sessions();
                    (sessions.db.clone(), sessions.data.clone())
                };
                let key = pairing::gateway_key(&data)?;
                // IK hides the peer identity. Don't block other sessions on candidate lookup or DH.
                let ids = db
                    .read(|c| {
                        let mut stmt = c
                            .prepare(
                                "SELECT id FROM companion_devices
                        WHERE revoked_at IS NULL AND sign_pub_spki IS NOT NULL",
                            )
                            .map_err(db_error)?;
                        let rows = stmt
                            .query_map([], |r| r.get::<_, String>(0))
                            .map_err(db_error)?;
                        rows.collect::<Result<Vec<_>, _>>().map_err(db_error)
                    })
                    .await?;
                let proof = ids
                    .iter()
                    .find_map(|device| {
                        SessionResponder::new(&key, device, noise_path(path), &remote, &local)
                            .ok()?
                            .respond(body)
                            .ok()
                    })
                    .ok_or_else(invalid)?;
                let _send = lane.outgoing.lock().await;
                let reply = {
                    let mut router = self.router.lock().await;
                    let (id, reply) = router.sessions().open(proof).await?;
                    let mut index = self.index.lock().await;
                    if let Some((_, state)) = index
                        .pipes
                        .get_mut(&pipe)
                        .filter(|(current, _)| Arc::ptr_eq(current, lane))
                    {
                        *state = State::Open(id);
                        index.by_session.insert(id, pipe);
                    } else {
                        drop(index);
                        router.sessions().close(id, End::Client).await?;
                        return Err(invalid());
                    }
                    frame::encode(FrameKind::NoiseHandshake, &reply).map_err(|_| invalid())?
                };
                self.transport
                    .send(pipe, reply)
                    .await
                    .map_err(|_| invalid())
            }
            (State::Open(id), FrameKind::NoiseTransport) => {
                let plain = self.router.lock().await.sessions().decrypt(id, body)?;
                let gate = self.shared_gate().await;
                let response = CcpRouter::handle_shared(&self.router, gate, id, &plain).await;
                self.send(pipe, id, lane, &response).await
            }
            (State::Open(_), FrameKind::Close) => {
                self.end(pipe, lane, End::Client).await;
                Ok(())
            }
            _ => Err(invalid()),
        }
    }
}

#[async_trait::async_trait]
impl FrameSink for CompanionSink {
    async fn on_open(
        &self,
        pipe: PipeId,
        path: PathTag,
        local: Option<[u8; 32]>,
        remote: Option<[u8; 32]>,
    ) {
        let Some(_permit) = self.enter() else {
            self.transport.close(pipe).await;
            return;
        };
        self.on_close(pipe).await;
        let (local, remote) = match (path, local, remote) {
            (PathTag::Lan, Some(local), Some(remote)) => (local, remote),
            (PathTag::Lan, _, _) => {
                self.transport.close(pipe).await;
                return;
            }
            _ => ([0; 32], [0; 32]),
        };
        let mut index = self.index.lock().await;
        if self.gate_closed() {
            drop(index);
            self.transport.close(pipe).await;
            return;
        }
        index
            .pipes
            .insert(pipe, (Arc::default(), State::Opening(path, local, remote)));
    }

    async fn on_frame(&self, pipe: PipeId, frame: Vec<u8>) {
        if self.gate_closed() {
            return;
        }
        let lane = self
            .index
            .lock()
            .await
            .pipes
            .get(&pipe)
            .map(|(lane, _)| lane.clone());
        if let Some(lane) = lane {
            let _receive = lane.incoming.lock().await;
            let Some(_permit) = self.enter() else {
                return;
            };
            if self.receive(pipe, &lane, &frame).await.is_err() {
                self.end(pipe, &lane, End::Protocol).await;
            }
        } else {
            self.transport.close(pipe).await;
        }
        self.flush_closures().await;
    }

    async fn on_close(&self, pipe: PipeId) {
        let Some(_permit) = self.enter() else {
            return;
        };
        let removed = {
            let mut index = self.index.lock().await;
            let removed = index.pipes.remove(&pipe);
            if let Some((_, State::Open(id))) = &removed {
                index.by_session.remove(id);
            }
            removed
        };
        if let Some((_, State::Open(id))) = removed {
            let mut router = self.router.lock().await;
            if !self.gate_closed() {
                router.forget(id);
                if router.sessions().contains(id) {
                    let _ = router.sessions().close(id, End::Client).await;
                }
            }
        } else if let Some((lane, State::Pairing)) = removed {
            self.cancel_pairing(&lane).await;
        }
        self.flush_closures().await;
    }
}
