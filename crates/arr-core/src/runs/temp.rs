#[cfg(test)]
use crate::test_support::AssertValue as _;

use crate::{
    error::{AppError, ErrorCode},
    paths::plain_path,
    projects::path_guard,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};

const MAX_REFS: usize = 32;
const MAX_FILE: usize = 2 * 1024 * 1024;
const MAX_TOTAL: usize = 8 * 1024 * 1024;
const CHECKPOINT: &str = ".interrupted-checkpoint";

pub(super) async fn filesystem<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, AppError> + Send + 'static,
) -> Result<T, AppError> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|_| io_error())?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Reference {
    pub rel_path: String,
    pub sha256: String,
    #[serde(skip)]
    bytes: Vec<u8>,
}

pub(super) fn read_refs(root: &Path, refs: &[String]) -> Result<Vec<Reference>, AppError> {
    let too_large = || AppError::new(ErrorCode::FileTooLarge, "Reference exceeds the copy budget");
    if refs.len() > MAX_REFS {
        return Err(too_large());
    }
    let mut copies = Vec::new();
    let mut names = HashSet::new();
    let mut remaining = MAX_TOTAL;
    for rel in refs {
        let (path, rel_path) = path_guard::resolve(root, rel)?;
        if !names.insert(rel_path.to_lowercase()) {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "Duplicate reference",
            ));
        }
        let cap = remaining.min(MAX_FILE);
        let stat = path.metadata().map_err(|_| io_error())?;
        if !stat.is_file() {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "Expected a regular reference file",
            ));
        }
        if stat.len() > cap as u64 {
            return Err(too_large());
        }
        let mut bytes = Vec::new();
        File::open(path)
            .and_then(|f| f.take(cap as u64 + 1).read_to_end(&mut bytes))
            .map_err(|_| io_error())?;
        if bytes.len() > cap {
            return Err(too_large());
        }
        remaining -= bytes.len();
        copies.push(Reference {
            rel_path,
            sha256: hex::encode(Sha256::digest(&bytes)),
            bytes,
        });
    }
    Ok(copies)
}

pub(super) struct Workspace {
    pub work: PathBuf,
    pub prompt: PathBuf,
    pub refs: Vec<Reference>,
    dir: PathBuf,
    preserved: bool,
}

fn checked_base(base: &Path) -> Result<PathBuf, AppError> {
    let parent =
        dunce::canonicalize(base.parent().ok_or_else(io_error)?).map_err(|_| io_error())?;
    let base = parent.join(base.file_name().ok_or_else(io_error)?);
    match fs::create_dir(&base) {
        Ok(()) => (),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
        Err(_) => return Err(io_error()),
    }
    if !plain_path(&base)
        || !base.is_dir()
        || dunce::canonicalize(&base).ok().as_ref() != Some(&base)
    {
        return Err(io_error());
    }
    Ok(base)
}

impl Workspace {
    pub fn create(
        base: &Path,
        id: &str,
        text: &str,
        refs: Vec<Reference>,
    ) -> Result<Self, AppError> {
        let id = uuid::Uuid::parse_str(id).map_err(|_| io_error())?;
        let dir = checked_base(base)?.join(id.to_string());
        let builder = &mut fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(builder, 0o700);
        builder.create(&dir).map_err(|_| io_error())?;
        let mut ws = Self {
            work: dir.join("work"),
            prompt: dir.join("prompt.txt"),
            refs,
            dir,
            preserved: false,
        };
        fs::create_dir(&ws.work).map_err(|_| io_error())?;
        create_file(&ws.prompt, text.as_bytes())?;
        for r in &mut ws.refs {
            let dst = ws.work.join(&r.rel_path);
            fs::create_dir_all(dst.parent().ok_or_else(io_error)?).map_err(|_| io_error())?;
            let file = create_file(&dst, &r.bytes)?;
            let mut perms = file.metadata().map_err(|_| io_error())?.permissions();
            perms.set_readonly(true);
            file.set_permissions(perms).map_err(|_| io_error())?;
            r.bytes = Vec::new();
        }
        Ok(ws)
    }

    pub fn preserve(&mut self) {
        self.preserved = true;
        if dunce::canonicalize(&self.dir).ok().as_ref() == Some(&self.dir) && plain_path(&self.dir)
        {
            if create_file(&self.dir.join(CHECKPOINT), b"").is_err() {
                tracing::warn!("Could not mark the interrupted workspace as a checkpoint");
            }
            // Preserve work/, not the launch prompt next to it.
            let _ = fs::remove_file(&self.prompt);
        }
    }

    pub fn chip(&self, target: &str) -> Option<String> {
        let target = Path::new(target);
        let rel = if target.is_absolute() {
            dunce::simplified(target).strip_prefix(&self.work).ok()?
        } else {
            target
        };
        let (path, rel) = path_guard::resolve(&self.work, rel.to_str()?).ok()?;
        // Only staged files have a known project original to open.
        (path.is_file() && self.refs.iter().any(|r| r.rel_path == rel)).then_some(rel)
    }

