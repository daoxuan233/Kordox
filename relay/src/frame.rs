pub const MAX_FRAME_SIZE: usize = 65_535;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Kind {
    NoiseHandshake,
    NoiseTransport,
    Close,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FrameError {
    Empty,
    Short,
    BadVersion,
    UnknownKind,
    TooLarge,
}

pub fn validate(frame: &[u8]) -> Result<Kind, FrameError> {
    match frame.len() {
        0 => return Err(FrameError::Empty),
        1 => return Err(FrameError::Short),
        n if n > MAX_FRAME_SIZE => return Err(FrameError::TooLarge),
        _ => {}
    }
    if frame[0] != 1 {
        return Err(FrameError::BadVersion);
    }
    match frame[1] {
        0x10 => Ok(Kind::NoiseHandshake),
        0x20 => Ok(Kind::NoiseTransport),
        0x30 => Ok(Kind::Close),
        _ => Err(FrameError::UnknownKind),
    }
}
