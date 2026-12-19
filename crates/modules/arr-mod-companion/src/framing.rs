use arr_kernel_api::companion::{FrameKind, CCP_FRAME_VERSION, CCP_MAX_FRAME_BYTES};

/// Failure to validate the wire header or size of a single CCP message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameError {
    Empty,
    Short,
    TooLarge,
    BadVersion,
    UnknownKind,
}

impl FrameError {
    pub(crate) fn detail(self) -> &'static str {
        match self {
            Self::Empty | Self::Short => "CCP frame header is missing or truncated",
            Self::TooLarge => "CCP frame exceeds 65535 bytes",
            Self::BadVersion => "unsupported CCP frame version",
            Self::UnknownKind => "unknown CCP frame kind",
        }
    }
}

/// Check a complete message without inspecting its opaque payload.
pub fn validate_frame(frame: &[u8]) -> Result<FrameKind, FrameError> {
    match frame.len() {
        0 => return Err(FrameError::Empty),
        1 => return Err(FrameError::Short),
        len if len > CCP_MAX_FRAME_BYTES => return Err(FrameError::TooLarge),
        _ => {}
    }
    if frame[0] != CCP_FRAME_VERSION {
        return Err(FrameError::BadVersion);
    }
    FrameKind::from_byte(frame[1]).ok_or(FrameError::UnknownKind)
}