    pub fn changes(&self) -> Vec<String> {
        let mut changed = Vec::new();
        let mut expected = HashSet::new();
        for r in &self.refs {
            let path = self.work.join(&r.rel_path);
            expected.extend(
                path.ancestors()
                    .take_while(|p| p.starts_with(&self.work))
                    .map(Path::to_owned),
            );
            let intact = path_guard::resolve(&self.work, &r.rel_path)
                .ok()
                .and_then(|(p, _)| {
                    let stat = p.metadata().ok()?;
                    if !stat.is_file()
                        || !stat.permissions().readonly()
                        || stat.len() > MAX_FILE as u64
                    {
                        return None;
                    }
                    let mut bytes = Vec::new();
                    File::open(p)
                        .ok()?
                        .take(MAX_FILE as u64 + 1)
                        .read_to_end(&mut bytes)
                        .ok()?;
                    Some(hex::encode(Sha256::digest(bytes)))
                });
            if intact.as_ref() != Some(&r.sha256) {
                changed.push(r.rel_path.clone());
            }
        }
        // Inspect only expected directories; never walk a tree planted by the CLI.
        for dir in std::iter::once(&self.work)
            .chain(expected.iter().filter(|p| p != &&self.work && p.is_dir()))
        {
            if dunce::canonicalize(dir).ok().as_ref() != Some(dir)
                || fs::read_dir(dir).map_or(true, |mut it| {
                    it.any(|e| e.map_or(true, |e| !expected.contains(&e.path())))
                })
            {
                changed.push("unexpected workspace entry".into());
                break;
            }
        }
        changed
    }
}

fn create_file(path: &Path, bytes: &[u8]) -> Result<File, AppError> {
    let mut f = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|_| io_error())?;
    f.write_all(bytes).map_err(|_| io_error())?;
    Ok(f)
}

impl Drop for Workspace {
    fn drop(&mut self) {
        if !self.preserved {
            remove_span_dir(&self.dir);
        }
    }
}

fn remove_span_dir(dir: &Path) {
    // remove_dir_all does not follow directory symlinks. Recheck the parent
    // before every attempt, including retries after a Windows sharing violation.
    for delay in [0, 20, 80, 200] {
        if delay != 0 {
            std::thread::sleep(Duration::from_millis(delay));
        }
        if dir
            .parent()
            .is_none_or(|p| dunce::canonicalize(p).ok().as_deref() != Some(p))
        {
            break;
        }
        match fs::remove_dir_all(dir) {
            Ok(()) => return,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return,
            Err(_) => (),
        }
    }
    tracing::warn!("Could not remove span workspace; will retry on next startup");
}

pub(super) fn sweep(base: &Path) -> Result<(), AppError> {
    let base = checked_base(base)?;
    for item in fs::read_dir(base).map_err(|_| io_error())? {
        let item = item.map_err(|_| io_error())?;
        if item.file_type().map_err(|_| io_error())?.is_dir()
            && plain_path(&item.path())
            && !plain_path(&item.path().join(CHECKPOINT))
            && item
                .file_name()
                .to_str()
                .is_some_and(|s| uuid::Uuid::parse_str(s).is_ok_and(|u| u.to_string() == s))
        {
            remove_span_dir(&item.path());
        }
    }
    Ok(())
}

fn io_error() -> AppError {
    AppError::new(
        ErrorCode::InvalidArgument,
        "Could not prepare or inspect isolated run files",
    )
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn startup_sweep_only_removes_span_directories() {
        let temp = tempfile::tempdir().assert_value();
        for root in ["arrangement-studio", "sandbox-work"] {
            let base = temp.path().join(root);
            let span = base.join(crate::ids::new_id());
            fs::create_dir_all(span.join("work")).assert_value();
            let copy = create_file(&span.join("work/readonly"), b"fixture").assert_value();
            let mut perms = copy.metadata().assert_value().permissions();
            perms.set_readonly(true);
            copy.set_permissions(perms).assert_value();
            drop(copy);
            fs::create_dir(base.join("probe-cache")).assert_value();
            sweep(&base).assert_value();
            assert!(!span.exists() && base.join("probe-cache").is_dir());
        }
    }

    #[test]
    fn checkpoint_survives_drop_and_startup_sweep_without_the_prompt() {
        let temp = tempfile::tempdir().assert_value();
        let base = temp.path().join("sandbox-work");
        let mut ws =
            Workspace::create(&base, &crate::ids::new_id(), "private launch input", vec![])
                .assert_value();
        let work = ws.work.clone();
        let prompt = ws.prompt.clone();
        fs::write(work.join("saved.txt"), b"checkpoint").assert_value();
        ws.preserve();
        drop(ws);
        sweep(&base).assert_value();
        assert_eq!(
            fs::read(work.join("saved.txt")).assert_value(),
            b"checkpoint"
        );
        assert!(!prompt.exists());
    }
}
