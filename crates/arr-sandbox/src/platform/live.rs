use crate::{denied, SandboxTicket};
use arr_kernel_api::AppError;
use rustix::fs::{open, Mode, OFlags};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{self, Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::Mutex,
};

pub(super) const NAME: &str = "span.live";

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Marker {
    path: PathBuf,
    dev: u64,
    ino: u64,
    change: (i64, i64),
}

fn binding(attempt: &str, nonce: &str) -> [u8; 32] {
    Sha256::new()
        .chain_update(attempt.as_bytes())
        .chain_update([0])
        .chain_update(nonce.as_bytes())
        .finalize()
        .into()
}

impl Marker {
    fn create(dir: &Path, ticket: &SandboxTicket) -> io::Result<(Self, File)> {
        let path = dir.join(NAME);
        let mut file = File::options()
            .write(true)
            .create_new(true)
            .mode(0o400)
            .open(&path)?;
        file.write_all(&binding(&ticket.attempt, &ticket.nonce))?;
        let meta = file.metadata()?;
        let marker = Self {
            path,
            dev: meta.dev(),
            ino: meta.ino(),
            change: (meta.ctime(), meta.ctime_nsec()),
        };
        marker.verify(&meta)?;
        Ok((marker, file))
    }

    pub(super) fn verify(&self, meta: &fs::Metadata) -> io::Result<()> {
        if !meta.is_file()
            || meta.nlink() != 1
            || meta.mode() & 0o777 != 0o400
            || meta.len() != 32
            || (meta.dev(), meta.ino()) != (self.dev, self.ino)
            || (meta.ctime(), meta.ctime_nsec()) != self.change
        {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        Ok(())
    }

    pub(super) fn pin(&self, attempt: &str, nonce: &str) -> io::Result<File> {
        self.verify(&self.path.symlink_metadata()?)?;
        let fd = open(
            &self.path,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK,
            Mode::empty(),
        )?;
        let mut file = File::from(fd);
        self.verify(&file.metadata()?)?;
        let mut bytes = [0; 32];
        file.read_exact(&mut bytes)?;
        if bytes != binding(attempt, nonce) {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        Ok(file)
    }
}

struct Registration {
    nonce: String,
    marker: Marker,
    file: File,
}

impl Drop for Registration {
    fn drop(&mut self) {
        // Revoke under the registry lock, including replacement by insert().
        // If unlink fails, invalidate the original inode via the retained FD.
        if fs::remove_file(&self.marker.path).is_err() && self.file.set_len(0).is_err() {
            tracing::error!("Cannot invalidate sandbox span marker");
        }
    }
}

#[derive(Default)]
pub(super) struct ActiveSpans(Mutex<HashMap<String, Registration>>);

impl ActiveSpans {
    pub(super) fn register(&self, ticket: &SandboxTicket, dir: &Path) -> Result<(), AppError> {
        let (marker, file) =
            Marker::create(dir, ticket).map_err(|_| denied("Cannot create sandbox span marker"))?;
        let registration = Registration {
            nonce: ticket.nonce.clone(),
            marker,
            file,
        };
        let mut spans = self
            .0
            .lock()
            .map_err(|_| denied("Sandbox registry unavailable"))?;
        spans.insert(ticket.attempt.clone(), registration);
        Ok(())
    }

    pub(super) fn check(&self, ticket: &SandboxTicket) -> Result<Marker, AppError> {
        let spans = self
            .0
            .lock()
            .map_err(|_| denied("Sandbox registry unavailable"))?;
        let entry = spans
            .get(&ticket.attempt)
            .filter(|entry| entry.nonce == ticket.nonce)
            .ok_or_else(|| denied("Sandbox span retired or superseded"))?;
        let marker = &entry.marker;
        marker
            .path
            .symlink_metadata()
            .and_then(|meta| marker.verify(&meta))
            .map_err(|_| denied("Sandbox span marker changed"))?;
        Ok(marker.clone())
    }

    pub(super) fn retire(&self, ticket: &SandboxTicket) {
        // Poison blocks new wraps but must not prevent revocation of old ones.
        let mut spans = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if spans
            .get(&ticket.attempt)
            .is_some_and(|entry| entry.nonce == ticket.nonce)
        {
            spans.remove(&ticket.attempt);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{FsStrength, NetEnforce};

    #[test]
    fn retirement_invalidates_an_already_pinned_marker() -> Result<(), Box<dyn std::error::Error>> {
        let dir = super::super::private_dir()?;
        let spans = ActiveSpans::default();
        let ticket = SandboxTicket {
            attempt: "pinned".into(),
            nonce: "a".repeat(64),
            fs: FsStrength::Standard,
            net: NetEnforce::DenyAll,
            policy_sha256: "b".repeat(64),
            profile_sha256: "c".repeat(64),
        };
        spans.register(&ticket, dir.path())?;
        let marker = spans.check(&ticket)?;
        assert!(marker.pin("other", &ticket.nonce).is_err());
        assert!(marker.pin(&ticket.attempt, &"d".repeat(64)).is_err());
        let live = marker.pin(&ticket.attempt, &ticket.nonce)?;
        marker.verify(&live.metadata()?)?;
        spans.retire(&ticket);
        assert!(!marker.path.try_exists()?);
        assert!(marker.verify(&live.metadata()?).is_err());
        Ok(())
    }
}
