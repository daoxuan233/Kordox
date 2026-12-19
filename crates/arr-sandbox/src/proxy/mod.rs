//! Bounded HTTP CONNECT only. The proxy is not itself an OS network boundary.

mod policy;

pub use policy::ConnectPolicy;

use std::{
    io,
    net::{Ipv4Addr, SocketAddr},
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{copy_bidirectional, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{lookup_host, TcpListener, TcpStream},
    task::{JoinHandle, JoinSet},
    time::timeout,
};

pub const MAX_HEADER_BYTES: usize = 8 * 1024;
const MAX_CONNECTIONS: usize = 64;
const SETUP_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
pub enum DenyReason {
    Method,
    Target,
    Headers,
    HeaderTooLarge,
    Timeout,
    Host,
    Port,
    Dns,
    Address,
    Upstream,
}

/// Never include raw request lines, header values or tunnel bytes in audit data.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Denial {
    pub reason: DenyReason,
    pub host: Option<String>,
    pub port: Option<u16>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConnectEvent {
    Allowed { host: String, port: u16 },
    Denied(Denial),
}

pub struct ConnectProxy {
    policy: ConnectPolicy,
    audit_span: tracing::Span,
    on_event: Box<dyn Fn(ConnectEvent) + Send + Sync>,
}

/// Dropping the listener cancels both acceptance and its owned tunnels.
pub struct ProxyHandle {
    pub addr: SocketAddr,
    task: JoinHandle<()>,
}

#[cfg(target_os = "macos")]
impl ProxyHandle {
    pub(crate) fn is_finished(&self) -> bool {
        self.task.is_finished()
    }
}

impl Drop for ProxyHandle {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl ConnectProxy {
    pub fn new(policy: ConnectPolicy, on_denied: impl Fn(Denial) + Send + Sync + 'static) -> Self {
        Self::with_audit(policy, move |event| {
            if let ConnectEvent::Denied(denial) = event {
                on_denied(denial);
            }
        })
    }

    pub fn with_audit(
        policy: ConnectPolicy,
        on_event: impl Fn(ConnectEvent) + Send + Sync + 'static,
    ) -> Self {
        Self {
            policy,
            audit_span: tracing::Span::current(),
            on_event: Box::new(on_event),
        }
    }

    fn audit(&self, event: ConnectEvent) {
        let (outcome, host, port, reason) = match &event {
            ConnectEvent::Allowed { host, port } => {
                ("allowed", Some(host.as_str()), Some(*port), None)
            }
            ConnectEvent::Denied(d) => ("denied", d.host.as_deref(), d.port, Some(d.reason)),
        };
        // The desktop subscriber collects this target. Carry the preparation
        // span into spawned tunnels, never the raw authority or request bytes.
        const TARGET: &str = "arrangement_studio::audit::network";
        if tracing::enabled!(target: TARGET, tracing::Level::INFO) {
            tracing::info!(target: TARGET, parent: &self.audit_span,
                action = "proxy.connect", outcome, host, port, ?reason);
        } else {
            // Standalone asnode has no tracing subscriber; stdout carries CNP.
            use std::io::Write;
            let record = serde_json::json!({
                "action": "proxy.connect", "outcome": outcome, "host": host,
                "port": port, "reason": reason,
            });
            let _ = writeln!(io::stderr().lock(), "{record}");
        }
        (self.on_event)(event);
    }

    pub async fn bind(self) -> io::Result<ProxyHandle> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let addr = listener.local_addr()?;
        let proxy = Arc::new(self);
        let task = tokio::spawn(async move {
            let mut tunnels = JoinSet::new();
            loop {
                tokio::select! {
                    _ = tunnels.join_next(), if !tunnels.is_empty() => {}
                    accepted = listener.accept(), if tunnels.len() < MAX_CONNECTIONS => {
                        let Ok((stream, _)) = accepted else {
                            tracing::warn!("Sandbox proxy listener stopped");
                            break;
                        };
                        let proxy = Arc::clone(&proxy);
                        tunnels.spawn(async move {
                            let _ = proxy.serve_stream(stream).await;
                        });
                    }
                }
            }
        });
        Ok(ProxyHandle { addr, task })
    }

    /// P2 can hand the identical parser a connection from the mounted Unix socket.
    pub async fn serve_stream<S>(&self, mut client: S) -> io::Result<()>
    where
        S: AsyncRead + AsyncWrite + Unpin,
    {
        let mut buffer = vec![0; MAX_HEADER_BYTES];
        let mut target = None;
        let setup = async {
            let (end, used) = read_head(&mut client, &mut buffer).await?;
            let (host, port) = parse_head(&buffer[..end])?;
            target = Some((host.clone(), port));
            self.policy.check_target(&host, port)?;

            // Keep localhost local. An absolute DNS name avoids implicit
            // resolver search domains for all other hosts.
            let answers = if host == "localhost" {
                vec![SocketAddr::from((Ipv4Addr::LOCALHOST, port))]
            } else {
                lookup_host((format!("{host}."), port))
                    .await
                    .map_err(|_| DenyReason::Dns)?
                    .collect()
            };
            if !self.policy.allows_answers(&host, port, &answers) {
                return Err(DenyReason::Address);
            }
            let upstream = TcpStream::connect(answers.as_slice())
                .await
                .map_err(|_| DenyReason::Upstream)?;
            Ok((upstream, end, used, host, port))
        };
        let result = timeout(SETUP_TIMEOUT, setup)
            .await
            .unwrap_or(Err(DenyReason::Timeout));
        match result {
            Ok((mut upstream, end, used, host, port)) => {
                self.audit(ConnectEvent::Allowed { host, port });
                client
                    .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                    .await?;
                // Preserve early tunnel bytes read together with the header.
                upstream.write_all(&buffer[end..used]).await?;
                copy_bidirectional(&mut client, &mut upstream).await?;
                Ok(())
            }
            Err(reason) => {
                let (host, port) = target.unzip();
                self.audit(ConnectEvent::Denied(Denial { reason, host, port }));
                let status = match reason {
                    DenyReason::Method => "405 Method Not Allowed",
                    DenyReason::Headers | DenyReason::Target => "400 Bad Request",
                    DenyReason::HeaderTooLarge => "431 Request Header Fields Too Large",
                    DenyReason::Timeout => "408 Request Timeout",
                    DenyReason::Dns | DenyReason::Upstream => "502 Bad Gateway",
                    _ => "403 Forbidden",
                };
                let response =
                    format!("HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
                client.write_all(response.as_bytes()).await?;
                client.shutdown().await
            }
        }
    }
}

async fn read_head<S: AsyncRead + Unpin>(
    client: &mut S,
    buffer: &mut [u8],
) -> Result<(usize, usize), DenyReason> {
    let mut used: usize = 0;
    while used < buffer.len() {
        let start = used.saturating_sub(3);
        let count = client
            .read(&mut buffer[used..])
            .await
            .map_err(|_| DenyReason::Headers)?;
        if count == 0 {
            return Err(DenyReason::Headers);
        }
        used += count;
        if let Some(index) = buffer[start..used]
            .windows(4)
            .position(|s| s == b"\r\n\r\n")
        {
            return Ok((start + index + 4, used));
        }
    }
    Err(DenyReason::HeaderTooLarge)
}

fn parse_head(head: &[u8]) -> Result<(String, u16), DenyReason> {
    let text = std::str::from_utf8(head).map_err(|_| DenyReason::Headers)?;
    let mut lines = text
        .strip_suffix("\r\n\r\n")
        .ok_or(DenyReason::Headers)?
        .split("\r\n");
    let mut line = lines.next().ok_or(DenyReason::Headers)?.split(' ');
    if line.next() != Some("CONNECT") {
        return Err(DenyReason::Method);
    }
    let target = policy::authority(line.next().ok_or(DenyReason::Target)?)?;
    if !matches!(line.next(), Some("HTTP/1.0" | "HTTP/1.1")) || line.next().is_some() {
        return Err(DenyReason::Headers);
    }
    let mut seen_host = false;
    for header in lines {
        let (name, value) = header.split_once(':').ok_or(DenyReason::Headers)?;
        if name.is_empty()
            || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            || value.bytes().any(|b| b.is_ascii_control() && b != b'\t')
            || name.eq_ignore_ascii_case("transfer-encoding")
            || (name.eq_ignore_ascii_case("content-length") && value.trim() != "0")
        {
            return Err(DenyReason::Headers);
        }
        if name.eq_ignore_ascii_case("host") {
            if seen_host || policy::authority(value.trim())? != target {
                return Err(DenyReason::Headers);
            }
            seen_host = true;
        }
    }
    Ok(target)
}

#[cfg(test)]
mod tests {
    use super::*;
    use arr_kernel_api::sandbox::OPEN_PROXY_RULE;

    #[test]
    fn open_is_not_an_allowlist_rule_or_a_private_network_exception() -> io::Result<()> {
        let rules = [OPEN_PROXY_RULE.to_owned()];
        assert!(ConnectPolicy::allowlist(&rules).is_err());
        assert!(ConnectPolicy::new(&[rules[0].clone(), "api.example".into()]).is_err());
        let mut open = ConnectPolicy::new(&rules)?;
        let public = SocketAddr::from(([1, 1, 1, 1], 443));
        let local = SocketAddr::from((Ipv4Addr::LOCALHOST, 443));
        assert!(open.allows_answers("any.example", 443, &[public]));
        assert!(!open.allows_answers("any.example", 443, &[public, local]));
        assert!(open.allow_private_endpoint("localhost", local).is_err());
        assert!(!open.allows_host("127.0.0.1"));
        assert_eq!(open.check_target("any.example", 80), Err(DenyReason::Port));
        Ok(())
    }

    #[tokio::test]
    async fn both_decisions_emit_only_the_normalized_target(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let addr = listener.local_addr()?;
        let mut policy = ConnectPolicy::new(&["localhost".into()])?;
        policy.allow_private_endpoint("localhost", addr)?;
        let (tx, rx) = std::sync::mpsc::channel();
        let proxy = ConnectProxy::with_audit(policy, move |event| {
            let _ = tx.send(event);
        });
        let handle = proxy.bind().await?;
        for (host, status) in [("Other.Example", "403"), ("Localhost.", "200")] {
            let mut client = TcpStream::connect(handle.addr).await?;
            client
                .write_all(
                    format!(
                        "CONNECT {host}:{} HTTP/1.1\r\nX-Test: not logged\r\n\r\n",
                        addr.port()
                    )
                    .as_bytes(),
                )
                .await?;
            let mut response = [0; 12];
            timeout(SETUP_TIMEOUT, client.read_exact(&mut response)).await??;
            assert_eq!(&response[9..], status.as_bytes());
        }
        assert_eq!(
            rx.try_recv()?,
            ConnectEvent::Denied(Denial {
                reason: DenyReason::Host,
                host: Some("other.example".into()),
                port: Some(addr.port())
            })
        );
        assert_eq!(
            rx.try_recv()?,
            ConnectEvent::Allowed {
                host: "localhost".into(),
                port: addr.port()
            }
        );
        assert!(rx.try_recv().is_err());
        Ok(())
    }
}
