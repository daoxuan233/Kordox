use std::{io, net::SocketAddr, sync::Arc, time::Duration};

use arr_kernel_api::companion::{PathTag, TransportError, TransportErrorKind::*};
use rustls::ServerConfig;
use tokio::{
    net::{lookup_host, TcpListener, TcpSocket, TcpStream},
    task::JoinSet,
    time,
};
use tokio_rustls::TlsAcceptor;
use tokio_tungstenite::{
    accept_hdr_async_with_config,
    tungstenite::{
        handshake::server::{ErrorResponse, Request, Response},
        http::StatusCode,
    },
};
use tokio_util::sync::CancellationToken;
use url::{Host, Url};

use super::pipe::{self, Pipes, Socket};
use crate::{
    error,
    net::{self, BoxStream, IO_TIMEOUT},
};

const MAX_CONNECTIONS: usize = 32;

#[derive(Clone)]
pub(super) struct TailnetPlan {
    pub(super) url: Url,
    tls: Option<TlsAcceptor>,
}

impl TailnetPlan {
    pub(super) fn parse(
        url: &str,
        tls: Option<&Arc<ServerConfig>>,
    ) -> Result<Self, TransportError> {
        let url = net::endpoint(url, &["wss", "ws"], "invalid Tailnet WebSocket URL")?;
        let tls = if url.scheme() == "wss" {
            match url.host() {
                Some(Host::Ipv4(ip)) if ip.is_unspecified() || ip.is_multicast() => {
                    return Err(error(
                        ConfigInvalid,
                        "Tailnet requires a specific local address",
                    ));
                }
                Some(Host::Ipv6(ip)) if ip.is_unspecified() || ip.is_multicast() => {
                    return Err(error(
                        ConfigInvalid,
                        "Tailnet requires a specific local address",
                    ));
                }
                _ => {}
            }
            Some(TlsAcceptor::from(
                tls.ok_or_else(|| error(Unavailable, "Tailnet TLS identity is not configured"))?
                    .clone(),
            ))
        } else {
            if net::loopback_ip(&url).is_none() {
                return Err(error(ConfigInvalid, "plaintext WebSocket is loopback-only"));
            }
            None
        };
        Ok(Self { url, tls })
    }

    pub(super) fn same_bind(&self, other: &Self) -> bool {
        self.url.host() == other.url.host() && net::port(&self.url) == net::port(&other.url)
    }

    pub(super) async fn bind(&self) -> Result<TcpListener, TransportError> {
        time::timeout(IO_TIMEOUT, async {
            let port = net::port(&self.url);
            if let Some(ip) = net::loopback_ip(&self.url) {
                return bind(SocketAddr::new(ip, port));
            }
            let mut last_error =
                io::Error::new(io::ErrorKind::AddrNotAvailable, "no local address");
            for addr in lookup_host((net::host(&self.url), port)).await? {
                match bind(addr) {
                    Ok(listener) => return Ok(listener),
                    Err(err) => last_error = err,
                }
            }
            Err(last_error)
        })
        .await
        .map_err(|_| error(Unavailable, "Tailnet bind timed out"))?
        .map_err(|_| error(Unavailable, "Tailnet listener could not bind"))
    }

    #[allow(clippy::result_large_err)] // Required by the WebSocket handshake callback.
    async fn accept(&self, stream: TcpStream) -> Option<Socket> {
        let _ = stream.set_nodelay(true);
        let stream: BoxStream = match &self.tls {
            Some(tls) => Box::new(tls.accept(stream).await.ok()?),
            None => Box::new(stream),
        };
        let expected = net::path_and_query(&self.url);
        accept_hdr_async_with_config(
            stream,
            |req: &Request, res: Response| {
                if req
                    .uri()
                    .path_and_query()
                    .is_some_and(|path| path.as_str() == expected)
                {
                    Ok(res)
                } else {
                    let mut rejection = ErrorResponse::new(None);
                    *rejection.status_mut() = StatusCode::NOT_FOUND;
                    Err(rejection)
                }
            },
            Some(pipe::ws_config()),
        )
        .await
        .ok()
    }
}

fn bind(addr: SocketAddr) -> io::Result<TcpListener> {
    let socket = if addr.is_ipv4() {
        TcpSocket::new_v4()?
    } else {
        TcpSocket::new_v6()?
    };
    #[cfg(unix)]
    socket.set_reuseaddr(true)?;
    // Accepted sockets inherit SO_KEEPALIVE. The WebSocket heartbeat supplies
    // the shorter deadline independently of the OS keepalive timers.
    socket.set_keepalive(true)?;
    socket.bind(addr)?;
    socket.listen(1024)
}

pub(super) async fn serve(
    plan: TailnetPlan,
    listener: Arc<TcpListener>,
    pipes: Arc<Pipes>,
    stop: CancellationToken,
) {
    let mut peers = JoinSet::new();
    loop {
        tokio::select! {
            biased;
            _ = stop.cancelled() => break,
            _ = pipes.draining.cancelled() => break,
            _ = peers.join_next(), if !peers.is_empty() => {}
            result = listener.accept(), if peers.len() < MAX_CONNECTIONS => {
                let Ok((stream, _)) = result else {
                    time::sleep(Duration::from_millis(100)).await;
                    continue;
                };
                let stop = stop.child_token();
                let pipes = pipes.clone();
                let plan = plan.clone();
                peers.spawn(async move {
                    let accepted = tokio::select! {
                        biased;
                        _ = stop.cancelled() => return,
                        _ = pipes.draining.cancelled() => return,
                        result = time::timeout(IO_TIMEOUT, plan.accept(stream)) => result,
                    };
                    if let Ok(Some(socket)) = accepted {
                        pipes.run(socket, PathTag::Tailnet, None, stop, None).await;
                    }
                });
            }
        }
    }
    drop(listener);
    while peers.join_next().await.is_some() {}
}
