//! One bounded JSON request per connection. No browser CORS or DNS rebinding.
use anyhow::{anyhow, ensure, Result};
use serde_json::{json, Value};
use std::time::Duration;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    sync::{mpsc, oneshot},
    task::JoinSet,
    time::{sleep, timeout},
};
use tokio_tungstenite::tungstenite::{
    handshake::machine::TryParse,
    http::{HeaderMap, StatusCode, Uri},
};

#[derive(Clone, Copy, PartialEq)]
pub enum Port {
    Control,
    Observe,
}

pub struct Request {
    pub port: Port,
    pub uri: Uri,
    pub body: Value,
    pub response: oneshot::Sender<(StatusCode, Value)>,
}

pub async fn listen(listener: TcpListener, port: Port, send: mpsc::Sender<Request>) {
    let mut tasks = JoinSet::new();
    loop {
        tokio::select! {
            _ = send.closed() => break,
            _ = tasks.join_next(), if !tasks.is_empty() => {},
            result = listener.accept(), if tasks.len() < 32 => {
                let Ok((stream, _)) = result else {
                    sleep(Duration::from_millis(30)).await;
                    continue;
                };
                let send = send.clone();
                tasks.spawn(async move {
                    let _ = serve(stream, port, send).await;
                });
            }
        }
    }
}

async fn serve(stream: TcpStream, port: Port, send: mpsc::Sender<Request>) -> Result<()> {
    let mut stream = BufReader::new(stream);
    let (status, body) = match timeout(Duration::from_secs(3), read(&mut stream, port)).await {
        Ok(Ok((uri, body))) => {
            let (response, rx) = oneshot::channel();
            send.send(Request {
                port,
                uri,
                body,
                response,
            })
            .await
            .map_err(|_| anyhow!("stopped"))?;
            rx.await?
        }
        _ => (StatusCode::BAD_REQUEST, json!({"error":"invalid request"})),
    };
    let body = body.to_string();
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nCache-Control: no-store\r\n\
         Connection: close\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
    timeout(
        Duration::from_secs(3),
        stream.write_all(response.as_bytes()),
    )
    .await??;
    stream.shutdown().await?;
    Ok(())
}

async fn read(stream: &mut BufReader<TcpStream>, port: Port) -> Result<(Uri, Value)> {
    let raw = companion_test_gateway::proxy::headers(stream).await?;
    let end = raw
        .iter()
        .position(|b| *b == b'\n')
        .ok_or_else(|| anyhow!("no request line"))?;
    let mut line = std::str::from_utf8(&raw[..end])?.split_ascii_whitespace();
    let method = line.next();
    let uri: Uri = line
        .next()
        .ok_or_else(|| anyhow!("missing path"))?
        .parse()?;
    ensure!(
        line.next() == Some("HTTP/1.1") && line.next().is_none() && uri.authority().is_none(),
        "invalid request line"
    );
    let (_, headers) =
        HeaderMap::try_parse(&raw[end + 1..])?.ok_or_else(|| anyhow!("invalid headers"))?;
    let addr = stream.get_ref().local_addr()?.to_string();
    ensure!(
        headers.get_all("host").iter().count() == 1
            && headers["host"] == addr
            && !headers.contains_key("origin")
            && !headers.contains_key("transfer-encoding")
            && headers.get_all("content-length").iter().count() <= 1,
        "invalid headers"
    );
    let len = headers
        .get("content-length")
        .map(|v| v.to_str()?.parse().map_err(anyhow::Error::from))
        .transpose()?
        .unwrap_or(0usize);
    let mut body = Value::Null;
    match port {
        Port::Observe => ensure!(
            method == Some("GET") && len == 0 && uri.path().starts_with("/observe/"),
            "GET only"
        ),
        Port::Control => {
            ensure!(
                method == Some("POST")
                    && uri.path().starts_with("/control/")
                    && uri.query().is_none()
                    && len <= 16 * 1024,
                "POST only"
            );
            if len > 0 {
                let mut buf = vec![0; len];
                stream.read_exact(&mut buf).await?;
                body = serde_json::from_slice(&buf)?;
                ensure!(body.is_object(), "JSON object required");
            } else {
                body = json!({});
            }
        }
    }
    Ok((uri, body))
}

#[tokio::test]
async fn control_and_observe_are_disjoint_before_dispatch() -> Result<()> {
    for (port, allowed, denied) in [
        (
            Port::Control,
            "POST /control/decision",
            "GET /observe/status",
        ),
        (
            Port::Observe,
            "GET /observe/status",
            "POST /control/decision",
        ),
    ] {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let (tx, mut rx) = mpsc::channel(1);
        let task = tokio::spawn(listen(listener, port, tx));
        let request = async |verb: &str, origin: &str| -> Result<String> {
            let mut tcp = TcpStream::connect(addr).await?;
            let data = format!("{verb} HTTP/1.1\r\nHost: {addr}\r\n{origin}\r\n");
            tcp.write_all(data.as_bytes()).await?;
            let mut text = String::new();
            tcp.read_to_string(&mut text).await?;
            Ok(text)
        };
        assert!(request(denied, "").await?.starts_with("HTTP/1.1 400"));
        assert!(request(allowed, "Origin: https://example.com\r\n")
            .await?
            .starts_with("HTTP/1.1 400"));
        assert!(rx.try_recv().is_err());
        let (response, ()) = tokio::join!(request(allowed, ""), async {
            let req = rx.recv().await.unwrap();
            assert!(req.port == port);
            req.response.send((StatusCode::OK, json!({}))).unwrap();
        });
        assert!(response?.starts_with("HTTP/1.1 200"));
        drop(rx);
        task.await?;
    }
    Ok(())
}
