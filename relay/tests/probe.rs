#![forbid(unsafe_code)]

use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::SinkExt;
use kordox_relay::{probe, Config, Relay, Stats, SystemClock};
use std::{
    net::SocketAddr,
    process::{Command, Output},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};
use tokio_tungstenite::{
    accept_hdr_async,
    tungstenite::{
        handshake::{
            derive_accept_key,
            server::{Request, Response},
        },
        http::{header::SEC_WEBSOCKET_PROTOCOL, HeaderValue},
        protocol::{frame::coding::CloseCode, CloseFrame},
        Message,
    },
};

const PROTOCOL: &str = "kordox-relay.v1";
const ACCEPT_SLOT: &str = "............................";
const SWITCHING: &str = "HTTP/1.1 101 Switching Protocols\r\n\
    cONNECTION: keep-alive, Upgrade\r\nUpGrAdE: WebSocket\r\n\
    sEc-WeBsOcKeT-aCcEpT: ............................\r\n\
    sEc-WeBsOcKeT-pRoToCoL:\tkordox-relay.v1 \r\n";
const CLOSE: &[u8] = b"\x88\x02\x11\x30";

fn binary() -> Command {
    Command::new(env!("CARGO_BIN_EXE_kordox-relay"))
}

async fn run(addr: SocketAddr, expected: i32) {
    let start = Instant::now();
    let output = tokio::task::spawn_blocking(move || {
        binary()
            .args(["--probe", &addr.to_string()])
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    assert!(
        start.elapsed() < Duration::from_secs(3),
        "probe exceeded deadline margin"
    );
    assert_exit(output, expected);
}

fn assert_exit(output: Output, expected: i32) {
    assert_eq!(output.status.code(), Some(expected));
    if expected == 2 {
        assert!(output.stderr.starts_with(b"Usage: "));
        let text = String::from_utf8(output.stderr).unwrap();
        assert!(!text.contains("127.0.0.1") && !text.contains("::1"));
    } else {
        assert!(output.stderr.is_empty());
    }
    assert!(output.stdout.is_empty());
}

async fn listener() -> (TcpListener, SocketAddr) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    (listener, addr)
}

async fn read_request(stream: &mut TcpStream) -> String {
    let mut request = Vec::new();
    while !request.ends_with(b"\r\n\r\n") {
        request.push(stream.read_u8().await.unwrap());
    }
    String::from_utf8(request).unwrap()
}

async fn raw_server<T>(serve: impl AsyncFnOnce(TcpStream, String) -> T) -> (bool, T) {
    let (listener, addr) = listener().await;
    let server = tokio::time::timeout(Duration::from_secs(3), async {
        let (mut stream, _) = listener.accept().await.unwrap();
        stream.set_nodelay(true).unwrap();
        let request = read_request(&mut stream).await;
        assert!(request.starts_with("GET /v1/mailbox/! HTTP/1.1\r\n"));
        assert!(request.contains("\r\nHost: relay-probe.local\r\n"));
        assert!(request.contains("\r\nSec-WebSocket-Protocol: kordox-relay.v1\r\n"));
        assert!(!request.contains(&addr.ip().to_string()));
        let key = request
            .lines()
            .find_map(|line| line.strip_prefix("Sec-WebSocket-Key: "))
            .unwrap()
            .to_owned();
        assert_eq!(STANDARD.decode(&key).unwrap().len(), 16);
        serve(stream, key).await
    });
    let (result, served) = tokio::join!(probe(addr), server);
    (result, served.expect("raw server exceeded deadline"))
}

async fn raw_probe(headers: &str, frame: &[u8]) -> bool {
    raw_server(async |mut stream, key| {
        stream
            .write_all(&response(headers, &key, frame))
            .await
            .unwrap();
        let _ = stream.shutdown().await;
        // Match the relay's half-close: keep reading while the client replies.
        let _ = tokio::io::copy(&mut stream, &mut tokio::io::sink()).await;
    })
    .await
    .0
}

fn response(headers: &str, key: &str, frame: &[u8]) -> Vec<u8> {
    let accept = derive_accept_key(key.as_bytes());
    [
        headers.replace(ACCEPT_SLOT, &accept).as_bytes(),
        b"\r\n",
        frame,
    ]
    .concat()
}

async fn assert_masked_close(stream: &mut TcpStream, payload: &[u8]) {
    let mut header = [0; 6];
    stream.read_exact(&mut header).await.unwrap();
    assert_eq!(header[..2], [0x88, 0x80 | payload.len() as u8]);
    let mut masked = vec![0; payload.len()];
    stream.read_exact(&mut masked).await.unwrap();
    for (i, byte) in masked.iter_mut().enumerate() {
        *byte ^= header[2 + i % 4];
    }
    assert_eq!(masked, payload);
}

#[tokio::test]
async fn accepts_buffered_and_split_upgrades_with_close() {
    assert!(raw_probe(SWITCHING, CLOSE).await);
    let (passed, ()) = raw_server(async |mut stream, key| {
        let close = b"\x88\x04\x11\x30ok";
        let bytes = response(SWITCHING, &key, close);
        let header_end = bytes.len() - close.len();
        for chunk in [
            &bytes[..header_end - 1],
            &bytes[header_end - 1..header_end + 1],
            &close[1..3],
            &close[3..],
        ] {
            stream.write_all(chunk).await.unwrap();
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_masked_close(&mut stream, &close[2..]).await;
        stream.shutdown().await.unwrap();
    })
    .await;
    assert!(passed);

    let mut longest = vec![0x88, 125, 0x11, 0x30];
    longest.resize(127, b'a');
    assert!(raw_probe(SWITCHING, &longest).await);
}

#[tokio::test]
async fn enforces_header_limit_and_exact_upgrade_values() {
    let prefix = format!("{SWITCHING}X-Padding: ");
    let padding = "a".repeat(8 * 1024 - prefix.len() - 4);
    assert!(raw_probe(&format!("{prefix}{padding}\r\n"), CLOSE).await);
    for reason in ["", "Switching\tProtocols"] {
        assert!(raw_probe(&SWITCHING.replace("Switching Protocols", reason), CLOSE).await);
    }
    for invalid in [
        format!("{prefix}{padding}a\r\n"),
        format!("{SWITCHING}Sec-WebSocket-Accept: {ACCEPT_SLOT}\r\n"),
        SWITCHING.replace(ACCEPT_SLOT, "incorrect"),
        SWITCHING.replace(PROTOCOL, "kordox-relay.v1, kordox-relay.v1"),
        SWITCHING.replace("WebSocket\r\n", "not-websocket\r\n"),
        SWITCHING.replace("WebSocket\r\n", "WebSocket, h2c\r\n"),
        format!("{SWITCHING}Upgrade: websocket\r\n"),
        format!("{SWITCHING}Sec-WebSocket-Extensions: permessage-deflate\r\n"),
        SWITCHING.replace(" Switching Protocols", ""),
        SWITCHING.replace("101", "1010"),
        SWITCHING.replace("Switching Protocols", "Switching\x00Protocols"),
        SWITCHING.replace("Switching Protocols", "Switching\x7fProtocols"),
    ] {
        assert!(!raw_probe(&invalid, CLOSE).await, "accepted {invalid:?}");
    }
}

#[tokio::test]
async fn rejects_a_full_unterminated_header_without_waiting_for_eof() {
    let start = Instant::now();
    let (passed, ()) = raw_server(async |mut stream, key| {
        let accept = derive_accept_key(key.as_bytes());
        let mut header = format!("{SWITCHING}X-Padding: ")
            .replace(ACCEPT_SLOT, &accept)
            .into_bytes();
        header.resize(8 * 1024, b'a');
        stream.write_all(&header).await.unwrap();
        assert_eq!(stream.read(&mut [0]).await.unwrap(), 0);
    })
    .await;
    assert!(!passed);
    let elapsed = start.elapsed();
    assert!(
        elapsed < Duration::from_millis(500),
        "probe took {elapsed:?}"
    );
}

#[tokio::test]
async fn uses_a_fresh_key_and_rejects_an_accept_for_a_different_key() {
    let (passed, first_key) = raw_server(async |mut stream, key| {
        stream
            .write_all(&response(SWITCHING, &key, CLOSE))
            .await
            .unwrap();
        stream.shutdown().await.unwrap();
        assert_masked_close(&mut stream, &CLOSE[2..]).await;
        key
    })
    .await;
    assert!(passed);

    let (passed, second_key) = raw_server(async |mut stream, key| {
        stream
            .write_all(&response(SWITCHING, &first_key, CLOSE))
            .await
            .unwrap();
        let _ = stream.shutdown().await;
        let _ = tokio::io::copy(&mut stream, &mut tokio::io::sink()).await;
        key
    })
    .await;
    assert_ne!(first_key, second_key);
    assert!(!passed);
}

#[tokio::test]
async fn rejects_invalid_first_close_frames() {
    for invalid in [
        &b"\x88\x00"[..], // No status code.
        b"\x88\x01\x11",
        b"\x88\x02\x11",             // Truncated status code.
        b"\x88\x03\x11\x30",         // Truncated reason.
        b"\x88\x03\x11\x30\xff",     // Invalid UTF-8 reason.
        b"\x88\x7e\x00\x02\x11\x30", // Control frames cannot use extended lengths.
        b"\x88\x7f\x00\x00\x00\x00\x00\x00\x00\x02\x11\x30",
        b"\x88\x82\x00\x00\x00\x00\x11\x30", // Masked server frame.
        b"\x08\x02\x11\x30",                 // Missing FIN.
        b"\xc8\x02\x11\x30",                 // Reserved bit set.
        b"\x89\x00\x88\x02\x11\x30",         // Ping before Close.
    ] {
        assert!(!raw_probe(SWITCHING, invalid).await, "accepted {invalid:?}");
    }
}

#[tokio::test]
async fn rejects_bytes_buffered_with_or_arriving_after_close() {
    assert!(!raw_probe(SWITCHING, &[CLOSE, b"\x89\x00"].concat()).await);
    assert!(!raw_probe(SWITCHING, &[CLOSE, &[0; 127]].concat()).await);

    let (passed, ()) = raw_server(async |mut stream, key| {
        stream
            .write_all(&response(SWITCHING, &key, CLOSE))
            .await
            .unwrap();
        assert_masked_close(&mut stream, &CLOSE[2..]).await;
        stream.write_all(b"x").await.unwrap();
        let _ = stream.shutdown().await;
    })
    .await;
    assert!(!passed);
}

#[tokio::test]
async fn rejects_a_close_without_eof() {
    let (passed, ()) = raw_server(async |mut stream, key| {
        stream
            .write_all(&response(SWITCHING, &key, CLOSE))
            .await
            .unwrap();
        assert_masked_close(&mut stream, &CLOSE[2..]).await;
        // Withhold FIN until the probe reaches its deadline and drops the TCP stream.
        assert_eq!(stream.read(&mut [0]).await.unwrap(), 0);
    })
    .await;
    assert!(!passed);
}

#[tokio::test]
async fn active_relay_and_stopped_listener() {
    let (listener, addr) = listener().await;
    let stats = Arc::new(Stats::default());
    let task = tokio::spawn(Relay::serve_with_stats(
        listener,
        Config::default(),
        SystemClock::default(),
        stats.clone(),
    ));
    run(addr, 0).await;
    let snap = stats.snapshot();
    assert_eq!(
        (snap.rejected_4400, snap.mailboxes, snap.admitted),
        (1, 0, 0)
    );
    assert_eq!(
        snap.enqueued,
        snap.forwarded + snap.dropped + snap.queued_frames
    );
    task.abort();
    let _ = task.await;
    run(addr, 1).await;
}

#[tokio::test]
async fn refuses_http_400_and_silent_tcp() {
    for reply in [true, false] {
        let (listener, addr) = listener().await;
        let task = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            if reply {
                let request = read_request(&mut stream).await.to_ascii_lowercase();
                assert!(request.contains("sec-websocket-protocol: kordox-relay.v1"));
                stream
                    .write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n")
                    .await
                    .unwrap();
            } else {
                std::future::pending::<()>().await;
            }
        });
        run(addr, 1).await;
        if reply {
            task.await.unwrap();
        } else {
            task.abort();
            let _ = task.await;
        }
    }
}

