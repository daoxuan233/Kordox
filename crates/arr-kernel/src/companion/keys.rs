use std::{
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
};

use ring::rand::{SecureRandom, SystemRandom};

use crate::{
    error::{AppError, ErrorCode},
    paths::is_link_or_reparse,
};

pub(super) fn unavailable() -> AppError {
    AppError::new(ErrorCode::DbError, "Companion key unavailable")
}

pub(super) struct Secret(pub [u8; 32]);

impl Drop for Secret {
    fn drop(&mut self) {
        self.0.fill(0);
        std::hint::black_box(&mut self.0);
    }
}

pub(super) fn random<const N: usize>() -> Result<[u8; N], AppError> {
    let mut bytes = [0; N];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| unavailable())?;
    Ok(bytes)
}

pub(super) fn mailbox(data: &Path, id: &str) -> Result<PathBuf, AppError> {
    if id.is_empty()
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(unavailable());
    }
    Ok(data.join("companion").join(format!("{id}.mailbox")))
}

#[cfg(unix)]
fn protect(dir: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;

    fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
}

#[cfg(windows)]
fn protect(dir: &Path) -> io::Result<()> {
    use std::{os::windows::process::CommandExt, process::Command};

    // Replace (rather than augment) the DACL. Temp files inherit the restricted
    // ACL before any key bytes are written. Neither path nor key is script text.
    let system = std::env::var_os("SystemRoot").ok_or(io::ErrorKind::NotFound)?;
    let result =
        Command::new(PathBuf::from(system).join(r"System32\WindowsPowerShell\v1.0\powershell.exe"))
            .creation_flags(0x08000000)
            .env("CCP_KEY_DIR", dir)
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                r#"$ErrorActionPreference = 'Stop'
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
        $acl = [Security.AccessControl.DirectorySecurity]::new()
        $acl.SetAccessRuleProtection($true, $false)
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            $sid, 'FullControl', 'ObjectInherit,ContainerInherit', 'None', 'Allow'))
        [IO.Directory]::SetAccessControl($env:CCP_KEY_DIR, $acl)"#,
            ])
            .output()?;
    if !result.status.success() {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}

pub(super) fn directory(data: &Path) -> Result<PathBuf, AppError> {
    let dir = data.join("companion");
    fs::create_dir_all(&dir).map_err(|_| unavailable())?;
    let meta = fs::symlink_metadata(&dir).map_err(|_| unavailable())?;
    if !meta.is_dir() || is_link_or_reparse(&meta) {
        return Err(unavailable());
    }
    protect(&dir).map_err(|_| unavailable())?;
    Ok(dir)
}

pub(super) fn load(path: &Path) -> Result<Secret, AppError> {
    let dir = path.parent().ok_or_else(unavailable)?;
    if is_link_or_reparse(&fs::symlink_metadata(dir).map_err(|_| unavailable())?) {
        return Err(unavailable());
    }
    let meta = fs::symlink_metadata(path).map_err(|_| unavailable())?;
    if !meta.is_file() || is_link_or_reparse(&meta) || meta.len() != 32 {
        return Err(unavailable());
    }
    let mut bytes = Secret([0; 32]);
    fs::File::open(path)
        .and_then(|mut file| file.read_exact(&mut bytes.0))
        .map_err(|_| unavailable())?;
    Ok(bytes)
}

pub(super) fn install(path: &Path, key: &Secret) -> Result<(), AppError> {
    let dir = path.parent().ok_or_else(unavailable)?;
    if is_link_or_reparse(&fs::symlink_metadata(dir).map_err(|_| unavailable())?) {
        return Err(unavailable());
    }
    let mut file = tempfile::NamedTempFile::new_in(dir).map_err(|_| unavailable())?;
    file.write_all(&key.0).map_err(|_| unavailable())?;
    file.as_file().sync_all().map_err(|_| unavailable())?;
    file.persist_noclobber(path).map_err(|_| unavailable())?;
    Ok(())
}
