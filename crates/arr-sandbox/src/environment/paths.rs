use crate::{denied, SandboxPolicy};
use arr_kernel_api::AppError;
use std::{
    collections::BTreeMap,
    fs, io,
    path::{Path, PathBuf, MAIN_SEPARATOR_STR},
};
use tempfile::{Builder, TempDir};

/// Only existing toolchain subtrees, never a linked substitute or a parent.
pub fn read_roots(real_home: &Path) -> io::Result<Vec<PathBuf>> {
    let home = real_home.canonicalize()?;
    let mut roots = Vec::new();
    for subdir in [
        ".rustup/toolchains",
        ".cargo/registry",
        ".cargo/git",
        ".nvm/versions/node",
    ] {
        let path = home.join(subdir.replace('/', MAIN_SEPARATOR_STR));
        if path.is_dir() && path.canonicalize()? == path {
            roots.push(path);
        }
    }
    Ok(roots)
}

pub fn deny_roots(real_home: &Path) -> Vec<PathBuf> {
    [
        ".cargo/credentials",
        ".cargo/credentials.toml",
        ".npmrc",
        ".netrc",
        ".config/gh",
        ".config/gcloud",
        ".ssh",
        ".aws",
        ".gnupg",
        ".codex",
        ".claude",
        ".claude.json",
        ".gemini",
    ]
    .map(|part| real_home.join(part.replace('/', MAIN_SEPARATOR_STR)))
    .into()
}

fn check_segment(name: &str) -> io::Result<()> {
    if name.is_empty()
        || name.ends_with('.')
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
    {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(())
}

// data_dir is the trusted device-local root; reject aliases below it.
fn managed_dir(data_dir: &Path, parts: &[&str]) -> io::Result<PathBuf> {
    let mut path = data_dir.canonicalize()?;
    let builder = fs::DirBuilder::new();
    #[cfg(unix)]
    let builder = {
        use std::os::unix::fs::DirBuilderExt;
        let mut builder = builder;
        builder.mode(0o700);
        builder
    };
    for part in parts {
        check_segment(part)?;
        path.push(part);
        match builder.create(&path) {
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {}
            result => result?,
        }
        if !path.is_dir() || path.canonicalize()? != path {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
    }
    Ok(path)
}

pub fn cli_state_dir(data_dir: &Path, driver_id: &str, quota_scope: &str) -> io::Result<PathBuf> {
    managed_dir(data_dir, &["cli-state", driver_id, quota_scope])
}

/// Keep the guard until the process tree exits. Never reuse a previous attempt.
pub fn verifier_home(data_dir: &Path, attempt: &str) -> io::Result<TempDir> {
    check_segment(attempt)?;
    let parent = managed_dir(data_dir, &["sandbox-home", "verify"])?;
    let mut builder = Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    builder.prefix(attempt).rand_bytes(0).tempdir_in(parent)
}

/// A snapshot screened against the real (not redirected) home and runtime
/// roots. The merge is pure; all filesystem lookups happen at capture time.
#[derive(Default)]
pub struct InheritedEnv(pub(super) BTreeMap<String, String>);

impl InheritedEnv {
    pub fn capture(
        policy: &SandboxPolicy,
        values: &BTreeMap<String, String>,
        cwd: &Path,
        real_home: &Path,
        runtime_dirs: &[PathBuf],
    ) -> Result<Self, AppError> {
        let mut protected = Vec::new();
        for dir in std::iter::once(real_home).chain(runtime_dirs.iter().map(PathBuf::as_path)) {
            if !dir.is_absolute() {
                return Err(denied("Expected absolute protected directory"));
            }
            let resolved =
                resolve_prefix(dir).ok_or_else(|| denied("Cannot resolve protected directory"))?;
            protected.push(fold(dir));
            protected.push(fold(&resolved));
        }
        if !cwd.is_absolute() {
            return Err(denied("Expected absolute child working directory"));
        }
        let mut safe = BTreeMap::new();
        for name in &policy.env_allow {
            let Some(key) = name.to_str() else {
                continue;
            };
            if let Some(value) = values.get(key) {
                if allowed(value, cwd, &protected) {
                    safe.insert(key.to_owned(), value.clone());
                }
            }
        }
        Ok(Self(safe))
    }
}

fn fold(path: &Path) -> PathBuf {
    let text = path.to_string_lossy().replace('\\', "/");
    PathBuf::from(text.trim_start_matches("//?/").to_lowercase())
}

// Resolve the deepest existing prefix, including aliases whose final leaf
// doesn't exist yet. Broken links and permission errors are not evidence of safety.
pub(crate) fn resolve_prefix(path: &Path) -> Option<PathBuf> {
    for prefix in path.ancestors() {
        match fs::symlink_metadata(prefix) {
            Ok(_) => {
                return Some(
                    prefix
                        .canonicalize()
                        .ok()?
                        .join(path.strip_prefix(prefix).ok()?),
                )
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
            Err(_) => return None,
        }
    }
    None
}

fn allowed(value: &str, cwd: &Path, protected: &[PathBuf]) -> bool {
    let value = value.trim().replace('\\', "/");
    if value.contains(['\0', '"', '\'', '$', '%']) {
        return false;
    }
    // Check every element of search paths as well as single relative paths.
    value.split(';').all(|list| {
        std::env::split_paths(list).all(|part| {
            let Some(text) = part.to_str() else {
                return false;
            };
            let text = text.trim();
            if text.starts_with('~') || text.starts_with("//") {
                return false;
            }
            if text.split('/').any(|piece| piece.trim_end() == "..") {
                return false;
            }
            let candidate = cwd.join(text);
            if !candidate.is_absolute() {
                return false;
            }
            let outside = |path: &Path| {
                let path = fold(path);
                !protected.iter().any(|root| path.starts_with(root))
            };
            outside(&candidate) && resolve_prefix(&candidate).is_some_and(|p| outside(&p))
        })
    })
}
