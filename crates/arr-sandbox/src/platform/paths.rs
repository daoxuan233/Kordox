use crate::{
    denied,
    launcher::{check_forbidden, invocation_name, validate_direct},
    SandboxPolicy,
};
use arr_kernel_api::{
    exec::{program_kind, validate_launch_path, SpawnSpec},
    AppError,
};
use rustix::fs::{fstat, open, openat, statat, AtFlags, Dir, FileType, Mode, OFlags};
use serde::{Deserialize, Serialize};
use std::{
    fs, io,
    os::fd::OwnedFd,
    os::unix::fs::MetadataExt,
    path::{Component, Path, PathBuf},
};

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Identity {
    dev: u64,
    ino: u64,
    change: (i64, i64),
    sha256: [u8; 32],
}

fn valid_path(path: &Path) -> bool {
    path.is_absolute()
        && !path.components().any(|part| part == Component::ParentDir)
        && path
            .to_str()
            .is_some_and(|s| !s.chars().any(char::is_control))
}

fn canonical(path: &Path) -> bool {
    valid_path(path)
        && path
            .canonicalize()
            .is_ok_and(|p| p.as_os_str() == path.as_os_str())
}

fn resolve_denied(path: &Path) -> Result<PathBuf, AppError> {
    if !valid_path(path) {
        return Err(denied("Invalid denied root"));
    }
    crate::environment::resolve_prefix(path)
        .filter(|p| valid_path(p))
        .map(|p| p.components().collect())
        .ok_or_else(|| denied("Cannot resolve denied root"))
}

pub(super) fn normalize_policy(policy: &SandboxPolicy) -> Result<SandboxPolicy, AppError> {
    let mut policy = policy.clone();
    for path in policy
        .read_roots
        .iter_mut()
        .chain(&mut policy.write_roots)
        .chain(std::iter::once(&mut policy.home))
        .chain(&mut policy.state_dir)
    {
        if !valid_path(path) {
            return Err(denied("Invalid sandbox path"));
        }
        *path = path
            .canonicalize()
            .map_err(|_| denied("Cannot resolve sandbox path"))?;
        if !valid_path(path) {
            return Err(denied("Invalid resolved sandbox path"));
        }
    }
    for path in &mut policy.deny_roots {
        *path = resolve_denied(path)?;
    }
    policy.deny_roots.sort_unstable();
    policy.deny_roots.dedup();
    Ok(policy)
}

