use std::{io, net::SocketAddr, time::Duration};

use arr_cnp::{
    crypto::{auth_error, fingerprint, verify, Identity},
    error::{AppError, ErrorCode},
    node::{NodeHello, NodeInfo, ProtocolOffer, NODE_HELLO},
    rpc::{
        check_protocol, negotiate_protocol, protocol_at_least, version_unsupported, CnpError,
        CnpNotification, CnpOutcome, CnpRequest, CnpResponse, JSON_RPC_VERSION,
        LEGACY_PROTOCOL_VERSION, MAX_FRAME_BYTES, PROTOCOL_VERSION, SANDBOX_PROTOCOL_VERSION,
        SUPPORTED_PROTOCOLS,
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

use super::tls;

const HANDSHAKE_LIMIT: Duration = Duration::from_secs(10);
pub const REQUEST_LIMIT: Duration = Duration::from_secs(100);

pub struct Wire {
    pub reader: Reader,
    pub writer: Writer,
    protocol: &'static str,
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
            protocol: LEGACY_PROTOCOL_VERSION,
        }
    }

    pub fn protocol(&self) -> &'static str {
        self.protocol
    }

    pub async fn connect(
        address: SocketAddr,
        identity: &Identity,
        expected_fingerprint: Option<&str>,
    ) -> Result<(Self, ServerPeer), AppError> {
        Self::connect_with_minimum(
            address,
            identity,
            expected_fingerprint,
            LEGACY_PROTOCOL_VERSION,
        )
        .await
    }

    pub async fn connect_with_minimum(
        address: SocketAddr,
        identity: &Identity,
        expected_fingerprint: Option<&str>,
        floor: &str,
    ) -> Result<(Self, ServerPeer), AppError> {
        if expected_fingerprint.is_none() && !address.ip().is_loopback() {
            return Err(AppError::new(
                ErrorCode::RemoteAuthFailed,
                "Verify the displayed node fingerprint before pairing",
            ));
        }
        tokio::time::timeout(HANDSHAKE_LIMIT, async {
            let tcp = TcpStream::connect(address).await.map_err(wire_error)?;
            tcp.set_nodelay(true).map_err(wire_error)?;
            let tls = TlsConnector::from(tls::client_config(expected_fingerprint)?)
                .connect(ServerName::IpAddress(address.ip().into()), tcp)
                .await
                .map_err(|_| auth_error())?;
            let tls_state = tls.get_ref().1;
            let protocol = tls::protocol(tls_state.alpn_protocol())?;
            if !protocol_at_least(protocol, floor) {
                return Err(version_unsupported());
            }
            let expected = tls_state
                .peer_certificates()
                .and_then(|chain| chain.first())
                .ok_or_else(auth_error)
                .and_then(|cert| tls::peer_fingerprint(cert).map_err(|_| auth_error()))?;
            let transcript = tls_state
                .export_keying_material([0; 32], exporter(protocol), None)
                .map_err(|_| auth_error())?;
            let (r, w) = tokio::io::split(tls);
            let mut wire = Self::new(r, w);
            wire.protocol = protocol;
            let node: NodeInfo = wire.reader.required().await?;
            if node.device_id != expected || fingerprint(&node.pubkey)? != expected {
                return Err(auth_error());
            }
            check_protocol(protocol, &node.protocol_version, &node.protocols)?;
            let pubkey = identity.public_key();
            let offered = if protocol_at_least(protocol, PROTOCOL_VERSION) {
                protocol_offer(protocol)
            } else {
                Vec::new()
            };
            wire.writer
                .send(&Proof {
                    signature: identity.sign(&challenge(
                        protocol,
                        &offered,
                        b"client",
                        &transcript,
                        &pubkey,
                    )),
                    pubkey,
                    offered,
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
        mut tls: Arc<ServerConfig>,
        node: &NodeInfo,
    ) -> Result<(Self, ClientPeer), AppError> {
        // Linking a newer arr-cnp does not opt an older node into newer RPCs.
        let enabled = |alpn: &Vec<u8>| {
            std::str::from_utf8(alpn)
                .is_ok_and(|version| protocol_at_least(&node.protocol_version, version))
        };
        if !tls.alpn_protocols.iter().all(enabled) {
            Arc::make_mut(&mut tls).alpn_protocols.retain(enabled);
        }
        tokio::time::timeout(HANDSHAKE_LIMIT, async {
            let tls = TlsAcceptor::from(tls)
                .accept(tcp)
                .await
                .map_err(|_| auth_error())?;
            let tls_state = tls.get_ref().1;
            let protocol = tls::protocol(tls_state.alpn_protocol())?;
            let transcript = tls_state
                .export_keying_material([0; 32], exporter(protocol), None)
                .map_err(|_| auth_error())?;
            let (r, w) = tokio::io::split(tls);
            let mut wire = Self::new(r, w);
            wire.protocol = protocol;
            wire.writer.send(&node.for_session(protocol)).await?;
            let proof: Proof = wire.reader.required().await?;
            let offered: Vec<_> = proof.offered.iter().map(String::as_str).collect();
            let supported: Vec<_> = SUPPORTED_PROTOCOLS
                .iter()
                .copied()
                .filter(|version| protocol_at_least(&node.protocol_version, version))
                .collect();
            if (protocol_at_least(protocol, PROTOCOL_VERSION)
                && negotiate_protocol(&supported, &offered) != Some(protocol))
                || (protocol == LEGACY_PROTOCOL_VERSION && !offered.is_empty())
            {
                return Err(version_unsupported());
            }
            verify(
                &proof.pubkey,
                &challenge(
                    protocol,
                    &proof.offered,
                    b"client",
                    &transcript,
                    &proof.pubkey,
                ),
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
}

impl Session {
    pub fn new(wire: Wire) -> Self {
        Self { wire, next_id: 1 }
    }

    pub fn protocol(&self) -> &'static str {
        self.wire.protocol()
    }

    pub fn set_stdio_protocol(&mut self, protocol: &'static str) {
        self.wire.protocol = protocol;
    }

    pub fn method(&self, current: &'static str, legacy: &'static str) -> &'static str {
        if protocol_at_least(self.protocol(), PROTOCOL_VERSION) {
            current
        } else {
            legacy
        }
    }

    pub async fn check_hello(&mut self, info: &NodeInfo) -> Result<(), AppError> {
        let hello: NodeHello = self
            .call(
                NODE_HELLO,
                ProtocolOffer {
                    protocols: protocol_offer(self.method(self.protocol(), PROTOCOL_VERSION)),
                },
            )
            .await?;
        if hello.device_id != info.device_id || hello.pubkey != info.pubkey {
            return Err(auth_error());
        }
        check_protocol(self.protocol(), &hello.protocol, &hello.protocols)
    }

    pub async fn call<P: Serialize, T: DeserializeOwned>(
        &mut self,
        method: &str,
        params: P,
    ) -> Result<T, AppError> {
        decode_outcome(self.call_outcome(method, params).await?)
    }

    pub async fn call_with_timeout<P: Serialize, T: DeserializeOwned>(
        &mut self,
        method: &str,
        params: P,
        limit: Duration,
    ) -> Result<T, AppError> {
        decode_outcome(
            self.call_outcome_with_timeout(method, params, limit)
                .await?,
        )
    }

    /// Only a matching, well-formed reply can carry a peer rejection.
    pub async fn call_outcome(
        &mut self,
        method: &str,
        params: impl Serialize,
    ) -> Result<CnpOutcome, AppError> {
        self.call_outcome_with_timeout(method, params, REQUEST_LIMIT)
            .await
    }

    pub async fn call_outcome_with_timeout(
        &mut self,
        method: &str,
        params: impl Serialize,
        limit: Duration,
    ) -> Result<CnpOutcome, AppError> {
        let id = self.next_id;
        self.next_id += 1;
        tokio::time::timeout(limit, async {
            self.wire.writer.request(id, method, params).await?;
            let response: CnpResponse = self.wire.reader.required().await?;
            response_outcome(id, response)
        })
        .await
        .map_err(|_| offline())?
    }
}

pub fn response_result<T: DeserializeOwned>(id: u64, message: CnpResponse) -> Result<T, AppError> {
    decode_outcome(response_outcome(id, message)?)
}

fn response_outcome(id: u64, message: CnpResponse) -> Result<CnpOutcome, AppError> {
    if message.id != id || message.jsonrpc != JSON_RPC_VERSION {
        return Err(protocol_error());
    }
    Ok(message.outcome)
}

fn decode_outcome<T: DeserializeOwned>(outcome: CnpOutcome) -> Result<T, AppError> {
    match outcome {
        CnpOutcome::Success { result } => parse(result),
        CnpOutcome::Failure { error } => Err(error.into()),
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Proof {
    pubkey: String,
    signature: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    offered: Vec<String>,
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

fn exporter(protocol: &str) -> &[u8] {
    if protocol == SANDBOX_PROTOCOL_VERSION {
        b"EXPORTER-Arrangement-Studio-CNP-0.3"
    } else {
        tls::exporter(protocol)
    }
}

fn protocol_offer(ceiling: &str) -> Vec<String> {
    SUPPORTED_PROTOCOLS
        .iter()
        .copied()
        .filter(|version| protocol_at_least(ceiling, version))
        .map(str::to_owned)
        .collect()
}

pub fn challenge(
    protocol: &str,
    offered: &[String],
    purpose: &[u8],
    transcript: &[u8; 32],
    pubkey: &str,
) -> Vec<u8> {
    let mut bytes = format!("{protocol} proof:").into_bytes();
    if protocol_at_least(protocol, PROTOCOL_VERSION) {
        bytes.extend_from_slice(&(offered.len() as u32).to_be_bytes());
        for version in offered.iter().map(String::as_str).chain([protocol]) {
            bytes.extend_from_slice(&(version.len() as u32).to_be_bytes());
            bytes.extend_from_slice(version.as_bytes());
        }
    }
    bytes.extend_from_slice(purpose);
    bytes.push(b':');
    bytes.extend_from_slice(transcript);
    bytes.extend_from_slice(pubkey.as_bytes());
    bytes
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

#[cfg(test)]
mod tests {
    use super::super::{load_identity, load_identity_bytes};
    use super::*;
    use arr_cnp::node::NodeFeatures;
    use tokio::net::TcpListener;

    type TestResult = Result<(), Box<dyn std::error::Error>>;

    #[tokio::test]
    async fn call_outcome_never_reports_an_ambiguous_reply_as_a_peer_rejection() -> TestResult {
        let rejection = serde_json::to_string(&CnpError::from(AppError::new(
            ErrorCode::InvalidArgument,
            "invalid fixture model",
        )))?;
        for extra in ["", r#""result":null,"#, r#""result":0,"result":1,"#] {
            let reply = format!(r#"{{"jsonrpc":"2.0","id":1,{extra}"error":{rejection}}}"#) + "\n";
            let wire = Wire::new(io::Cursor::new(reply.into_bytes()), tokio::io::sink());
            let outcome = Session::new(wire).call_outcome("fixture", ()).await;
            if extra.is_empty() {
                assert!(matches!(outcome, Ok(CnpOutcome::Failure { error })
                    if AppError::from(error.clone()).code == ErrorCode::InvalidArgument));
            } else {
                assert!(matches!(outcome, Err(error) if error.code == protocol_error().code));
            }
        }
        Ok(())
    }

    fn node_info(identity: &Identity) -> NodeInfo {
        NodeInfo {
            device_id: identity.fingerprint(),
            display_name: "fixture".into(),
            os: "linux".into(),
            arch: "x86_64".into(),
            pubkey: identity.public_key(),
            protocol_version: SANDBOX_PROTOCOL_VERSION.into(),
            protocols: SUPPORTED_PROTOCOLS.iter().map(|v| (*v).into()).collect(),
            capabilities: NodeFeatures {
                drivers: vec![],
                workspace_write: true,
                max_concurrent: 1,
            },
        }
    }

    #[tokio::test]
    async fn cnp_negotiates_v02_and_falls_back_to_v01_with_old_node() -> TestResult {
        let dir = tempfile::tempdir()?;
        let controller = load_identity(&dir.path().join("controller"))?;
        let key = load_identity_bytes(&dir.path().join("worker"))?;
        let node = node_info(&Identity::from_pkcs8(&key)?);
        for version in SUPPORTED_PROTOCOLS {
            let listener = TcpListener::bind("127.0.0.1:0").await?;
            let address = listener.local_addr()?;
            let mut config = tls::server_config(key.clone())?;
            let info = node.for_session(version);
            if *version == LEGACY_PROTOCOL_VERSION {
                Arc::make_mut(&mut config).alpn_protocols = vec![version.as_bytes().to_vec()];
            }
            let (client, server) = tokio::join!(
                Wire::connect(address, &controller, Some(&node.device_id)),
                async {
                    let (socket, _) = listener.accept().await.map_err(wire_error)?;
                    let (mut wire, peer) = Wire::accept(socket, config, &info).await?;
                    wire.writer.send(&AuthStatus { paired: true }).await?;
                    Ok::<_, AppError>((wire, peer))
                }
            );
            let (client_wire, remote) = client?;
            let (server_wire, local) = server?;
            assert_eq!(client_wire.protocol(), *version);
            assert_eq!(server_wire.protocol(), *version);
            assert_eq!(remote.transcript, local.transcript);
            assert_eq!(
                remote.node.protocols.is_empty(),
                *version == LEGACY_PROTOCOL_VERSION
            );
            assert!(remote.paired);
        }
        Ok(())
    }

    #[tokio::test]
    async fn cnp_downgrade_strip_is_rejected() -> TestResult {
        let dir = tempfile::tempdir()?;
        let controller = load_identity(&dir.path().join("controller"))?;
        let key = load_identity_bytes(&dir.path().join("worker"))?;
        let node = node_info(&Identity::from_pkcs8(&key)?);
        for require_v02 in [true, false] {
            let listener = TcpListener::bind("127.0.0.1:0").await?;
            let address = listener.local_addr()?;
            let mut config = tls::server_config(key.clone())?;
            Arc::make_mut(&mut config).alpn_protocols =
                vec![LEGACY_PROTOCOL_VERSION.as_bytes().to_vec()];
            let (result, sent) = tokio::join!(
                Wire::connect_with_minimum(
                    address,
                    &controller,
                    Some(&node.device_id),
                    if require_v02 {
                        PROTOCOL_VERSION
                    } else {
                        LEGACY_PROTOCOL_VERSION
                    }
                ),
                async {
                    let (socket, _) = listener.accept().await.map_err(wire_error)?;
                    let stream = TlsAcceptor::from(config)
                        .accept(socket)
                        .await
                        .map_err(wire_error)?;
                    if require_v02 {
                        return Ok(());
                    }
                    let (r, w) = tokio::io::split(stream);
                    let mut wire = Wire::new(r, w);
                    let mut inconsistent = node.clone();
                    inconsistent.protocol_version = LEGACY_PROTOCOL_VERSION.into();
                    wire.writer.send(&inconsistent).await
                },
            );
            sent?;
            assert_eq!(
                result
                    .err()
                    .ok_or_else(|| io::Error::other("downgrade accepted"))?
                    .code,
                ErrorCode::CnpVersionUnsupported
            );
        }
        Ok(())
    }

    #[tokio::test]
    async fn cnp_rejects_wrong_version_proof_and_stripped_offer() -> TestResult {
        let dir = tempfile::tempdir()?;
        let controller = load_identity(&dir.path().join("controller"))?;
        let key = load_identity_bytes(&dir.path().join("worker"))?;
        let node = node_info(&Identity::from_pkcs8(&key)?).for_session(PROTOCOL_VERSION);
        for version in SUPPORTED_PROTOCOLS {
            let listener = TcpListener::bind("127.0.0.1:0").await?;
            let address = listener.local_addr()?;
            let config = tls::server_config(key.clone())?;
            let (sent, result) = tokio::join!(
                async {
                    let socket = TcpStream::connect(address).await.map_err(wire_error)?;
                    let stream = TlsConnector::from(tls::client_config(Some(&node.device_id))?)
                        .connect(ServerName::IpAddress(address.ip().into()), socket)
                        .await
                        .map_err(wire_error)?;
                    let transcript = stream
                        .get_ref()
                        .1
                        .export_keying_material([0; 32], tls::exporter(PROTOCOL_VERSION), None)
                        .map_err(|_| auth_error())?;
                    let (r, w) = tokio::io::split(stream);
                    let mut wire = Wire::new(r, w);
                    let _: NodeInfo = wire.reader.required().await?;
                    let pubkey = controller.public_key();
                    let offered = vec![PROTOCOL_VERSION.into()];
                    let signature = controller.sign(&challenge(
                        version,
                        &node.protocols,
                        b"client",
                        &transcript,
                        &pubkey,
                    ));
                    wire.writer
                        .send(&Proof {
                            pubkey,
                            signature,
                            offered,
                        })
                        .await
                },
                async {
                    let (socket, _) = listener.accept().await.map_err(wire_error)?;
                    Wire::accept(socket, config, &node).await
                }
            );
            sent?;
            assert_eq!(
                result
                    .err()
                    .ok_or_else(|| io::Error::other("invalid proof accepted"))?
                    .code,
                ErrorCode::RemoteAuthFailed
            );
        }
        Ok(())
    }

    #[tokio::test]
    async fn cnp_rpc_hello_cannot_change_the_selected_version() -> TestResult {
        let dir = tempfile::tempdir()?;
        let node = node_info(&load_identity(&dir.path().join("worker"))?);
        for (selected, advertised) in [
            (PROTOCOL_VERSION, LEGACY_PROTOCOL_VERSION),
            (LEGACY_PROTOCOL_VERSION, PROTOCOL_VERSION),
        ] {
            let (left, right) = tokio::io::duplex(4096);
            let (r, w) = tokio::io::split(left);
            let mut session = Session::new(Wire::new(r, w));
            session.set_stdio_protocol(selected);
            let (r, w) = tokio::io::split(right);
            let mut server = Wire::new(r, w);
            let (reply, sent) = tokio::join!(session.check_hello(&node), async {
                let request: CnpRequest = server.reader.required().await?;
                server
                    .writer
                    .response(
                        request.id,
                        value(NodeHello {
                            protocol: advertised.into(),
                            protocols: vec![],
                            device_id: node.device_id.clone(),
                            pubkey: node.pubkey.clone(),
                            os: node.os.clone(),
                            arch: node.arch.clone(),
                            agent_version: "irrelevant".into(),
                        }),
                    )
                    .await
            });
            sent?;
            assert_eq!(
                reply
                    .err()
                    .ok_or_else(|| io::Error::other("hello changed negotiated protocol"))?
                    .code,
                ErrorCode::CnpVersionUnsupported
            );
        }
        Ok(())
    }
}
