use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use arr_kernel_api::companion::{
    FrameSink, PathTag, PipeId, TransportError, TransportErrorKind::*, CCP_MAX_FRAME_BYTES,
};
use futures_util::{SinkExt, StreamExt};
use hyper::body::Bytes;
use ring::rand::{SecureRandom, SystemRandom};
use tokio::{
    sync::{mpsc, oneshot},
    time,
};
use tokio_tungstenite::{
    tungstenite::{
        error::CapacityError,
        protocol::{frame::coding::CloseCode, CloseFrame, WebSocketConfig},
        Error as WsError, Message,
    },
    WebSocketStream,
};
use tokio_util::sync::CancellationToken;

use crate::{
    error,
    net::{BoxStream, IO_TIMEOUT},
    validate_frame,
};

pub(super) type Socket = WebSocketStream<BoxStream>;
pub(super) const FRAME_QUEUE: usize = 64;
const CLOSE_TIMEOUT: Duration = Duration::from_millis(500);
const HEARTBEAT: Duration = Duration::from_secs(30);
const PONG_TIMEOUT: Duration = Duration::from_secs(5);

pub(super) fn ws_config() -> WebSocketConfig {
    WebSocketConfig::default()
        .read_buffer_size(8 * 1024)
        .write_buffer_size(0)
        .max_write_buffer_size(2 * (CCP_MAX_FRAME_BYTES + 14))
        .max_message_size(Some(CCP_MAX_FRAME_BYTES))
        .max_frame_size(Some(CCP_MAX_FRAME_BYTES))
}

struct Outbound {
    frame: Vec<u8>,
    written: oneshot::Sender<()>,
}

#[derive(Clone)]
struct Handle {
    #[cfg(feature = "test-hooks")]
    path: PathTag,
    tx: mpsc::Sender<Outbound>,
    stop: CancellationToken,
}

pub(super) struct Pipes {
    #[cfg(feature = "test-hooks")]
    tailnet: Mutex<super::TailnetMode>,
    pub(super) draining: CancellationToken,
    sink: Arc<dyn FrameSink>,
    next_id: AtomicU64,
    open: Mutex<HashMap<PipeId, Handle>>,
}

impl Pipes {
    pub(super) fn new(sink: Arc<dyn FrameSink>) -> Self {
        Self {
            #[cfg(feature = "test-hooks")]
            tailnet: Mutex::default(),
            draining: CancellationToken::new(),
            sink,
            next_id: AtomicU64::new(1),
            open: Mutex::new(HashMap::new()),
        }
    }

    // Apply transport faults before delivery; there is still only one CCP
    // FrameSink, and the gateway cannot inspect or replace inbound frames.
    #[cfg(feature = "test-hooks")]
    pub(super) fn tailnet_mode(&self, mode: super::TailnetMode) {
        *self.tailnet.lock().unwrap() = mode;
        if mode == super::TailnetMode::Close {
            for handle in self.open.lock().unwrap().values() {
                if handle.path == PathTag::Tailnet {
                    handle.stop.cancel();
                }
            }
        }
    }

    fn handle(&self, id: PipeId) -> Option<Handle> {
        self.open.lock().unwrap().get(&id).cloned()
    }

    pub(super) async fn send(&self, id: PipeId, frame: Vec<u8>) -> Result<(), TransportError> {
        let handle = self
            .handle(id)
            .filter(|p| !p.stop.is_cancelled())
            .ok_or_else(closed)?;
        #[cfg(feature = "test-hooks")]
        if handle.path == PathTag::Tailnet
            && *self.tailnet.lock().unwrap() == super::TailnetMode::Blackhole
        {
            return Ok(());
        }
        let (written, result) = oneshot::channel();
        handle
            .tx
            .try_send(Outbound { frame, written })
            .map_err(|err| match err {
                mpsc::error::TrySendError::Closed(_) => closed(),
                mpsc::error::TrySendError::Full(_) => error(Unavailable, "pipe send queue is full"),
            })?;
        tokio::select! {
            biased;
            result = result => result.map_err(|_| closed()),
            _ = handle.stop.cancelled() => Err(closed()),
        }
    }