#[tokio::test]
async fn refuses_wrong_upgrade_or_wrong_close() {
    use crate::Fixture::{Duplicate, Missing, NoClose, WrongClose, WrongProtocol};
    for fixture in [Missing, WrongProtocol, Duplicate, WrongClose, NoClose] {
        let (listener, addr) = listener().await;
        let task = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = accept_hdr_async(stream, move |_: &Request, mut response: Response| {
                match fixture {
                    Missing => {}
                    WrongProtocol => {
                        response.headers_mut().insert(
                            SEC_WEBSOCKET_PROTOCOL,
                            HeaderValue::from_static("kordox-relay.v2"),
                        );
                    }
                    _ => {
                        response
                            .headers_mut()
                            .insert(SEC_WEBSOCKET_PROTOCOL, HeaderValue::from_static(PROTOCOL));
                        if matches!(fixture, Duplicate) {
                            response
                                .headers_mut()
                                .append(SEC_WEBSOCKET_PROTOCOL, HeaderValue::from_static(PROTOCOL));
                        }
                    }
                }
                Ok(response)
            })
            .await
            .unwrap();
            if matches!(fixture, NoClose) {
                std::future::pending::<()>().await;
            }
            let code = if matches!(fixture, WrongClose) {
                4429
            } else {
                4400
            };
            let _ = ws
                .send(Message::Close(Some(CloseFrame {
                    code: CloseCode::from(code),
                    reason: "".into(),
                })))
                .await;
        });
        run(addr, 1).await;
        if matches!(fixture, NoClose) {
            task.abort();
            let _ = task.await;
        } else {
            task.await.unwrap();
        }
    }
}

#[derive(Clone, Copy)]
enum Fixture {
    Missing,
    WrongProtocol,
    Duplicate,
    WrongClose,
    NoClose,
}

#[test]
fn malformed_parameters_exit_two_without_echoing_input() {
    for args in [
        &["--probe"][..],
        &["--probe", "not-an-address"],
        &["--help", "--probe", "127.0.0.1:1"],
        &["--probe", "127.0.0.1:1", "--listen", "127.0.0.1:2"],
        &["--listen", "127.0.0.1:2", "--probe", "127.0.0.1:1"],
        &["--max-queued-bytes", "0"],
        &["--max-connections", "0"],
        &["--trusted-proxy", "127.0.0.1/33"],
        &["--max-mailboxes", &usize::MAX.to_string()],
        &["--max-connections", &usize::MAX.to_string()],
    ] {
        assert_exit(binary().args(args).output().unwrap(), 2);
    }
}
