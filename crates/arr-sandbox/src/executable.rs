use crate::denied;
use arr_kernel_api::AppError;
use sha2::{Digest, Sha256};
use std::io::{self, Read};

const MAX_EXECUTABLE_BYTES: u64 = 512 * 1024 * 1024;
const CHUNK: usize = 64 * 1024;

pub(crate) fn digest(reader: &mut impl Read, size: u64) -> Result<[u8; 32], AppError> {
    if size > MAX_EXECUTABLE_BYTES {
        return Err(denied("Executable too large"));
    }
    let mut header = [0; 4];
    if size < header.len() as u64 || reader.read_exact(&mut header).is_err() {
        return Err(denied("Truncated executable"));
    }
    // Do not let execvp turn an unrecognized executable into a shell command.
    let native = (cfg!(target_os = "linux") && &header == b"\x7fELF")
        || (cfg!(target_os = "macos")
            && matches!(
                u32::from_be_bytes(header),
                0xcffa_edfe | 0xfeed_facf | 0xcafe_babe | 0xcafe_babf
            ));
    if !native && !header.starts_with(b"#!") {
        return Err(denied("Unknown executable format"));
    }

    let mut hash = Sha256::new();
    hash.update(header);
    let mut total_read = header.len() as u64;
    // One extra byte detects growth without following an ever-growing file.
    let mut body = reader.take(size - total_read + 1);
    let mut buf = [0; CHUNK];
    loop {
        match body.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                total_read += n as u64;
                if total_read > size {
                    return Err(denied("Executable grew during inspection"));
                }
                hash.update(&buf[..n]);
            }
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return Err(denied("Cannot read executable")),
        }
    }
    if total_read != size {
        return Err(denied("Executable changed during inspection"));
    }
    Ok(hash.finalize().into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn size_limit_precedes_io_and_bad_magic_stops_at_four_bytes() {
        let mut input = Cursor::new([0; CHUNK]);
        assert!(digest(&mut input, MAX_EXECUTABLE_BYTES + 1).is_err());
        assert_eq!(input.position(), 0);
        assert!(digest(&mut input, CHUNK as u64).is_err());
        assert_eq!(input.position(), 4);
    }

    #[test]
    fn rejects_short_header_truncation_and_growth() {
        for size in 0..4 {
            assert!(digest(&mut &b"#!/b"[..], size).is_err());
        }
        assert!(digest(&mut &b"#!/b"[..3], 4).is_err());
        assert!(digest(&mut &b"#!/bin/sh"[..], 10).is_err());
        let mut growing = Cursor::new(b"#!/bin/sh");
        assert!(digest(&mut growing, 4).is_err());
        assert_eq!(growing.position(), 5);
    }

    #[test]
    fn streaming_digest_includes_header_and_partial_final_chunk() -> Result<(), AppError> {
        let mut bytes = vec![b'x'; 2 * CHUNK + 17];
        bytes[..4].copy_from_slice(b"#!/b");
        for size in [4, CHUNK + 4, bytes.len()] {
            let data = &bytes[..size];
            let expected: [u8; 32] = Sha256::digest(data).into();
            assert_eq!(digest(&mut &data[..], size as u64)?, expected);
        }
        Ok(())
    }
}
