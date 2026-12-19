use std::{
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use arr_kernel_api::companion::{PathTag, RelayMailbox, TransportError, TransportErrorKind::*};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use futures_util::{SinkExt, StreamExt};
use http_body_util::Full;
use hyper::{
    body::Bytes,
    client::conn::http1,
    header::{
        CONNECTION, SEC_WEBSOCKET_ACCEPT, SEC_WEBSOCKET_EXTENSIONS, SEC_WEBSOCKET_KEY,
        SEC_WEBSOCKET_PROTOCOL, SEC_WEBSOCKET_VERSION, UPGRADE,
    },
    HeaderMap, Method, StatusCode,
};
use hyper_util::rt::TokioIo;
use ring::rand::{SecureRandom, SystemRandom};
use rustls::ClientConfig;
use tokio::{sync::watch, time};
use tokio_tungstenite::tungstenite::{
    handshake::{client::generate_key, derive_accept_key},
    http::HeaderValue,
    protocol::{frame::coding::CloseCode, Role},
    Message,
};
use tokio_util::sync::CancellationToken;
use url::Url;

use super::pipe::{self, End, Inbound, Pipes, Socket};
use crate::{
    error,
    net::{self, BoxStream, IO_TIMEOUT},
};

const REGISTER: &str = "kordox-relay-register";
const SUBPROTOCOL: &str = "kordox-relay.v1";
const MIN_BACKOFF: Duration = Duration::from_millis(250);
const MAX_BACKOFF: Duration = Duration::from_secs(5);
const STABLE_CONNECTION: Duration = Duration::from_secs(30);

// L2 supplies a refreshed role_proof via apply on a cadence of < 60 s. Pin it
// to the applied minute (or the admitted prior minute); never re-date a proof
// during reconnect. This type must not expose Debug.
#[derive(Clone)]
pub(super) struct RelayPlan {
    address: Url,
    minute: Arc<AtomicU64>,
    proof: [u8; 32],
    registration: [u8; 32],
}

impl RelayPlan {
    pub(super) fn new(mailbox: RelayMailbox) -> Result<Self, TransportError> {
        let mut address = net::endpoint(&mailbox.url, &["wss", "ws"], "invalid relay URL")?;
        if address.query().is_some() || net::port(&address) == 0 {
            return Err(error(ConfigInvalid, "invalid relay URL"));
        }
        if address.scheme() == "ws" && net::loopback_ip(&address).is_none() {
            return Err(error(ConfigInvalid, "plaintext relay is loopback-only"));
        }
        if mailbox.mailbox_id.len() != 22
            || !URL_SAFE_NO_PAD
                .decode(&mailbox.mailbox_id)
                .is_ok_and(|id| id.len() == 16)
        {
            return Err(error(ConfigInvalid, "invalid relay mailbox identifier"));
        }
        address
            .path_segments_mut()
            .map_err(|_| error(ConfigInvalid, "invalid relay URL"))?
            .pop_if_empty()
            .extend(["v1", "mailbox", mailbox.mailbox_id.as_str()]);
        Ok(Self {
            address,
            minute: Arc::new(AtomicU64::new(unix_minute()?)),
            proof: mailbox.role_proof,
            registration: mailbox.registration,
        })
    }

    pub(super) fn same_mailbox(&self, other: &Self) -> bool {
        self.address == other.address && self.registration == other.registration
    }

    pub(super) fn refresh(&mut self, other: Self) -> bool {
        if self.proof == other.proof {
            return false;
        }
        *self = other;
        true
    }

    pub(super) async fn connect(
        &self,
        tls: &Arc<ClientConfig>,
    ) -> Result<PreparedRelay, TransportError> {
        time::timeout(IO_TIMEOUT, async {
            let minute = self.minute.load(Ordering::Relaxed);
            if let Some(prepared) = self.admit(tls, minute).await? {
                return Ok(prepared);
            }
            // The L1 contract has no minute field. On 4401 only, allow for L2
            // handing off its proof just across the minute boundary.
            if let Some(prior) = minute.checked_sub(1) {
                if unix_minute()?.abs_diff(prior) <= 1 {
                    if let Some(prepared) = self.admit(tls, prior).await? {
                        self.minute.store(prior, Ordering::Relaxed);
                        return Ok(prepared);
                    }
                }
            }
            Err(relay_unavailable())
        })
        .await
        .map_err(|_| error(Unavailable, "relay admission timed out"))?
    }

    async fn admit(
        &self,
        tls: &Arc<ClientConfig>,
        minute: u64,
    ) -> Result<Option<PreparedRelay>, TransportError> {
        let mut socket = self.upgrade(tls, minute).await?;
        // HTTP 101 alone precedes mailbox admission. The relay only echoes
        // this challenge or forwards mailbox data from its admitted pump
        // (relay/src/server.rs: connection -> table.admit -> pump).
        let mut challenge = [0; 8];
        SystemRandom::new()
            .fill(&mut challenge)
            .map_err(|_| relay_unavailable())?;
        socket
            .send(Message::Ping(Bytes::copy_from_slice(&challenge)))
            .await
            .map_err(|_| relay_unavailable())?;
        let first_frame = loop {
            let message = socket.next().await;
            let unauthorized = matches!(
                &message,
                Some(Ok(Message::Close(Some(close)))) if close.code == CloseCode::Library(4401)
            );
            if unauthorized {
                End::PeerClose.finish(&mut socket).await;
                return Ok(None);
            }
            match pipe::inbound(message) {
                Ok(Inbound::Pong(bytes)) if bytes.as_ref() == challenge.as_slice() => break None,
                Ok(Inbound::Ping) => socket.flush().await.map_err(|_| relay_unavailable())?,
                Ok(Inbound::Pong(_)) => {}
                // Data can beat the Pong. Commit with the first validated frame
                // and leave the rest on the wire for the normal bounded pump.
                Ok(Inbound::Binary(bytes)) => break Some(bytes.to_vec()),
                Err(end) => {
                    let rejected = matches!(end, End::Rejected(_));
                    end.finish(&mut socket).await;
                    return Err(if rejected {
                        error(FrameRejected, "invalid frame during relay admission")
                    } else {
                        relay_unavailable()
                    });
                }
            }
        };
        Ok(Some(PreparedRelay {
            socket,
            first_frame,
        }))
    }

    async fn upgrade(
        &self,
        tls: &Arc<ClientConfig>,
        minute: u64,
    ) -> Result<Socket, TransportError> {
        let stream = net::connect(&self.address, tls).await?;
        let mut url = self.address.clone();
        url.query_pairs_mut()
            .append_pair("role", "gw")
            .append_pair("minute", &minute.to_string())
            .append_pair("proof", &URL_SAFE_NO_PAD.encode(self.proof));
        let mut registration = HeaderValue::from_str(&URL_SAFE_NO_PAD.encode(self.registration))
            .map_err(|_| error(ConfigInvalid, "invalid relay registration header"))?;
        registration.set_sensitive(true);
        let key = generate_key();
        let expected_accept = derive_accept_key(key.as_bytes());

        // Tungstenite traces the raw client upgrade request. Use HTTP/1 for the
        // credential-bearing request, then hand off the upgraded byte stream.
        let request = net::request(&url)
            .method(Method::GET)
            .header(CONNECTION, "Upgrade")
            .header(UPGRADE, "websocket")
            .header(SEC_WEBSOCKET_VERSION, "13")
            .header(SEC_WEBSOCKET_KEY, key)
            .header(SEC_WEBSOCKET_PROTOCOL, SUBPROTOCOL)
            .header(REGISTER, registration)
            .body(Full::new(Bytes::new()))
            .map_err(|_| error(ConfigInvalid, "invalid relay upgrade request"))?;
        let (mut sender, connection) = http1::Builder::new()
            .max_buf_size(16 * 1024)
            .handshake(TokioIo::new(stream))
            .await
            .map_err(|_| relay_unavailable())?;
        let response = async {
            let mut response = sender
                .send_request(request)
                .await
                .map_err(|_| relay_unavailable())?;
            let headers = response.headers();
            if response.status() != StatusCode::SWITCHING_PROTOCOLS
                || !has_token(headers, CONNECTION, "upgrade")
                || !has_token(headers, UPGRADE, "websocket")
                || !single_value(headers, SEC_WEBSOCKET_ACCEPT, &expected_accept)
                || !single_value(headers, SEC_WEBSOCKET_PROTOCOL, SUBPROTOCOL)
                || headers.contains_key(SEC_WEBSOCKET_EXTENSIONS)
            {
                return Err(relay_unavailable());
            }
            hyper::upgrade::on(&mut response)
                .await
                .map_err(|_| relay_unavailable())
        };
        let driver = async {
            connection
                .with_upgrades()
                .await
                .map_err(|_| relay_unavailable())
        };
        let (stream, ()) = tokio::try_join!(response, driver)?;
        let stream: BoxStream = Box::new(TokioIo::new(stream));
        Ok(Socket::from_raw_socket(stream, Role::Client, Some(pipe::ws_config())).await)
    }
}

fn has_token(headers: &HeaderMap, name: hyper::header::HeaderName, expected: &str) -> bool {
    headers
        .get_all(name)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|value| value.split(','))
        .any(|token| token.trim().eq_ignore_ascii_case(expected))
}

