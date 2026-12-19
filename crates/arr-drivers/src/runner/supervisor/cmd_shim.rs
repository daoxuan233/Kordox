//! Recognize supported Node batch shims without interpreting batch commands.

use arr_kernel_api::{exec::program_kind, ErrorCode};
use arr_types::execution::{LaunchPlan, ProgramKind};
use std::{
    collections::HashMap,
    ffi::OsStr,
    fs::{self, File, Metadata},
    io::{self, Read},
    path::{Component, Path, PathBuf, Prefix},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Mutex, OnceLock,
    },
    time::SystemTime,
};

const SHIM_MAX_BYTES: u64 = 64 * 1024;
const MAX_SCRIPT_COMPONENTS: usize = 64;
// Bound the whole launch, including the shim's ancestors and all PATH probes.
const MAX_PINNED_DIRECTORIES: usize = 256;
pub(super) const MAX_PROBES: usize = 4096;

#[derive(Default)]
pub(super) struct LaunchPins {
    directories: HashMap<PathBuf, usize>,
    files: Vec<File>,
}

impl LaunchPins {
    pub(super) fn push(&mut self, file: File) {
        self.files.push(file);
    }

    pub(super) fn into_vec(self) -> Vec<File> {
        self.files
    }
}

pub(crate) static PLAN_CALLS: AtomicUsize = AtomicUsize::new(0);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LaunchRoute {
    VerifierDirect,
    DriverBatch,
    DriverDirect,
}

