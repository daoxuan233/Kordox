//! Companion's message transport, system sleep inhibition, and Web Push adapters.
#![forbid(unsafe_code)]

mod framing;
mod net;
mod push;
mod transport;
mod wake;

pub use framing::{validate_frame, FrameError};
pub use push::WebPushSender;
#[cfg(feature = "test-hooks")]
pub use transport::TailnetMode;
pub use transport::WsTransport;
pub use wake::SystemKeepAwake;

use arr_kernel_api::companion::{TransportError, TransportErrorKind};

fn error(kind: TransportErrorKind, detail: &'static str) -> TransportError {
    TransportError {
        kind,
        detail: detail.into(),
    }
}