fn single_value(headers: &HeaderMap, name: hyper::header::HeaderName, expected: &str) -> bool {
    let values = headers.get_all(name);
    let mut values = values.iter();
    values.next().is_some_and(|value| value == expected) && values.next().is_none()
}

fn unix_minute() -> Result<u64, TransportError> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs() / 60)
        .map_err(|_| error(Unavailable, "system clock predates the Unix epoch"))
}

fn relay_unavailable() -> TransportError {
    error(Unavailable, "relay connection was not admitted")
}

pub(super) struct PreparedRelay {
    socket: Socket,
    first_frame: Option<Vec<u8>>,
}

async fn reconnect(
    credentials: &mut watch::Receiver<RelayPlan>,
    tls: &Arc<ClientConfig>,
    stop: &CancellationToken,
) -> Option<Result<PreparedRelay, TransportError>> {
    loop {
        let plan = credentials.borrow_and_update().clone();
        let expired =
            unix_minute().is_ok_and(|now| now.abs_diff(plan.minute.load(Ordering::Relaxed)) > 1);
        tokio::select! {
            biased;
            _ = stop.cancelled() => return None,
            changed = credentials.changed() => if changed.is_err() { return None; },
            result = plan.connect(tls), if !expired => return Some(result),
        }
    }
}