/// Only driver batch routes consult the shim planner. VerifierDirect still requires the
/// existing Verifier path and argv validation.
pub fn launch_route(verify_direct: bool, kind: ProgramKind) -> Result<LaunchRoute, ErrorCode> {
    match (verify_direct, kind) {
        (true, ProgramKind::Exe) => Ok(LaunchRoute::VerifierDirect),
        (true, ProgramKind::Other) if !cfg!(windows) => Ok(LaunchRoute::VerifierDirect),
        (true, _) => Err(ErrorCode::ConfigInvalid),
        (false, ProgramKind::Cmd | ProgramKind::Bat) => Ok(LaunchRoute::DriverBatch),
        (false, _) => Ok(LaunchRoute::DriverDirect),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ShimRefusal {
    UnsupportedFormat,
    UnsafePath(&'static str),
}

const UNSAFE_PATH: ShimRefusal = ShimRefusal::UnsafePath("Unsafe shim or launch target path");

/// Resolve exactly one directory entry, without replacing its name by its referent.
pub(super) fn candidate_path(requested: &Path, pins: &mut LaunchPins) -> io::Result<PathBuf> {
    // Windows absolute() can normalize a parent hop before we see the link in it.
    let text = requested.to_str().ok_or_else(unsafe_entry)?;
    if text.is_empty()
        || text.chars().any(char::is_control)
        || text.split(['/', '\\']).any(|part| part == "..")
        || (matches!(requested.components().next(), Some(Component::Prefix(_)))
            && !requested.is_absolute())
    {
        return Err(unsafe_entry());
    }
    if requested.file_name() == Some(requested.as_os_str()) {
        return arr_kernel_api::exec::which_program_entry(requested)
            .ok_or_else(|| io::ErrorKind::NotFound.into());
    }

    let abs = if requested.is_absolute() {
        requested.to_owned()
    } else {
        std::path::absolute(requested)?
    };
    // A missing leaf must not hide a reparse point in the parent chain.
    pin_parent(&abs, pins)?;
    match fs::symlink_metadata(&abs) {
        Ok(_) => return Ok(abs),
        Err(err) if cfg!(windows) && err.kind() == io::ErrorKind::NotFound => (),
        Err(err) => return Err(err),
    }

    // Case correction can select a different entry in a case-sensitive directory.
    let pathext = std::env::var_os("PATHEXT");
    for ext in pathext_extensions(pathext.as_deref())? {
        let mut candidate = abs.clone();
        candidate.as_mut_os_string().push(ext);
        match fs::symlink_metadata(&candidate) {
            Ok(meta) if !meta.is_dir() || is_link(&meta) => return Ok(candidate),
            Ok(_) => (),
            Err(err) if err.kind() == io::ErrorKind::NotFound => (),
            Err(err) => return Err(err),
        }
    }
    Err(io::ErrorKind::NotFound.into())
}

pub(super) fn pathext_extensions(raw: Option<&OsStr>) -> io::Result<Vec<&str>> {
    let raw = raw
        .unwrap_or(OsStr::new(".COM;.EXE;.BAT;.CMD"))
        .to_str()
        .ok_or_else(unsafe_entry)?;
    let mut extensions = Vec::new();
    for ext in raw.split(';').filter(|ext| !ext.is_empty()) {
        let suffix = ext.strip_prefix('.').ok_or_else(unsafe_entry)?;
        // Reserve one probe for the name without an appended extension.
        if extensions.len() >= MAX_PROBES - 1
            || suffix.is_empty()
            || !suffix.bytes().all(|c| c.is_ascii_alphanumeric())
        {
            return Err(unsafe_entry());
        }
        extensions.push(ext);
    }
    Ok(extensions)
}

// Compatibility facade for format-only parser tests. Unsafe paths have no
// LaunchPlan; production callers consume the fallible decision below.
#[cfg(test)]
#[allow(dead_code, reason = "used by the parser integration tests via #[path]")]
pub fn plan(
    program: &Path,
    kind: ProgramKind,
    requested: Option<&Path>,
) -> (LaunchPlan, Vec<File>) {
    // Fixtures provide an adjacent node.exe or inject a lookup via plan_with_node.
    match plan_with_node(program, kind, requested, || None) {
        Ok(planned) => planned,
        Err(reason) => panic!("unsafe paths have no format-only launch plan: {reason:?}"),
    }
}

#[cfg(test)]
pub(super) fn plan_with_node(
    program: &Path,
    kind: ProgramKind,
    requested: Option<&Path>,
    find_node: impl FnOnce() -> Option<PathBuf>,
) -> Result<(LaunchPlan, Vec<File>), ShimRefusal> {
    let mut pins = LaunchPins::default();
    let source = requested
        .map(|path| candidate_path(path, &mut pins))
        .transpose()
        .map_err(|_| UNSAFE_PATH)?;
    let (shim, file) =
        pinned_local(source.as_deref().unwrap_or(program), &mut pins).map_err(|_| UNSAFE_PATH)?;
    if !same_path(&shim, program) {
        return Err(UNSAFE_PATH);
    }
    let plan = match plan_pinned(&shim, &file, kind, &mut pins, |pins| {
        pinned_local(&find_node().ok_or(io::ErrorKind::NotFound)?, pins)
    }) {
        Err(ShimRefusal::UnsupportedFormat) => LaunchPlan::BatchFallback,
        result => result?,
    };
    pins.push(file);
    Ok((plan, pins.into_vec()))
}

pub(super) fn plan_pinned(
    shim: &Path,
    file: &File,
    kind: ProgramKind,
    pins: &mut LaunchPins,
    find_node: impl FnOnce(&mut LaunchPins) -> io::Result<(PathBuf, File)>,
) -> Result<LaunchPlan, ShimRefusal> {
    PLAN_CALLS.fetch_add(1, Ordering::Relaxed);
    match kind {
        ProgramKind::Bat => return Err(ShimRefusal::UnsupportedFormat),
        ProgramKind::Exe | ProgramKind::Other => return Ok(LaunchPlan::Direct),
        ProgramKind::Cmd => (),
    }
    let directory = shim.parent().ok_or(UNSAFE_PATH)?;
    // Cache the text parse, not the resolved targets: the filesystem and PATH
    // can change without modifying the shim.
    let target = cached_target(shim, file)?;

    // A recognized shim must launch the pinned pair or fail. A shell fallback
    // would search again, including names that were absent during validation.
    let adjacent = directory.join("node.exe");
    let adjacent = match pinned_node_candidate(&adjacent, pins).map_err(|_| UNSAFE_PATH)? {
        Some((node, file)) => {
            if program_kind(&node) != ProgramKind::Exe {
                return Err(UNSAFE_PATH);
            }
            pins.push(file);
            Some(node)
        }
        None => None,
    };
    // Adjacent takes precedence, but cannot mask an unsafe child search.
    let context = match find_node(pins) {
        Ok((node, file)) => {
            let kind = program_kind(&node);
            if kind != ProgramKind::Exe && (cfg!(windows) || kind != ProgramKind::Other) {
                return Err(UNSAFE_PATH);
            }
            pins.push(file);
            Some(node)
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => None,
        Err(_) => return Err(UNSAFE_PATH),
    };
    let node = adjacent.or(context).ok_or(UNSAFE_PATH)?;
    let script = resolve_script(directory, &target, pins)?;
    Ok(LaunchPlan::NodeScript { node, script })
}

// Hits must not reread the body. With forbid(unsafe_code), safe Windows std
// supplies creation time but no change counter here: an in-place rewrite
// preserving len/created and restoring mtime is outside the cache guarantee.
// Launch-time no-link and handle checks still run; they don't attest content.
#[derive(Clone, Copy, PartialEq, Eq)]
struct ShimStamp {
    modified: SystemTime,
    len: u64,
    created: Option<SystemTime>,
    #[cfg(unix)]
    unix_change: (u64, u64, i64, i64),
}

impl ShimStamp {
    fn from_metadata(metadata: Metadata) -> Option<Self> {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;

        let len = metadata.len();
        if !metadata.is_file() || len > SHIM_MAX_BYTES {
            return None;
        }
        Some(Self {
            modified: metadata.modified().ok()?,
            len,
            created: metadata.created().ok(),
            #[cfg(unix)]
            unix_change: (
                metadata.dev(),
                metadata.ino(),
                metadata.ctime(),
                metadata.ctime_nsec(),
            ),
        })
    }
}

struct CacheEntry {
    stamp: ShimStamp,
    target: Result<PathBuf, ShimRefusal>,
}

// Keep only the latest metadata stamp per absolute shim path. Extra metadata
// detects more same-mtime/length edits without rereading the body on a hit;
// it cannot distinguish changes that preserve every stamped field.
static PARSED: OnceLock<Mutex<HashMap<PathBuf, CacheEntry>>> = OnceLock::new();

#[cfg(test)]
std::thread_local! {
    static SHIM_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
#[allow(dead_code, reason = "used by the parser integration tests via #[path]")]
pub(crate) fn shim_reads() -> usize {
    SHIM_READS.get()
}

fn cached_target(shim: &Path, file: &File) -> Result<PathBuf, ShimRefusal> {
    let metadata = file.metadata().map_err(|_| UNSAFE_PATH)?;
    if metadata.len() > SHIM_MAX_BYTES {
        return Err(ShimRefusal::UnsupportedFormat);
    }
    let stamp = ShimStamp::from_metadata(metadata).ok_or(UNSAFE_PATH)?;
    let cache = PARSED.get_or_init(Mutex::default);
    if let Some(entry) = cache
        .lock()
        .map_err(|_| UNSAFE_PATH)?
        .get(shim)
        .filter(|entry| entry.stamp == stamp)
    {
        return entry.target.clone();
    }

    #[cfg(test)]
    SHIM_READS.set(SHIM_READS.get() + 1);
    let mut bytes = Vec::with_capacity(stamp.len as usize);
    file.take(stamp.len)
        .read_to_end(&mut bytes)
        .map_err(|_| UNSAFE_PATH)?;
    if bytes.len() as u64 != stamp.len
        || ShimStamp::from_metadata(file.metadata().map_err(|_| UNSAFE_PATH)?) != Some(stamp)
    {
        return Err(UNSAFE_PATH);
    }

    let target = parse_target(&bytes)
        .ok_or(ShimRefusal::UnsupportedFormat)
        .and_then(relative_script);
    cache.lock().map_err(|_| UNSAFE_PATH)?.insert(
        shim.to_path_buf(),
        CacheEntry {
            stamp,
            target: target.clone(),
        },
    );
    target
}

fn parse_target(bytes: &[u8]) -> Option<&str> {
    const NPM_PROLOGUE: &[&str] = &[
        "@ECHO off",
        "GOTO start",
        ":find_dp0",
        "SET dp0=%~dp0",
        "EXIT /b",
        ":start",
        "SETLOCAL",
        "CALL :find_dp0",
        "",
        r#"IF EXIST "%dp0%\node.exe" ("#,
        r#"  SET "_prog=%dp0%\node.exe""#,
        ") ELSE (",
        r#"  SET "_prog=node""#,
        "  SET PATHEXT=%PATHEXT:;.JS;=;%",
        ")",
        "",
    ];

    if bytes.contains(&0) {
        return None;
    }
    let lines: Vec<_> = std::str::from_utf8(bytes).ok()?.lines().collect();
    let target = if let Some([call]) = lines.strip_prefix(NPM_PROLOGUE) {
        quoted_target(
            call,
            r#"endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\"#,
        )?
    } else {
        // pnpm uses %~dp0 directly. Its two exclusive branches must forward
        // the same target, without options or extra environment assignments.
        let ["@SETLOCAL", r#"@IF EXIST "%~dp0\node.exe" ("#, local_call, ") ELSE (", "  @SET PATHEXT=%PATHEXT:;.JS;=;%", path_call, ")"] =
            lines.as_slice()
        else {
            return None;
        };
        let local = quoted_target(local_call, r#"  "%~dp0\node.exe"  "%~dp0\"#)?;
        let path = quoted_target(path_call, r#"  node  "%~dp0\"#)?;
        if local != path {
            return None;
        }
        local
    };
    Some(target)
}

fn quoted_target<'a>(line: &'a str, prefix: &str) -> Option<&'a str> {
    line.strip_prefix(prefix)?.strip_suffix(r#"" %*"#)
}

fn relative_script(target: &str) -> Result<PathBuf, ShimRefusal> {
    // Retain literal parent hops for the layout check in resolve_script.
    let mut relative = PathBuf::new();
    for (index, name) in target.split(['\\', '/']).enumerate() {
        if index >= MAX_SCRIPT_COMPONENTS || (name != ".." && !literal_component(name)) {
            return Err(UNSAFE_PATH);
        }
        relative.push(name);
    }
    Ok(relative)
}

fn literal_component(name: &str) -> bool {
    if name.is_empty()
        || name.ends_with(['.', ' '])
        || name
            .chars()
            .any(|c| c.is_control() || "\"%!:*?/^&|<>".contains(c))
    {
        return false;
    }

    !dos_device(name)
}

// DOS aliases are devices even with a file extension (e.g. NUL.js).
fn dos_device(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end_matches(' ')
        .to_ascii_uppercase();
    let port = stem
        .strip_prefix("COM")
        .or_else(|| stem.strip_prefix("LPT"));
    matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || matches!(
        port,
        Some("1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "\u{b9}" | "\u{b2}" | "\u{b3}")
    )
}

fn script_extension(path: &Path) -> bool {
    path.extension().is_some_and(|ext| {
        ["js", "cjs", "mjs"]
            .iter()
            .any(|allowed| ext.eq_ignore_ascii_case(OsStr::new(allowed)))
    })
}

fn resolve_script(
    directory: &Path,
    target: &Path,
    pins: &mut LaunchPins,
) -> Result<PathBuf, ShimRefusal> {
    let mut path = directory.to_owned();
    for (index, part) in target.components().enumerate() {
        match part {
            Component::Normal(name) => path.push(name),
            Component::ParentDir if index == 0 && directory.ends_with("node_modules/.bin") => {
                path.pop();
            }
            _ => return Err(UNSAFE_PATH),
        }
    }
    let (script, file) = pinned_local(&path, pins).map_err(|_| UNSAFE_PATH)?;
    // Node 24.18.0 cannot load scripts given verbatim paths.
    let verbatim =
        matches!(script.components().next(), Some(Component::Prefix(p)) if p.kind().is_verbatim());
    let in_modules = script.components().any(|component| {
        matches!(component, Component::Normal(name) if name.eq_ignore_ascii_case(OsStr::new("node_modules")))
    });
    if verbatim || !in_modules || !script_extension(&script) {
        return Err(UNSAFE_PATH);
    }
    pins.push(file);
    Ok(script)
}

pub(super) fn pinned_local(path: &Path, parents: &mut LaunchPins) -> io::Result<(PathBuf, File)> {
    pin_candidate(path, parents)?.ok_or_else(unsafe_entry)
}

pub(super) fn pinned_node_candidate(
    path: &Path,
    pins: &mut LaunchPins,
) -> io::Result<Option<(PathBuf, File)>> {
    match pin_candidate(path, pins) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(unsafe_entry()),
        result => result,
    }
}

fn pin_parent<'a>(path: &Path, pins: &'a mut LaunchPins) -> io::Result<&'a File> {
    if !is_local_absolute(path) {
        return Err(unsafe_entry());
    }
    for (index, part) in path.components().enumerate() {
        if index > MAX_PINNED_DIRECTORIES || part == Component::ParentDir {
            return Err(unsafe_entry());
        }
        #[cfg(windows)]
        if let Component::Normal(name) = part {
            let name = name.to_str().ok_or_else(unsafe_entry)?;
            if name.ends_with(['.', ' ']) || name.contains(':') || dos_device(name) {
                return Err(unsafe_entry());
            }
        }
    }
    pin_directories(path.parent().ok_or_else(unsafe_entry)?, pins)
}

fn pin_candidate(path: &Path, parents: &mut LaunchPins) -> io::Result<Option<(PathBuf, File)>> {
    // With forbid(unsafe_code), bind the name at validation time: reject a
    // SUBST/drive alias if canonicalization changes the prefix or components,
    // pin ancestors and leaf (FILE_SHARE_READ denies writes/deletes on Windows),
    // and compare the held file with no-follow metadata at the launch name.
    // File sharing locks filesystem entries, not the DOS device namespace.
    let parent = pin_parent(path, parents)?;
    // Only a plain directory is a non-match in a node search. Check links
    // first, even for directory junctions, and never downgrade an open error.
    let named = plain_metadata(path)?;
    if named.is_dir() {
        // Keep the skipped directory stable for the rest of this search.
        pin_directories(path, parents)?;
        return Ok(None);
    }
    if !named.is_file() {
        return Err(unsafe_entry());
    }
    let file = open_entry(path, false, Some(parent))?;
    let canonical = dunce::canonicalize(path).map_err(|_| unsafe_entry())?;
    if !same_path(&canonical, path) {
        return Err(unsafe_entry());
    }
    let named = plain_metadata(&canonical).map_err(|_| unsafe_entry())?;
    if !matching_file(&file.metadata()?, &named)? {
        return Err(unsafe_entry());
    }
    Ok(Some((canonical, file)))
}

fn pin_directories<'a>(path: &Path, pins: &'a mut LaunchPins) -> io::Result<&'a File> {
    let mut missing = Vec::new();
    let mut parent = None;
    for dir in path.ancestors() {
        // Even on Windows, different case spellings can name distinct entries.
        if let Some(&index) = pins.directories.get(dir) {
            parent = Some(index);
            break;
        }
        if pins.directories.len() + missing.len() >= MAX_PINNED_DIRECTORIES {
            return Err(unsafe_entry());
        }
        missing.push(dir);
    }
    for dir in missing.into_iter().rev() {
        if !plain_metadata(dir)?.is_dir() {
            return Err(unsafe_entry());
        }
        let file = open_entry(dir, true, parent.map(|index| &pins.files[index]))?;
        if !same_path(&dunce::canonicalize(dir).map_err(|_| unsafe_entry())?, dir) {
            return Err(unsafe_entry());
        }
        let index = pins.files.len();
        pins.directories.insert(dir.to_owned(), index);
        pins.push(file);
        parent = Some(index);
    }
    parent
        .map(|index| &pins.files[index])
        .ok_or_else(unsafe_entry)
}

fn same_path(left: &Path, right: &Path) -> bool {
    if cfg!(windows) {
        let mut right = right.components();
        left.components().all(|component| {
            right.next().is_some_and(|other| {
                component
                    .as_os_str()
                    .eq_ignore_ascii_case(other.as_os_str())
            })
        }) && right.next().is_none()
    } else {
        left == right
    }
}

fn matching_file(held: &Metadata, named: &Metadata) -> io::Result<bool> {
    #[cfg(windows)]
    let identity = {
        use std::os::windows::fs::MetadataExt;
        held.file_attributes() == named.file_attributes() && held.created()? == named.created()?
    };
    #[cfg(unix)]
    let identity = {
        use std::os::unix::fs::MetadataExt;
        (held.dev(), held.ino(), held.created().ok())
            == (named.dev(), named.ino(), named.created().ok())
    };
    Ok(identity
        && held.is_file()
        && named.is_file()
        && !is_link(held)
        && held.len() == named.len()
        && held.modified()? == named.modified()?)
}

fn is_local_absolute(path: &Path) -> bool {
    path.is_absolute()
        && match path.components().next() {
            // dunce can retain the verbatim prefix for local drive paths.
            Some(Component::Prefix(prefix)) => {
                matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
            }
            Some(Component::RootDir) => !path.as_os_str().as_encoded_bytes().starts_with(b"//"),
            _ => false,
        }
}

fn plain_metadata(path: &Path) -> io::Result<Metadata> {
    let metadata = fs::symlink_metadata(path)?;
    if is_link(&metadata) {
        return Err(unsafe_entry());
    }
    Ok(metadata)
}

fn is_link(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    metadata.file_type().is_symlink()
}

fn unsafe_entry() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "Unexpected launch file type or identity",
    )
}

fn open_entry(path: &Path, directory: bool, parent: Option<&File>) -> io::Result<File> {
    let expected = |m: &Metadata| if directory { m.is_dir() } else { m.is_file() };
    let file = open_nofollow(path, directory, parent).map_err(|_| unsafe_entry())?;
    let held = file.metadata()?;
    if !expected(&held) || is_link(&held) {
        return Err(unsafe_entry());
    }
    Ok(file)
}

#[cfg(windows)]
fn open_nofollow(path: &Path, directory: bool, _parent: Option<&File>) -> io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt;

    const FILE_SHARE_READ: u32 = 1;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;

    let flags = FILE_FLAG_OPEN_REPARSE_POINT
        | if directory {
            FILE_FLAG_BACKUP_SEMANTICS
        } else {
            0
        };
    fs::OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(flags)
        .open(path)
}

#[cfg(unix)]
fn open_nofollow(path: &Path, directory: bool, parent: Option<&File>) -> io::Result<File> {
    use rustix::fs::{open, openat, Mode, OFlags};

    let mut flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK;
    if directory {
        flags |= OFlags::DIRECTORY;
    }
    let fd = match parent {
        Some(parent) => openat(
            parent,
            path.file_name().ok_or_else(unsafe_entry)?,
            flags,
            Mode::empty(),
        ),
        None => open(path, flags, Mode::empty()),
    }?;
    Ok(fd.into())
}
