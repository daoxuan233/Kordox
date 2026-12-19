use std::{
    env,
    fs::{self, Metadata, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
};

use crate::{
    error::AppError,
    paths::{canonical_or_missing, is_link_or_reparse},
};

pub(super) use crate::paths::within;

use super::{file_error, violation, Attempt, FilesystemSandboxStore};

pub(super) fn relative(value: &str) -> Result<&str, AppError> {
    if value.chars().count() > 512 || value.contains("..") || !value.split('/').all(safe_component)
    {
        return Err(violation("Invalid sandbox relative path"));
    }
    Ok(value)
}

pub(super) fn project_file(value: &str) -> Result<&str, AppError> {
    relative(value)?;
    if value.split('/').any(|name| {
        let name = name.to_ascii_lowercase();
        name == ".git" || name.starts_with("git~")
    }) {
        return Err(violation("Git metadata is not a sandbox project file"));
    }
    Ok(value)
}

pub(super) fn scope_key(value: &str) -> String {
    if cfg!(windows) {
        value.to_lowercase()
    } else {
        value.to_owned()
    }
}

fn safe_component(name: &str) -> bool {
    if name.is_empty()
        || name.ends_with([' ', '.'])
        || name.bytes().any(|b| b < 32 || b"<>:\"/\\|?*".contains(&b))
    {
        return false;
    }
    let stem = name.split('.').next().unwrap_or(name).trim_end_matches(' ');
    let upper = stem.to_ascii_uppercase();
    !matches!(
        upper.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) && !upper
        .strip_prefix("COM")
        .or_else(|| upper.strip_prefix("LPT"))
        .is_some_and(|suffix| {
            matches!(
                suffix,
                "1" | "2"
                    | "3"
                    | "4"
                    | "5"
                    | "6"
                    | "7"
                    | "8"
                    | "9"
                    | "\u{b9}"
                    | "\u{b2}"
                    | "\u{b3}"
            )
        })
}

pub(super) fn run_id(value: &str) -> Result<(), AppError> {
    if !uuid::Uuid::parse_str(value).is_ok_and(|id| id.to_string() == value) {
        return Err(violation("Sandbox run or span ID is not a canonical UUID"));
    }
    Ok(())
}

impl Attempt {
    pub(super) fn new(run: &str, card: &str, number: u32) -> Result<Self, AppError> {
        run_id(run)?;
        if !card
            .strip_prefix("TC-")
            .is_some_and(|n| n.len() == 2 && n.bytes().all(|b| b.is_ascii_digit()))
            || number == 0
        {
            return Err(violation("Invalid sandbox card key or attempt"));
        }
        Ok(Self {
            run_id: run.into(),
            card_key: card.into(),
            number,
        })
    }
}

pub(super) fn plain(metadata: &Metadata) -> Result<(), AppError> {
    if is_link_or_reparse(metadata) || !(metadata.is_dir() || metadata.is_file()) {
        return Err(violation(
            "Sandbox path contains a link, reparse point or special file",
        ));
    }
    Ok(())
}

pub(super) fn same(left: &Path, right: &Path) -> bool {
    left == right
        || (cfg!(windows)
            && left
                .to_string_lossy()
                .eq_ignore_ascii_case(&right.to_string_lossy()))
}

pub(super) fn root(path: &Path) -> Result<PathBuf, AppError> {
    let metadata = fs::symlink_metadata(path).map_err(file_error)?;
    plain(&metadata)?;
    let canonical = dunce::canonicalize(path).map_err(file_error)?;
    if !metadata.is_dir() || !same(&canonical, dunce::simplified(path)) {
        return Err(violation(
            "Sandbox root must be an existing canonical directory",
        ));
    }
    Ok(canonical)
}

// Check each component before advancing; canonicalization alone misses dangling
// links and an escaping junction followed by a nonexistent child.
pub(super) fn existing(base: &Path, rel: &str) -> Result<Option<(PathBuf, Metadata)>, AppError> {
    let mut path = base.to_path_buf();
    let mut parts = rel.split('/').peekable();
    while let Some(part) = parts.next() {
        path.push(part);
        let metadata = match fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(file_error(err)),
        };
        plain(&metadata)?;
        if parts.peek().is_none() {
            return Ok(Some((path, metadata)));
        }
        if !metadata.is_dir() {
            return Err(violation("Sandbox path traverses a non-directory"));
        }
    }
    Ok(None)
}

pub(super) fn ensure_dirs(base: &Path, rel: &str) -> Result<PathBuf, AppError> {
    let mut path = base.to_path_buf();
    for part in rel.split('/').filter(|part| !part.is_empty()) {
        path.push(part);
        match fs::create_dir(&path) {
            Ok(()) => (),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => (),
            Err(err) => return Err(file_error(err)),
        }
        let metadata = fs::symlink_metadata(&path).map_err(file_error)?;
        plain(&metadata)?;
        if !metadata.is_dir() {
            return Err(violation("Sandbox directory is not a directory"));
        }
    }
    Ok(path)
}

pub(super) fn new_file(base: &Path, name: &str) -> Result<fs::File, AppError> {
    let (dir, leaf) = name.rsplit_once('/').unwrap_or(("", name));
    let dir = ensure_dirs(base, dir)?;
    OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(dir.join(leaf))
        .map_err(file_error)
}

pub(super) fn write_new(base: &Path, name: &str, bytes: &[u8]) -> Result<(), AppError> {
    new_file(base, name)?.write_all(bytes).map_err(file_error)
}

impl FilesystemSandboxStore {
    pub(super) fn work(&self, path: &Path) -> Result<PathBuf, AppError> {
        let span = path
            .parent()
            .ok_or_else(|| violation("Invalid span work directory"))?;
        let id = span
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(|| violation("Invalid span work directory"))?;
        run_id(id)?;
        let base = root(&self.sandbox_work_dir)?;
        let expected = base.join(id).join("work");
        if !same(&expected, path) {
            return Err(violation(
                "Sandbox cwd must be the isolated span work directory",
            ));
        }
        root(span)?;
        let work = root(path)?;
        let temp = canonical_or_missing(&self.temp_dir).map_err(file_error)?;
        let os_temp = dunce::canonicalize(env::temp_dir()).map_err(file_error)?;
        if within(&work, &temp) || within(&work, &os_temp) {
            return Err(violation(
                "Sandbox cwd must be outside the temporary directory",
            ));
        }
        Ok(work)
    }

    pub(super) fn archives(&self, create: bool) -> Result<Option<PathBuf>, AppError> {
        let data = root(&self.data_dir)?;
        if create {
            return ensure_dirs(&data, "sandboxes").map(Some);
        }
        match existing(&data, "sandboxes")? {
            Some((path, metadata)) if metadata.is_dir() => Ok(Some(path)),
            Some(_) => Err(violation("Sandbox archive root is not a directory")),
            None => Ok(None),
        }
    }
}