pub(super) async fn serve(
    initial: PreparedRelay,
    mut credentials: watch::Receiver<RelayPlan>,
    tls: Arc<ClientConfig>,
    connected: Arc<AtomicBool>,
    pipes: Arc<Pipes>,
    stop: CancellationToken,
) {
    let mut initial = Some(initial);
    let mut backoff = MIN_BACKOFF;
    loop {
        let prepared = if let Some(initial) = initial.take() {
            Ok(initial)
        } else {
            tokio::select! {
                biased;
                _ = pipes.draining.cancelled() => return,
                result = reconnect(&mut credentials, &tls, &stop) => match result {
                    Some(result) => result,
                    None => return,
                },
            }
        };

        if let Ok(PreparedRelay {
            socket,
            first_frame,
        }) = prepared
        {
            connected.store(true, Ordering::Release);
            tracing::trace!("relay mailbox connected");
            let lifetime = pipes
                .run(
                    socket,
                    PathTag::Relay,
                    first_frame,
                    stop.child_token(),
                    Some(&connected),
                )
                .await;
            connected.store(false, Ordering::Release);
            if lifetime >= STABLE_CONNECTION {
                backoff = MIN_BACKOFF;
            }
        } else {
            tracing::debug!(kind = ?Unavailable, "relay reconnect failed");
        }

        tokio::select! {
            biased;
            _ = stop.cancelled() => return,
            _ = pipes.draining.cancelled() => return,
            changed = credentials.changed() => if changed.is_err() { return; },
            _ = time::sleep(backoff) => backoff = (backoff * 2).min(MAX_BACKOFF),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;
    use tokio_tungstenite::{
        accept_hdr_async,
        tungstenite::handshake::server::{Request, Response},
    };

    #[tokio::test]
    #[allow(clippy::result_large_err)]
    async fn expired_proof_waits_for_apply_update_without_dialing() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mailbox = RelayMailbox {
            url: format!("ws://{}", listener.local_addr().unwrap()),
            mailbox_id: URL_SAFE_NO_PAD.encode([1; 16]),
            role_proof: [2; 32],
            registration: [3; 32],
        };
        let stale = RelayPlan::new(mailbox.clone()).unwrap();
        stale
            .minute
            .store(unix_minute().unwrap() - 2, Ordering::Relaxed);
        let (applied, mut credentials) = watch::channel(stale);
        let tls = net::client_tls(net::default_roots());
        let stop = CancellationToken::new();
        let mut attempt = std::pin::pin!(reconnect(&mut credentials, &tls, &stop));
        assert!(time::timeout(Duration::from_millis(100), &mut attempt)
            .await
            .is_err());
        assert!(time::timeout(Duration::from_millis(100), listener.accept())
            .await
            .is_err());

        let fresh = RelayPlan::new(RelayMailbox {
            role_proof: [4; 32],
            ..mailbox
        })
        .unwrap();
        let applied_minute = fresh.minute.load(Ordering::Relaxed);
        // Publish through the same watch update used by WsTransport::apply.
        assert!(applied.send_if_modified(|plan| plan.refresh(fresh)));
        let mock = async {
            let (stream, _) = listener.accept().await.unwrap();
            let mut peer = accept_hdr_async(stream, |req: &Request, mut res: Response| {
                let fields: std::collections::HashMap<_, _> =
                    url::form_urlencoded::parse(req.uri().query().unwrap().as_bytes()).collect();
                assert_eq!(fields["minute"], applied_minute.to_string());
                assert_eq!(fields["proof"], URL_SAFE_NO_PAD.encode([4; 32]));
                let mut registers = req.headers().get_all(REGISTER).iter();
                assert!(
                    registers.next().unwrap().as_bytes()
                        == URL_SAFE_NO_PAD.encode([3; 32]).as_bytes()
                );
                assert!(registers.next().is_none());
                res.headers_mut().insert(
                    SEC_WEBSOCKET_PROTOCOL,
                    HeaderValue::from_static(SUBPROTOCOL),
                );
                Ok(res)
            })
            .await
            .unwrap();
            assert!(matches!(peer.next().await, Some(Ok(Message::Ping(_)))));
            peer.flush().await.unwrap();
        };
        let (result, ()) = time::timeout(IO_TIMEOUT, async { tokio::join!(attempt, mock) })
            .await
            .unwrap();
        assert!(result.unwrap().is_ok());
    }
}