    pub(super) fn close(&self, id: PipeId) {
        if let Some(handle) = self.handle(id) {
            handle.stop.cancel();
        }
    }

    pub(super) async fn run(
        &self,
        mut socket: Socket,
        path: PathTag,
        first_frame: Option<Vec<u8>>,
        stop: CancellationToken,
        connected: Option<&AtomicBool>,
    ) -> Duration {
        if stop.is_cancelled() || self.draining.is_cancelled() {
            return Duration::ZERO;
        }
        let id = PipeId(self.next_id.fetch_add(1, Ordering::Relaxed));
        let (out_tx, out_rx) = mpsc::channel(FRAME_QUEUE);
        let (in_tx, mut in_rx) = mpsc::channel(FRAME_QUEUE);
        if let Some(frame) = first_frame {
            in_tx.try_send(frame).expect("new inbound queue is empty");
        }
        self.open.lock().unwrap().insert(
            id,
            Handle {
                #[cfg(feature = "test-hooks")]
                path,
                tx: out_tx,
                stop: stop.clone(),
            },
        );
        let registration = PipeRegistration {
            pipes: self,
            id,
            stop: &stop,
        };
        let stop = &stop;

        // Drive the socket independently so a sink callback can await send on this pipe.
        let callbacks = async {
            if self.draining.is_cancelled() {
                stop.cancel();
                return;
            }
            #[cfg(feature = "test-hooks")]
            if path == PathTag::Tailnet
                && *self.tailnet.lock().unwrap() == super::TailnetMode::Close
            {
                stop.cancel();
                return;
            }
            self.sink.on_open(id, path, None, None).await;
            while let Some(frame) = in_rx.recv().await {
                #[cfg(feature = "test-hooks")]
                if path == PathTag::Tailnet
                    && *self.tailnet.lock().unwrap() != super::TailnetMode::Normal
                {
                    continue;
                }
                if !self.draining.is_cancelled() {
                    self.sink.on_frame(id, frame).await;
                }
            }
            self.sink.on_close(id).await;
        };
        let io = async move {
            let started = time::Instant::now();
            let end = tokio::select! {
                biased;
                _ = stop.cancelled() => End::Close(CloseCode::Normal),
                end = pump(&mut socket, &in_tx, out_rx, &self.draining) => end,
            };
            let lifetime = started.elapsed();
            if let Some(flag) = connected {
                flag.store(false, Ordering::Release);
            }
            drop(registration);
            drop(in_tx);
            end.finish(&mut socket).await;
            lifetime
        };
        let ((), lifetime) = tokio::join!(callbacks, io);
        lifetime
    }
}

struct PipeRegistration<'a> {
    pipes: &'a Pipes,
    id: PipeId,
    stop: &'a CancellationToken,
}

impl Drop for PipeRegistration<'_> {
    fn drop(&mut self) {
        self.stop.cancel();
        self.pipes.open.lock().unwrap().remove(&self.id);
    }
}

fn closed() -> TransportError {
    error(PipeClosed, "pipe is closed")
}

pub(super) enum End {
    Close(CloseCode),
    Rejected(CloseCode),
    PeerClose,
    Lost,
}

impl End {
    pub(super) async fn finish(self, socket: &mut Socket) {
        let code = match self {
            Self::Rejected(code) => {
                tracing::debug!(kind = ?FrameRejected, "inbound WebSocket message rejected");
                code
            }
            Self::Close(code) => code,
            Self::PeerClose => {
                let _ = time::timeout(CLOSE_TIMEOUT, socket.flush()).await;
                return;
            }
            Self::Lost => return,
        };
        let message = Message::Close(Some(CloseFrame {
            code,
            reason: "".into(),
        }));
        let _ = time::timeout(CLOSE_TIMEOUT, socket.send(message)).await;
    }
}