// INV-10: pin one open file for all checks, including the magic and full
// digest. This is not an atomic path-to-exec guarantee (see wire::exec).
pub(super) fn inspect_executable(path: &Path) -> Result<(Identity, fs::File), AppError> {
    // Reject e.g. a substituted FIFO before a blocking open. Only the
    // descriptor metadata below is authoritative for admission.
    if !canonical(path) || !path.is_file() {
        return Err(denied("Expected canonical executable file"));
    }
    let fd = open(
        path,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(|_| denied("Executable unavailable"))?;
    let mut file = fs::File::from(fd);
    let metadata = file
        .metadata()
        .map_err(|_| denied("Cannot stat executable"))?;
    if !metadata.is_file() || metadata.mode() & 0o111 == 0 {
        return Err(denied("Expected executable file"));
    }
    let sha256 = crate::executable::digest(&mut file, metadata.len())?;
    let after = file
        .metadata()
        .map_err(|_| denied("Cannot stat executable"))?;
    let change = (metadata.ctime(), metadata.ctime_nsec());
    if change != (after.ctime(), after.ctime_nsec()) || after.len() != metadata.len() {
        return Err(denied("Executable changed during inspection"));
    }
    let identity = Identity {
        dev: metadata.dev(),
        ino: metadata.ino(),
        change,
        sha256,
    };
    Ok((identity, file))
}

pub(super) fn target(spec: &SpawnSpec) -> Result<(Identity, fs::File), AppError> {
    invocation_name(spec)?;
    if spec.verify_direct {
        validate_direct(spec)?;
    } else {
        validate_launch_path(&spec.program, program_kind(&spec.program))?;
        check_forbidden(spec, &spec.program)?;
    }
    if !canonical(&spec.cwd) || !spec.cwd.is_dir() {
        return Err(denied("Expected canonical working directory"));
    }
    inspect_executable(&spec.program)
}

fn directory_flags() -> OFlags {
    OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC
}

// Depth-first, one descriptor per level. Never re-resolve a traversed parent.
fn scan(root: OwnedFd) -> io::Result<()> {
    let mut stack = vec![Dir::new(root)?];
    while let Some(dir) = stack.last_mut() {
        let Some(entry) = dir.read() else {
            stack.pop();
            continue;
        };
        let entry = entry?;
        let name = entry.file_name();
        if matches!(name.to_bytes(), b"." | b"..") {
            continue;
        }
        let parent = dir.fd()?;
        let stat = statat(parent, name, AtFlags::SYMLINK_NOFOLLOW)?;
        match FileType::from_raw_mode(stat.st_mode) {
            FileType::Directory => {
                let child = openat(parent, name, directory_flags(), Mode::empty())?;
                let pinned = fstat(&child)?;
                if (pinned.st_dev, pinned.st_ino) != (stat.st_dev, stat.st_ino) {
                    return Err(io::ErrorKind::PermissionDenied.into());
                }
                stack.push(Dir::new(child)?);
            }
            _ if stat.st_nlink > 1 => {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            _ => {}
        }
    }
    Ok(())
}

#[cfg(target_os = "linux")]
pub(super) fn scan_grant(fd: &OwnedFd) -> io::Result<()> {
    scan(openat(fd, ".", directory_flags(), Mode::empty())?)
}

pub(super) fn overlaps(a: &Path, b: &Path) -> bool {
    #[cfg(target_os = "macos")]
    {
        let a = PathBuf::from(a.to_string_lossy().to_lowercase());
        let b = PathBuf::from(b.to_string_lossy().to_lowercase());
        a.starts_with(&b) || b.starts_with(&a)
    }
    #[cfg(target_os = "linux")]
    {
        a.starts_with(b) || b.starts_with(a)
    }
}

// Check the actual host home before clearing the environment, even if the
// caller omitted the usual credential exclusions from its explicit policy.
pub(super) fn protect_host(policy: &SandboxPolicy) -> Result<(), AppError> {
    let home = std::env::var_os("HOME").ok_or_else(|| denied("Missing host home"))?;
    let home = Path::new(&home);
    if !valid_path(home) {
        return Err(denied("Invalid host home"));
    }
    let real = home
        .canonicalize()
        .map_err(|_| denied("Cannot resolve host home"))?;
    if !real.is_dir() || !valid_path(&real) {
        return Err(denied("Invalid host home"));
    }
    let homes = std::iter::once(home).chain((home != real).then_some(real.as_path()));
    for base in homes {
        for logical in crate::environment::deny_roots(base) {
            let resolved = resolve_denied(&logical)?;
            if policy
                .read_roots
                .iter()
                .chain(&policy.write_roots)
                .any(|root| overlaps(root, &logical) || overlaps(root, &resolved))
            {
                return Err(denied("Cannot grant access to host configuration"));
            }
        }
    }
    Ok(())
}

// Landlock grants are additive. A deny under an allowed subtree cannot
// subtract access, so reject such a policy instead of silently widening it.
pub(super) fn validate(policy: &SandboxPolicy, carrier: &Path) -> Result<(), AppError> {
    // Denies were resolved before confinement. Seatbelt may now prohibit even
    // metadata access to them, so revalidate the snapshot without probing them.
    if policy.deny_roots.iter().any(|path| !valid_path(path))
        || policy.deny_roots.windows(2).any(|pair| pair[0] >= pair[1])
    {
        return Err(denied("Invalid denied roots snapshot"));
    }
    for path in policy.read_roots.iter().chain(&policy.write_roots) {
        if !canonical(path)
            || path.parent().is_none()
            || policy.deny_roots.iter().any(|deny| overlaps(path, deny))
            || ["/proc", "/sys", "/dev/fd"]
                .iter()
                .any(|p| overlaps(path, Path::new(p)))
        {
            return Err(denied("Invalid or conflicting sandbox root"));
        }
    }
    for path in std::iter::once(&policy.home).chain(&policy.state_dir) {
        if !canonical(path)
            || !path.is_dir()
            || !policy.write_roots.iter().any(|root| path.starts_with(root))
        {
            return Err(denied("Managed home must be within a writable root"));
        }
    }
    for root in &policy.write_roots {
        if !root.is_dir()
            || overlaps(carrier, root)
            || policy.read_roots.iter().any(|ro| overlaps(root, ro))
        {
            return Err(denied("Invalid writable root"));
        }
        let fd = open(root, directory_flags(), Mode::empty())
            .map_err(|_| denied("Cannot open writable root"))?;
        scan(fd).map_err(|_| denied("Writable tree unreadable or contains hard links"))?;
    }
    Ok(())
}
