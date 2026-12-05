use std::{io, net::SocketAddr, time::Duration};

use arr_cnp::{
    crypto::{auth_error, fingerprint, verify, Identity},
    error::{AppError, ErrorCode},
    node::NodeInfo,
    rpc::{
        CnpError, CnpNotification, CnpOutcome, CnpRequest, CnpResponse, JSON_RPC_VERSION,
        MAX_FRAME_BYTES, PROTOCOL_VERSION,
    },
};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;
use std::sync::Arc;
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader},
    net::TcpStream,
};
use tokio_rustls::{
    rustls::{pki_types::ServerName, ServerConfig},
    TlsAcceptor, TlsConnector,
};

const HANDSHAKE_LIMIT: Duration = Duration::from_secs(10);
pub const REQUEST_LIMIT: Duration = Duration::from_secs(100);

pub struct Wire {
    pub reader: Reader,
    pub writer: Writer,
}

pub struct Reader {
    inner: BufReader<Box<dyn AsyncRead + Unpin + Send>>,
    line: Vec<u8>,
}

pub struct Writer {
    inner: Box<dyn AsyncWrite + Unpin + Send>,
}

impl Wire {
    pub fn new(
        reader: impl AsyncRead + Unpin + Send + 'static,
        writer: impl AsyncWrite + Unpin + Send + 'static,
    ) -> Self {
        Self {
            reader: Reader {
                inner: BufReader::new(Box::new(reader)),
                line: Vec::new(),
            },
            writer: Writer {
                inner: Box::new(writer),
            },
        }
    }

    pub async fn connect(
        address: SocketAddr,
        identity: &Identity,
        expected_fingerprint: Option<&str>,
    ) -> Result<(Self, ServerPeer), AppError> {
        if expected_fingerprint.is_none() && !address.ip().is_loopback() {
            return Err(AppError::new(
                ErrorCode::BridgeAuthFailed,
                "Verify the displayed node fingerprint before pairing",
            ));
        }
        tokio::time::timeout(HANDSHAKE_LIMIT, async {
            let tcp = TcpStream::connect(address).await.map_err(wire_error)?;
            tcp.set_nodelay(true).map_err(wire_error)?;
            let tls = TlsConnector::from(crate::tls::client_config(expected_fingerprint)?)
                .connect(ServerName::IpAddress(address.ip().into()), tcp)
                .await
                .map_err(|_| auth_error())?;
            let tls_state = tls.get_ref().1;
            let expected = tls_state
                .peer_certificates()
                .and_then(|chain| chain.first())
                .ok_or_else(auth_error)
                .and_then(|cert| crate::tls::peer_fingerprint(cert).map_err(|_| auth_error()))?;
            let transcript = tls_state
                .export_keying_material([0; 32], crate::tls::EXPORTER, None)
                .map_err(|_| auth_error())?;
            let (r, w) = tokio::io::split(tls);
            let mut wire = Self::new(r, w);
            let node: NodeInfo = wire.reader.required().await?;
            if node.protocol_version != PROTOCOL_VERSION
                || node.device_id != expected
                || fingerprint(&node.pubkey)? != expected
            {
                return Err(auth_error());
            }
            let pubkey = identity.public_key();
            wire.writer
                .send(&Proof {
                    signature: identity.sign(&challenge(b"client", &transcript, &pubkey)),
                    pubkey,
                })
                .await?;
            let auth: AuthStatus = wire.reader.required().await?;
            Ok((
                wire,
                ServerPeer {
                    node,
                    paired: auth.paired,
                    transcript,
                },
            ))
        })
        .await
        .map_err(|_| offline())?
    }

    pub async fn accept(
        tcp: TcpStream,
        tls: Arc<ServerConfig>,
        node: &NodeInfo,
    ) -> Result<(Self, ClientPeer), AppError> {
        tokio::time::timeout(HANDSHAKE_LIMIT, async {
            let tls = TlsAcceptor::from(tls)
                .accept(tcp)
                .await
                .map_err(|_| auth_error())?;
            let transcript = tls
                .get_ref()
                .1
                .export_keying_material([0; 32], crate::tls::EXPORTER, None)
                .map_err(|_| auth_error())?;
            let (r, w) = tokio::io::split(tls);
            let mut wire = Self::new(r, w);
            wire.writer.send(node).await?;
            let proof: Proof = wire.reader.required().await?;
            verify(
                &proof.pubkey,
                &challenge(b"client", &transcript, &proof.pubkey),
                &proof.signature,
            )?;
            Ok((
                wire,
                ClientPeer {
                    id: fingerprint(&proof.pubkey)?,
                    pubkey: proof.pubkey,
                    transcript,
                },
            ))
        })
        .await
        .map_err(|_| offline())?
    }
}

