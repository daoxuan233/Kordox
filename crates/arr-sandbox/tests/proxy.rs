#![forbid(unsafe_code)]
#![deny(deprecated_safe_2024)]
#![deny(clippy::unwrap_used, clippy::expect_used)]

use arr_sandbox::proxy::{ConnectPolicy, ConnectProxy, Denial, DenyReason, MAX_HEADER_BYTES};
use std::{
    io,
    net::{Ipv4Addr, Ipv6Addr, SocketAddr},
    sync::mpsc,
    time::Duration,
};
use tokio::{
    io::{duplex, AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::timeout,
};

type Result = std::result::Result<(), Box<dyn std::error::Error>>;
const DEADLINE: Duration = Duration::from_secs(5);

fn rules() -> io::Result<ConnectPolicy> {
    ConnectPolicy::new(&[
        "API.Example.".into(),
        "*.packages.example".into(),
        ".mirror.example".into(),
    ])
}

#[test]
fn rules_match_dns_labels_not_substrings_or_authorities() -> Result {
    let policy = rules()?;
    for name in [
        "api.example",
        "Api.Example.",
        "a.b.PACKAGES.example.",
        "a.mirror.example",
    ] {
        assert!(policy.allows_host(name), "{name}");
    }
    for name in [
        "api.example.evil",
        "x.api.example",
        "packages.example",
        "fakepackages.example",
        "a..packages.example",
        "api.example..",
        "api.example:443",
        "api.example/path",
        "user@api.example",
        "api.example%00",
        "api.example\\other",
        "api.example ",
        "api.ex\u{e4}mple",
        "a.-bad.packages.example",
    ] {
        assert!(!policy.allows_host(name), "{name}");
    }
    for rule in [
        "",
        "*",
        "*.*.example",
        "api.example:443",
        "api.example/x",
        "203.0.113.1",
        "203.1",
        "0xcb007101",
        "3405803777",
        "[::1]",
        "::1",
    ] {
        assert!(ConnectPolicy::new(&[rule.into()]).is_err(), "{rule}");
    }
    Ok(())
}

#[test]
fn dns_rebinding_rejects_mixed_answers_and_pins_any_exception() -> Result {
    let mut policy = rules()?;
    let public = SocketAddr::from((Ipv4Addr::new(1, 1, 1, 1), 443));
    let loopback = SocketAddr::from((Ipv4Addr::LOCALHOST, 443));
    assert!(policy.allows_answers("api.example", 443, &[public]));
    assert!(!policy.allows_answers("api.example", 443, &[]));
    assert!(!policy.allows_answers("api.example", 80, &[public]));
    assert!(!policy.allows_answers("other.example", 443, &[public]));
    for address in [
        loopback,
        SocketAddr::from((Ipv4Addr::UNSPECIFIED, 443)),
        SocketAddr::from((Ipv4Addr::new(10, 0, 0, 1), 443)),
        SocketAddr::from((Ipv4Addr::new(169, 254, 1, 2), 443)),
        SocketAddr::from((Ipv4Addr::LOCALHOST.to_ipv6_mapped(), 443)),
        SocketAddr::from((Ipv6Addr::LOCALHOST, 443)),
        SocketAddr::from((Ipv6Addr::UNSPECIFIED, 443)),
        SocketAddr::from((Ipv6Addr::new(0xfe80, 0, 0, 0, 0, 0, 0, 1), 443)),
        SocketAddr::from((Ipv6Addr::new(0xfd00, 0, 0, 0, 0, 0, 0, 1), 443)),
    ] {
        assert!(!policy.allows_answers("api.example", 443, &[public, address]));
    }
    assert!(policy
        .allow_private_endpoint("other.example", loopback)
        .is_err());
    policy.allow_private_endpoint("api.example", loopback)?;
    assert!(policy.allows_answers("API.EXAMPLE.", 443, &[loopback]));
    assert!(!policy.allows_answers("x.mirror.example", 443, &[loopback]));
    Ok(())
}

fn audited(policy: ConnectPolicy) -> (ConnectProxy, mpsc::Receiver<Denial>) {
    let (tx, rx) = mpsc::channel();
    let proxy = ConnectProxy::new(policy, move |event| {
        let _ = tx.send(event);
    });
    (proxy, rx)
}

async fn exchange(addr: SocketAddr, request: &str) -> io::Result<String> {
    let mut stream = TcpStream::connect(addr).await?;
    stream.write_all(request.as_bytes()).await?;
    let mut response = String::new();
    stream.read_to_string(&mut response).await?;
    Ok(response)
}

#[tokio::test]
async fn rt05_loopback_denials_are_structured_and_close_the_connection() -> Result {
    let (proxy, events) = audited(rules()?);
    let handle = proxy.bind().await?;
    assert!(handle.addr.ip().is_loopback());
    assert_ne!(handle.addr.port(), 0);
    for (line, status, reason) in [
        ("GET /", "405", DenyReason::Method),
        ("POST api.example:443", "405", DenyReason::Method),
        ("CONNECT Blocked.Example.:443", "403", DenyReason::Host),
        ("CONNECT api.example:80", "403", DenyReason::Port),
        ("CONNECT 203.0.113.1:443", "400", DenyReason::Target),
        ("CONNECT [::1]:443", "400", DenyReason::Target),
        ("CONNECT api.example:443:80", "400", DenyReason::Target),
        ("CONNECT api.example:443/x", "400", DenyReason::Target),
        ("CONNECT api.example:0443", "400", DenyReason::Target),
        ("CONNECT api.example:65536", "400", DenyReason::Target),
        ("CONNECT api.example:0", "400", DenyReason::Target),
        ("CONNECT api.example", "400", DenyReason::Target),
    ] {
        let request = format!("{line} HTTP/1.1\r\nX-Test: ignored\r\n\r\n");
        let reply = timeout(DEADLINE, exchange(handle.addr, &request)).await??;
        assert!(reply.starts_with(&format!("HTTP/1.1 {status} ")), "{line}");
        let event = events.try_recv()?;
        assert_eq!(event.reason, reason);
        if reason == DenyReason::Host {
            assert_eq!(event.host.as_deref(), Some("blocked.example"));
            assert_eq!(event.port, Some(443));
        }
    }
    assert!(events.try_recv().is_err());
    Ok(())
}

#[tokio::test]
async fn header_cap_includes_delimiter_and_never_waits_for_overflow_terminator() -> Result {
    let (proxy, events) = audited(rules()?);
    for (extra, reason) in [(0, DenyReason::Host), (1, DenyReason::HeaderTooLarge)] {
        let mut request = "CONNECT outside.example:443 HTTP/1.1\r\nX: ".to_owned();
        let padding = MAX_HEADER_BYTES + extra - request.len() - 4;
        request.push_str(&"a".repeat(padding));
        request.push_str("\r\n\r\n");
        let (mut client, stream) = duplex(MAX_HEADER_BYTES * 2);
        client.write_all(request.as_bytes()).await?;
        timeout(DEADLINE, proxy.serve_stream(stream)).await??;
        let mut reply = String::new();
        client.read_to_string(&mut reply).await?;
        assert_eq!(events.try_recv()?.reason, reason);
        assert!(reply.starts_with(if extra == 0 {
            "HTTP/1.1 403"
        } else {
            "HTTP/1.1 431"
        }));
    }
    let (mut client, stream) = duplex(MAX_HEADER_BYTES);
    client.write_all(&vec![b'x'; MAX_HEADER_BYTES]).await?;
    timeout(DEADLINE, proxy.serve_stream(stream)).await??;
    assert_eq!(events.try_recv()?.reason, DenyReason::HeaderTooLarge);
    Ok(())
}

#[tokio::test]
async fn ambiguous_headers_and_local_dns_results_are_denied() -> Result {
    let (proxy, events) = audited(ConnectPolicy::new(&["localhost".into()])?);
    let handle = proxy.bind().await?;
    for header in [
        "Host: other.example:443",
        "Host: localhost:443\r\nHost: localhost:443",
        "Transfer-Encoding: chunked",
        "Content-Length: 1",
        "Broken",
        " folded: value",
    ] {
        let request = format!("CONNECT localhost:443 HTTP/1.1\r\n{header}\r\n\r\n");
        let reply = timeout(DEADLINE, exchange(handle.addr, &request)).await??;
        assert!(reply.starts_with("HTTP/1.1 400"));
        assert_eq!(events.try_recv()?.reason, DenyReason::Headers);
    }
    let request = "CONNECT localhost:443 HTTP/1.1\r\n\r\n";
    let reply = timeout(DEADLINE, exchange(handle.addr, request)).await??;
    assert!(reply.starts_with("HTTP/1.1 403"));
    assert_eq!(events.try_recv()?.reason, DenyReason::Address);
    Ok(())
}

#[tokio::test]
async fn probe_exception_is_scoped_to_one_proxy_and_one_loopback_port() -> Result {
    let allowed = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let other = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let mut rules = ConnectPolicy::new(&["localhost".into()])?;
    rules.allow_private_endpoint("localhost", allowed.local_addr()?)?;
    let (probe, probe_events) = audited(rules);
    let (span, span_events) = audited(ConnectPolicy::new(&["localhost".into()])?);
    let probe = probe.bind().await?;
    let span = span.bind().await?;
    assert_ne!(probe.addr, span.addr);
    for (proxy, target, events) in [
        (&probe, &other, &probe_events),
        (&span, &allowed, &span_events),
    ] {
        assert_eq!(proxy.addr.ip(), Ipv4Addr::LOCALHOST);
        let port = target.local_addr()?.port();
        let request = format!("CONNECT localhost:{port} HTTP/1.1\r\n\r\n");
        let response = timeout(DEADLINE, exchange(proxy.addr, &request)).await??;
        assert!(response.starts_with("HTTP/1.1 403 "));
        let denial = events.try_recv()?;
        assert_eq!(denial.reason, DenyReason::Port);
        assert_eq!(denial.port, Some(port));
    }
    Ok(())
}

#[tokio::test]
async fn explicit_local_exception_tunnels_early_bytes_in_both_directions() -> Result {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let addr = listener.local_addr()?;
    let mut policy = ConnectPolicy::new(&["localhost".into()])?;
    policy.allow_private_endpoint("localhost", addr)?;
    let (proxy, events) = audited(policy);
    let handle = proxy.bind().await?;
    let upstream = async {
        let (mut stream, _) = listener.accept().await?;
        let mut bytes = [0; 4];
        stream.read_exact(&mut bytes).await?;
        assert_eq!(&bytes, b"ping");
        stream.write_all(b"pong").await
    };
    let client = async {
        let port = addr.port();
        let request =
            format!("CONNECT Localhost.:{port} HTTP/1.1\r\nHost: localhost:{port}\r\n\r\nping");
        let response = exchange(handle.addr, &request).await?;
        assert_eq!(response, "HTTP/1.1 200 Connection Established\r\n\r\npong");
        Ok::<_, io::Error>(())
    };
    timeout(DEADLINE, async { tokio::try_join!(upstream, client) }).await??;
    assert!(events.try_recv().is_err());
    Ok(())
}
