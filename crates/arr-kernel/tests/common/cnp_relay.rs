use std::{net::SocketAddr, path::Path};

use arr_cnp::{
    crypto::Identity,
    error::AppError,
    node::{BundleAck, BundlePut, BUNDLE_ACK, BUNDLE_PUT},
    rpc::{CnpRequest, SANDBOX_PROTOCOL_VERSION},
};
use arr_kernel::transport::wire::{
    tls,
    wire::{response_result, AuthStatus, Wire},
};
use arr_kernel_api::context::{ContextAck, ContextPart};
use serde_json::Value;
use tokio::{net::TcpListener, task::JoinHandle};

#[derive(Debug, PartialEq, Eq)]
pub enum Trace {
    Protocol(&'static str),
    Bitmap(Vec<bool>),
    Part(String),
    Dropped(String),
}

/// A TLS-terminating test relay drops a chunk after the requested context
/// chunk (or after the first Git bundle chunk) reached the real paired node.
pub async fn relay(
    node: SocketAddr,
    root: &Path,
    identity: Identity,
    pin: String,
    context_after: Option<&str>,
) -> Result<(SocketAddr, JoinHandle<Result<Vec<Trace>, AppError>>), Box<dyn std::error::Error>> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let config = tls::server_config(std::fs::read(root.join("node.pkcs8"))?)?;
    let context_after = context_after.map(str::to_owned);
    let task = tokio::spawn(async move {
        let mut trace = Vec::new();
        for attempt in 0..2 {
            let (socket, _) = listener
                .accept()
                .await
                .map_err(arr_kernel::transport::wire::io_error("test TCP accept"))?;
            let (mut upstream, node_peer) = Wire::connect(node, &identity, Some(&pin)).await?;
            assert!(node_peer.paired);
            let (mut client, controller) =
                Wire::accept(socket, config.clone(), &node_peer.node).await?;
            assert_eq!(controller.id, identity.fingerprint());
            assert_eq!(upstream.protocol(), SANDBOX_PROTOCOL_VERSION);
            trace.push(Trace::Protocol(client.protocol()));
            client.writer.send(&AuthStatus { paired: true }).await?;
            let mut drop_next = false;
            let mut bitmap = None;
            loop {
                tokio::select! {
                    request = client.reader.recv::<CnpRequest>() => {
                        let Some(request) = closed(request)? else { break; };
                        let part = if request.method == BUNDLE_PUT {
                            if context_after.is_some() && request.params.get("key").is_some() {
                                if request.params.get("manifest").is_some() {
                                    bitmap = Some(request.id);
                                    None
                                } else {
                                    let part: ContextPart = arr_kernel::transport::wire::wire::parse(request.params.clone())?;
                                    Some((part.hash, part.done))
                                }
                            } else if context_after.is_none() {
                                let put: BundlePut = arr_kernel::transport::wire::wire::parse(request.params.clone())?;
                                put.chunk.map(|chunk| (chunk.index.to_string(), true))
                            } else {
                                None
                            }
                        } else {
                            if request.method == BUNDLE_ACK { bitmap = Some(request.id); }
                            None
                        };
                        if let Some((part, done)) = part {
                            if attempt == 0 && drop_next {
                                trace.push(Trace::Dropped(part));
                                break;
                            }
                            drop_next = done && context_after.as_ref().is_none_or(|hash| hash == &part);
                            trace.push(Trace::Part(part));
                        }
                        upstream.writer.send(&request).await?;
                    }
                    reply = upstream.reader.recv::<Value>() => {
                        let Some(reply) = closed(reply)? else { break; };
                        if let Some(id) = bitmap.filter(|id| reply.get("id").and_then(Value::as_u64) == Some(*id)) {
                            let reply = arr_kernel::transport::wire::wire::parse(reply.clone())?;
                            let received = if context_after.is_some() {
                                response_result::<ContextAck>(id, reply)?.received
                            } else {
                                response_result::<BundleAck>(id, reply)?.received
                            };
                            trace.push(Trace::Bitmap(received));
                            bitmap = None;
                        }
                        client.writer.send(&reply).await?;
                    }
                }
            }
        }
        Ok(trace)
    });
    Ok((address, task))
}

fn closed<T>(message: Result<Option<T>, AppError>) -> Result<Option<T>, AppError> {
    match message {
        Err(error) if error.code == arr_cnp::error::ErrorCode::RemoteNodeOffline => Ok(None),
        result => result,
    }
}
