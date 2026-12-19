use std::io::{self, Seek, SeekFrom, Write};

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::error::{AppError, ErrorCode};

const UTF8: u16 = 1 << 11;
const DOS_DATE: u16 = 0x21; // 1980-01-01, no wall-clock data in ZIP headers.
const VERSION: u16 = 20;
const ZIP32_MAX: u64 = u32::MAX as u64 - 1;

const CRC_TABLE: [u32; 256] = {
    let mut table = [0; 256];
    let mut i = 0;
    while i < 256 {
        let mut crc = i as u32;
        let mut bit = 0;
        while bit < 8 {
            crc = (crc >> 1) ^ (0xedb8_8320 & 0u32.wrapping_sub(crc & 1));
            bit += 1;
        }
        table[i] = crc;
        i += 1;
    }
    table
};

pub(super) struct Zip<W> {
    out: W,
    entries: Vec<CentralEntry>,
}

#[derive(Serialize)]
pub(super) struct FileMeta {
    pub path: String,
    pub bytes: u32,
    pub sha256: String,
}

struct CentralEntry {
    name: Vec<u8>,
    length: u16,
    size: u32,
    crc: u32,
    offset: u32,
}

impl<W: Write + Seek> Zip<W> {
    pub fn new(out: W) -> Self {
        Self {
            out,
            entries: Vec::new(),
        }
    }

    pub fn entry(
        &mut self,
        path: &str,
        write: impl FnOnce(&mut dyn Write) -> Result<(), AppError>,
    ) -> Result<FileMeta, AppError> {
        let out = &mut self.out;
        let offset = out.stream_position().map_err(io_error)?;
        let length = u16::try_from(path.len()).map_err(|_| too_large())?;
        if offset + 30 + u64::from(length) > ZIP32_MAX
            || self.entries.len() >= usize::from(u16::MAX - 1)
        {
            return Err(too_large());
        }
        let name = path.as_bytes().to_vec();
        let mut central = CentralEntry {
            name,
            length,
            size: 0,
            crc: 0,
            offset: offset as u32,
        };
        central.local(out).map_err(io_error)?;
        let mut member = Member {
            inner: out,
            bytes: 0,
            remaining: ZIP32_MAX - offset - 30 - u64::from(length),
            crc: !0,
            sha: Sha256::new(),
        };
        write(&mut member)?;
        central.size = member.bytes as u32;
        central.crc = !member.crc;
        let sha256 = hex::encode(member.sha.finalize());
        let end = out.stream_position().map_err(io_error)?;
        out.seek(SeekFrom::Start(offset + 14)).map_err(io_error)?;
        central.sizes(out).map_err(io_error)?;
        out.seek(SeekFrom::Start(end)).map_err(io_error)?;
        let bytes = central.size;
        self.entries.push(central);
        Ok(FileMeta {
            path: path.into(),
            bytes,
            sha256,
        })
    }

    pub fn finish(mut self) -> Result<u64, AppError> {
        let offset = self.out.stream_position().map_err(io_error)?;
        let size: u64 = self
            .entries
            .iter()
            .map(|entry| 46 + u64::from(entry.length))
            .sum();
        let end = offset + size + 22;
        if end > ZIP32_MAX {
            return Err(too_large());
        }
        for entry in &self.entries {
            entry.central(&mut self.out).map_err(io_error)?;
        }
        let count = self.entries.len() as u16;
        let out = &mut self.out;
        (|| {
            u32le(out, 0x0605_4b50)?;
            u16le(out, 0)?; // disk numbers
            u16le(out, 0)?;
            u16le(out, count)?;
            u16le(out, count)?;
            u32le(out, size as u32)?;
            u32le(out, offset as u32)?;
            u16le(out, 0)?; // comment length
            out.flush()
        })()
        .map_err(io_error)?;
        Ok(end)
    }
}

struct Member<'a, W> {
    inner: &'a mut W,
    bytes: u64,
    remaining: u64,
    crc: u32,
    sha: Sha256,
}

impl<W: Write> Write for Member<'_, W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.len() as u64 > self.remaining {
            return Err(io::Error::from(io::ErrorKind::FileTooLarge));
        }
        let n = self.inner.write(buf)?;
        for &byte in &buf[..n] {
            self.crc = (self.crc >> 8) ^ CRC_TABLE[((self.crc as u8) ^ byte) as usize];
        }
        self.sha.update(&buf[..n]);
        self.bytes += n as u64;
        self.remaining -= n as u64;
        Ok(n)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

impl CentralEntry {
    fn common(&self, out: &mut impl Write) -> io::Result<()> {
        u16le(out, VERSION)?;
        u16le(out, UTF8)?;
        u16le(out, 0)?; // Stored
        u16le(out, 0)?;
        u16le(out, DOS_DATE)?;
        self.sizes(out)?;
        u16le(out, self.length)?;
        u16le(out, 0) // no extra fields
    }

    fn sizes(&self, out: &mut impl Write) -> io::Result<()> {
        u32le(out, self.crc)?;
        u32le(out, self.size)?;
        u32le(out, self.size)
    }

    fn local(&self, out: &mut impl Write) -> io::Result<()> {
        u32le(out, 0x0403_4b50)?;
        self.common(out)?;
        out.write_all(&self.name)
    }

    fn central(&self, out: &mut impl Write) -> io::Result<()> {
        u32le(out, 0x0201_4b50)?;
        u16le(out, VERSION)?;
        self.common(out)?;
        u16le(out, 0)?; // comment length
        u16le(out, 0)?; // disk number
        u16le(out, 0)?; // internal attributes
        u32le(out, 0)?; // external attributes
        u32le(out, self.offset)?;
        out.write_all(&self.name)
    }
}

fn u16le(out: &mut impl Write, value: u16) -> io::Result<()> {
    out.write_all(&value.to_le_bytes())
}

fn u32le(out: &mut impl Write, value: u32) -> io::Result<()> {
    out.write_all(&value.to_le_bytes())
}

fn too_large() -> AppError {
    AppError::new(
        ErrorCode::FileTooLarge,
        "Replay exceeds classic ZIP size or entry limits",
    )
}

pub(super) fn io_error(err: io::Error) -> AppError {
    if err.kind() == io::ErrorKind::FileTooLarge {
        too_large()
    } else {
        AppError::new(ErrorCode::InvalidArgument, "Could not write replay archive")
    }
}

pub(super) fn json_error(err: serde_json::Error) -> AppError {
    if let Some(kind) = err.io_error_kind() {
        io_error(io::Error::from(kind))
    } else {
        AppError::new(
            ErrorCode::InvalidArgument,
            "Could not serialize replay archive",
        )
    }
}
