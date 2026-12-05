#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

mod drivers;
pub mod git;
mod node;
mod tls;
pub mod wire;
mod workspace;

pub use node::{serve_stdio, Listener, Node, NodeOptions};
pub use workspace::span_id;

use arr_cnp::error::{AppError, ErrorCode};
use std::{fs, io::Write, path::Path};

pub fn io_error(message: &'static str) -> impl FnOnce(std::io::Error) -> AppError {
    move |_| AppError::new(ErrorCode::NodeUnavailable, message)
}

pub fn load_identity(path: &Path) -> Result<arr_cnp::crypto::Identity, AppError> {
    arr_cnp::crypto::Identity::from_pkcs8(&load_identity_bytes(path)?)
}

fn load_identity_bytes(path: &Path) -> Result<Vec<u8>, AppError> {
    use arr_cnp::crypto::Identity;
    let parent = path.parent().ok_or_else(arr_cnp::crypto::auth_error)?;
    fs::create_dir_all(parent).map_err(io_error("Could not create identity directory"))?;
    match fs::read(path) {
        Ok(bytes) => return Ok(bytes),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
        Err(error) => return Err(io_error("Could not read identity")(error)),
    }
    // NamedTempFile is owner-only on Unix. Publish the complete key atomically.
    let mut file = tempfile::NamedTempFile::new_in(parent)
        .map_err(io_error("Could not create identity file"))?;
    file.write_all(&Identity::generate()?)
        .map_err(io_error("Could not write identity"))?;
    file.as_file()
        .sync_all()
        .map_err(io_error("Could not flush identity"))?;
    match file.persist_noclobber(path) {
        Ok(_) => (),
        Err(err) if err.error.kind() == std::io::ErrorKind::AlreadyExists => (),
        Err(err) => return Err(io_error("Could not publish identity")(err.error)),
    }
    fs::read(path).map_err(io_error("Could not read identity"))
}