impl Reader {
    pub async fn recv<T: DeserializeOwned>(&mut self) -> Result<Option<T>, AppError> {
        loop {
            let part = self.inner.fill_buf().await.map_err(wire_error)?;
            if part.is_empty() {
                return if self.line.is_empty() {
                    Ok(None)
                } else {
                    Err(protocol_error())
                };
            }
            let newline = part.iter().position(|byte| *byte == b'\n');
            let count = newline.map_or(part.len(), |at| at + 1);
            if self.line.len() + count > MAX_FRAME_BYTES + 1 {
                return Err(protocol_error());
            }
            self.line.extend_from_slice(&part[..count]);
            self.inner.consume(count);
            if newline.is_some() {
                let bytes = std::mem::take(&mut self.line);
                return serde_json::from_slice(&bytes)
                    .map(Some)
                    .map_err(|_| protocol_error());
            }
        }
    }

    pub async fn required<T: DeserializeOwned>(&mut self) -> Result<T, AppError> {
        self.recv().await?.ok_or_else(offline)
    }
}

impl Writer {
    pub async fn send<T: Serialize>(&mut self, value: &T) -> Result<(), AppError> {
        let mut bytes = serde_json::to_vec(value).map_err(|_| protocol_error())?;
        if bytes.len() > MAX_FRAME_BYTES {
            return Err(protocol_error());
        }
        bytes.push(b'\n');
        self.inner.write_all(&bytes).await.map_err(wire_error)?;
        self.inner.flush().await.map_err(wire_error)
    }

    pub async fn request<T: Serialize>(
        &mut self,
        id: u64,
        method: &str,
        params: T,
    ) -> Result<(), AppError> {
        self.send(&CnpRequest {
            jsonrpc: JSON_RPC_VERSION.into(),
            id,
            method: method.into(),
            params: value(params)?,
        })
        .await
    }

    pub async fn response(
        &mut self,
        id: u64,
        result: Result<Value, AppError>,
    ) -> Result<(), AppError> {
        self.send(&CnpResponse {
            jsonrpc: JSON_RPC_VERSION.into(),
            id,
            outcome: match result {
                Ok(result) => CnpOutcome::Success { result },
                Err(error) => {
                    let code = match error.code {
                        ErrorCode::NotImplemented => -32601,
                        ErrorCode::InvalidArgument => -32602,
                        _ => -32000,
                    };
                    let mut error = CnpError::from(error);
                    error.code = code;
                    CnpOutcome::Failure { error }
                }
            },
        })
        .await
    }

    pub async fn notify(&mut self, method: &str, params: impl Serialize) -> Result<(), AppError> {
        self.send(&CnpNotification {
            jsonrpc: JSON_RPC_VERSION.into(),
            method: method.into(),
            params: value(params)?,
        })
        .await
    }
}

pub struct Session {
    pub wire: Wire,
    next_id: u64,
    _ssh: Option<tokio::process::Child>,
}

impl Session {
    pub fn new(wire: Wire) -> Self {
        Self {
            wire,
            next_id: 1,
            _ssh: None,
        }
    }

    pub fn with_ssh(mut self, child: tokio::process::Child) -> Self {
        self._ssh = Some(child);
        self
    }

    pub async fn call<P: Serialize, T: DeserializeOwned>(
        &mut self,
        method: &str,
        params: P,
    ) -> Result<T, AppError> {
        let id = self.next_id;
        self.next_id += 1;
        tokio::time::timeout(REQUEST_LIMIT, async {
            self.wire.writer.request(id, method, params).await?;
            let response: CnpResponse = self.wire.reader.required().await?;
            response_result(id, response)
        })
        .await
        .map_err(|_| offline())?
    }
}

pub fn response_result<T: DeserializeOwned>(id: u64, message: CnpResponse) -> Result<T, AppError> {
    if message.id != id || message.jsonrpc != JSON_RPC_VERSION {
        return Err(protocol_error());
    }
    match message.outcome {
        CnpOutcome::Success { result } => parse(result),
        CnpOutcome::Failure { error } => Err(error.into()),
    }
}

#[derive(Serialize, Deserialize)]
struct Proof {
    pubkey: String,
    signature: String,
}

#[derive(Serialize, Deserialize)]
pub struct AuthStatus {
    pub paired: bool,
}

pub struct ClientPeer {
    pub id: String,
    pub pubkey: String,
    pub transcript: [u8; 32],
}

pub struct ServerPeer {
    pub node: NodeInfo,
    pub paired: bool,
    pub transcript: [u8; 32],
}

pub fn challenge(purpose: &[u8], transcript: &[u8; 32], pubkey: &str) -> Vec<u8> {
    [
        b"cnp/0.1 proof:".as_slice(),
        purpose,
        b":",
        transcript,
        pubkey.as_bytes(),
    ]
    .concat()
}

fn wire_error(_: io::Error) -> AppError {
    offline()
}

pub fn offline() -> AppError {
    AppError::new(
        ErrorCode::RemoteNodeOffline,
        "CNP connection closed or timed out",
    )
}

pub fn protocol_error() -> AppError {
    AppError::new(ErrorCode::InvalidArgument, "Invalid CNP message")
}

pub fn value(value: impl Serialize) -> Result<Value, AppError> {
    serde_json::to_value(value).map_err(|_| protocol_error())
}

pub fn parse<T: DeserializeOwned>(value: Value) -> Result<T, AppError> {
    serde_json::from_value(value).map_err(|_| protocol_error())
}
