use crate::limits::MAX_HANDSHAKE;
use base64::{engine::general_purpose::STANDARD, Engine};
use ring::rand::{SecureRandom, SystemRandom};
use std::{net::SocketAddr, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    time::timeout,
};
use tokio_tungstenite::tungstenite::{
    handshake::derive_accept_key,
    http::{
        header::{
            CONNECTION, SEC_WEBSOCKET_ACCEPT, SEC_WEBSOCKET_EXTENSIONS, SEC_WEBSOCKET_PROTOCOL,
            UPGRADE,
        },
        HeaderName, HeaderValue,
    },
};

pub(crate) const SUBPROTOCOL: &str = "kordox-relay.v1";
const MAX_CONTROL_PAYLOAD: usize = 125;

pub async fn probe(addr: SocketAddr) -> bool {
    timeout(Duration::from_secs(2), handshake(addr))
        .await
        .ok()
        .flatten()
        .is_some()
}

async fn handshake(addr: SocketAddr) -> Option<()> {
    let random = SystemRandom::new();
    let mut nonce = [0; 16];
    random.fill(&mut nonce).ok()?;
    let key = STANDARD.encode(nonce);
    let accept = derive_accept_key(key.as_bytes());
    let request = format!(
        "GET /v1/mailbox/! HTTP/1.1\r\nHost: relay-probe.local\r\n\
         Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n\
         Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Protocol: {SUBPROTOCOL}\r\n\r\n"
    );
    let mut tcp = TcpStream::connect(addr).await.ok()?;
    tcp.write_all(request.as_bytes()).await.ok()?;

    let mut response = [0; MAX_HANDSHAKE];
    let mut used: usize = 0;
    let header_end = loop {
        // A terminator can straddle the previous and current TCP reads.
        let start = used.saturating_sub(3);
        let n = tcp.read(&mut response[used..]).await.ok()?;
        if n == 0 {
            return None;
        }
        used += n;
        if let Some(end) = response[start..used]
            .windows(4)
            .position(|bytes| bytes == b"\r\n\r\n")
        {
            break start + end + 4;
        }
        if used == response.len() {
            return None;
        }
    };
    switching_protocols(&response[..header_end], accept.as_bytes())?;
    close_frame(&mut tcp, &response[header_end..used], &random).await
}

fn switching_protocols(response: &[u8], expected_accept: &[u8]) -> Option<()> {
    let mut lines = response
        .strip_suffix(b"\r\n")?
        .split_inclusive(|&byte| byte == b'\n');
    let status = lines.next()?.strip_suffix(b"\r\n")?;
    let mut status = status.splitn(3, |&byte| byte == b' ');
    if status.next()? != b"HTTP/1.1" || status.next()? != b"101" {
        return None;
    }
    if status
        .next()?
        .iter()
        .any(|&byte| (byte < 0x20 && byte != b'\t') || byte == 0x7f)
    {
        return None;
    }

    let mut connection = false;
    let mut upgrade = false;
    let mut accept = false;
    let mut protocol = false;
    for line in lines {
        let line = line.strip_suffix(b"\r\n")?;
        let colon = line.iter().position(|&byte| byte == b':')?;
        let name = HeaderName::from_bytes(&line[..colon]).ok()?;
        let value = HeaderValue::from_bytes(&line[colon + 1..]).ok()?;
        let value = value.as_bytes().trim_ascii();
        let has_token = |token: &[u8]| {
            value
                .split(|&byte| byte == b',')
                .any(|part| part.trim_ascii().eq_ignore_ascii_case(token))
        };
        match name {
            CONNECTION => connection |= has_token(b"upgrade"),
            UPGRADE if !upgrade && value.eq_ignore_ascii_case(b"websocket") => upgrade = true,
            SEC_WEBSOCKET_ACCEPT if !accept && value == expected_accept => accept = true,
            SEC_WEBSOCKET_PROTOCOL if !protocol && value == SUBPROTOCOL.as_bytes() => {
                protocol = true
            }
            UPGRADE | SEC_WEBSOCKET_ACCEPT | SEC_WEBSOCKET_PROTOCOL | SEC_WEBSOCKET_EXTENSIONS => {
                return None
            }
            _ => {}
        }
    }
    (connection && upgrade && accept && protocol).then_some(())
}

async fn close_frame(tcp: &mut TcpStream, buffered: &[u8], random: &SystemRandom) -> Option<()> {
    let mut frame = [0; 2 + MAX_CONTROL_PAYLOAD];
    if buffered.len() > frame.len() {
        return None;
    }
    let mut used = buffered.len();
    frame[..used].copy_from_slice(buffered);
    if used < 2 {
        tcp.read_exact(&mut frame[used..2]).await.ok()?;
        used = 2;
    }
    let len = usize::from(frame[1]);
    // A server control frame must be final, unmasked, and use a short length.
    if frame[0] != 0x88 || !(2..=MAX_CONTROL_PAYLOAD).contains(&len) {
        return None;
    }
    let end = 2 + len;
    while used < end {
        let n = tcp.read(&mut frame[used..]).await.ok()?;
        if n == 0 {
            return None;
        }
        used += n;
    }
    if used > end
        || u16::from_be_bytes([frame[2], frame[3]]) != 4400
        || std::str::from_utf8(&frame[4..end]).is_err()
    {
        return None;
    }

    let mut mask = [0; 4];
    random.fill(&mut mask).ok()?;
    let mut reply = [0; 6 + MAX_CONTROL_PAYLOAD];
    reply[..2].copy_from_slice(&[0x88, 0x80 | frame[1]]);
    reply[2..6].copy_from_slice(&mask);
    for (i, &byte) in frame[2..end].iter().enumerate() {
        reply[6 + i] = byte ^ mask[i % mask.len()];
    }
    // Relay sends FIN and keeps reading in finish(), so a reply can cross the FIN.
    tcp.write_all(&reply[..6 + len]).await.ok()?;
    (tcp.read(&mut [0]).await.ok()? == 0).then_some(())
}