async fn write(socket: &mut Socket, msg: Message) -> bool {
    matches!(
        time::timeout(IO_TIMEOUT, socket.send(msg)).await,
        Ok(Ok(()))
    )
}

async fn pump(
    socket: &mut Socket,
    incoming: &mpsc::Sender<Vec<u8>>,
    mut outgoing: mpsc::Receiver<Outbound>,
    draining: &CancellationToken,
) -> End {
    let mut deadline = time::Instant::now() + HEARTBEAT;
    let mut challenge = None;
    let rng = SystemRandom::new();
    let mut permit = incoming.try_reserve().ok();
    let mut reading = true;
    loop {
        let message = tokio::select! {
            _ = draining.cancelled(), if reading => {
                // Keep writes alive for admitted replies and the L2 closing notification.
                reading = false;
                permit = None;
                continue;
            }
            sent = outgoing.recv() => {
                let Some(sent) = sent else { return End::Lost };
                if sent.written.is_closed() {
                    continue;
                }
                if !write(socket, Message::Binary(sent.frame.into())).await {
                    return End::Lost;
                }
                let _ = sent.written.send(());
                continue;
            }
            slot = incoming.reserve(), if reading && permit.is_none() => {
                let Ok(slot) = slot else { return End::Lost };
                permit = Some(slot);
                // A Pong cannot bypass queued data on the wire. Give the peer
                // a fresh heartbeat window after local backpressure clears.
                challenge = None;
                deadline = time::Instant::now() + HEARTBEAT;
                continue;
            }
            _ = time::sleep_until(deadline), if permit.is_some() => {
                let mut nonce = [0; 8];
                if challenge.is_some()
                    || rng.fill(&mut nonce).is_err()
                    || !write(socket, Message::Ping(nonce.to_vec().into())).await
                {
                    return End::Lost;
                }
                challenge = Some(nonce);
                deadline = time::Instant::now() + PONG_TIMEOUT;
                continue;
            }
            message = socket.next(), if permit.is_some() => message,
        };

        match inbound(message) {
            Ok(Inbound::Binary(frame)) => {
                permit.take().unwrap().send(frame.to_vec());
                permit = incoming.try_reserve().ok();
            }
            Ok(Inbound::Ping) => {
                if !matches!(time::timeout(IO_TIMEOUT, socket.flush()).await, Ok(Ok(()))) {
                    return End::Lost;
                }
            }
            Ok(Inbound::Pong(bytes)) => {
                if challenge.is_some_and(|nonce| bytes.as_ref() == nonce.as_slice()) {
                    challenge = None;
                    deadline = time::Instant::now() + HEARTBEAT;
                }
            }
            Err(end) => return end,
        }
    }
}

pub(super) enum Inbound {
    Binary(Bytes),
    Ping,
    Pong(Bytes),
}

pub(super) fn inbound(message: Option<Result<Message, WsError>>) -> Result<Inbound, End> {
    match message {
        Some(Ok(Message::Binary(frame))) if validate_frame(&frame).is_ok() => {
            Ok(Inbound::Binary(frame))
        }
        Some(Ok(Message::Ping(_))) => Ok(Inbound::Ping),
        Some(Ok(Message::Pong(bytes))) => Ok(Inbound::Pong(bytes)),
        Some(Ok(Message::Close(_))) => Err(End::PeerClose),
        Some(Err(WsError::Capacity(CapacityError::MessageTooLong { .. }))) => {
            Err(End::Rejected(CloseCode::Size))
        }
        Some(Ok(Message::Text(_)) | Err(WsError::Utf8(_))) => {
            Err(End::Rejected(CloseCode::Unsupported))
        }
        Some(Ok(Message::Binary(_) | Message::Frame(_)) | Err(WsError::Protocol(_))) => {
            Err(End::Rejected(CloseCode::Protocol))
        }
        _ => Err(End::Lost),
    }
}
