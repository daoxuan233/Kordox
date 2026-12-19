pub const VERSION: u8 = 0x01;
/// Includes both header bytes; the transport supplies the message boundary.
pub const MAX_FRAME_BYTES: usize = 65_535;

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameKind {
    NoiseHandshake = 0x10,
    NoiseTransport = 0x20,
    Close = 0x30,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameError {
    Empty,
    Short,
    BadVersion,
    UnknownKind,
    TooLarge,
}

pub fn encode(kind: FrameKind, body: &[u8]) -> Result<Vec<u8>, FrameError> {
    if body.len() > MAX_FRAME_BYTES - 2 {
        return Err(FrameError::TooLarge);
    }
    let mut frame = Vec::with_capacity(2 + body.len());
    frame.extend_from_slice(&[VERSION, kind as u8]);
    frame.extend_from_slice(body);
    Ok(frame)
}

pub fn decode(frame: &[u8]) -> Result<(FrameKind, &[u8]), FrameError> {
    match frame {
        [] => Err(FrameError::Empty),
        [_] => Err(FrameError::Short),
        _ if frame.len() > MAX_FRAME_BYTES => Err(FrameError::TooLarge),
        [version, ..] if *version != VERSION => Err(FrameError::BadVersion),
        [_, kind, body @ ..] => Ok((
            match kind {
                0x10 => FrameKind::NoiseHandshake,
                0x20 => FrameKind::NoiseTransport,
                0x30 => FrameKind::Close,
                _ => return Err(FrameError::UnknownKind),
            },
            body,
        )),
    }
}
