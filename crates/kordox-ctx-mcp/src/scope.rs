use arr_mod_context::secure_fs::Dir;
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use std::fs::File;
use std::io::{self, ErrorKind};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};

fn denied() -> io::Error {
    io::Error::new(ErrorKind::PermissionDenied, "outside read policy")
}

fn safe_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    if name.is_empty()
        || name.ends_with(['.', ' '])
        || name.contains([':', '\\', '/'])
        || (cfg!(windows) && name.contains('~'))
        || name.chars().any(char::is_control)
        || matches!(
            stem.trim_end(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        )
    {
        return false;
    }
    !["COM", "LPT"].iter().any(|prefix| {
        stem.trim_end().strip_prefix(prefix).is_some_and(|n| {
            matches!(
                n,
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
    })
}

fn credential(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    matches!(n.as_str(), ".git" | ".ssh")
        || n.starts_with(".env")
        || n.starts_with("id_")
        || n.ends_with(".pem")
        || n.ends_with(".key")
}

pub(crate) fn local_path(path: &Path) -> io::Result<PathBuf> {
    if path.components().any(|c| c == Component::ParentDir) {
        return Err(denied());
    }
    #[cfg(windows)]
    if let Some(Component::Prefix(p)) = path.components().next() {
        use std::path::Prefix;
        match p.kind() {
            Prefix::Disk(_) => (),
            Prefix::VerbatimDisk(_) => {
                let s = path.to_str().ok_or_else(denied)?;
                return local_path(Path::new(s.strip_prefix(r"\\?\").ok_or_else(denied)?));
            }
            _ => return Err(denied()),
        }
    }
    Ok(path.to_path_buf())
}

pub(crate) fn root(path: &Path) -> io::Result<(PathBuf, Dir)> {
    let path = local_path(path)?;
    if !path.is_absolute() {
        return Err(denied());
    }
    let dir = Dir::open(&path, false)?;
    let canonical = local_path(&path.canonicalize()?)?;
    if path != canonical {
        return Err(denied());
    }
    Ok((path, dir))
}

fn rules(dir: &Dir, at: &Path) -> io::Result<Gitignore> {
    let mut builder = GitignoreBuilder::new(at);
    builder
        .case_insensitive(cfg!(windows))
        .map_err(|_| denied())?;
    match dir.read(".gitignore", 1024 * 1024) {
        Ok(bytes) => {
            let text = std::str::from_utf8(&bytes).map_err(|_| denied())?;
            for line in text.trim_start_matches('\u{feff}').lines() {
                builder.add_line(None, line).map_err(|_| denied())?;
            }
        }
        Err(e) if e.kind() == ErrorKind::NotFound => (),
        Err(e) => return Err(e),
    }
    builder.build().map_err(|_| denied())
}

fn ignored(stack: &[Gitignore], path: &Path, directory: bool) -> bool {
    stack
        .iter()
        .rev()
        .map(|r| r.matched(path, directory))
        .find(|m| !m.is_none())
        .is_some_and(|m| m.is_ignore())
}

pub struct Scope {
    work: PathBuf,
    wd: Dir,
    bundle: Option<(PathBuf, Dir)>,
    git_dir: Option<PathBuf>,
}

fn git_command(work: &Path) -> Command {
    let mut c = Command::new("git");
    for (key, _) in std::env::vars_os() {
        if key
            .to_string_lossy()
            .to_ascii_uppercase()
            .starts_with("GIT_")
        {
            c.env_remove(key);
        }
    }
    c.env("GIT_CONFIG_NOSYSTEM", "1")
        .env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        )
        .env("GIT_ALLOW_PROTOCOL", "")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .arg("-C")
        .arg(work)
        .arg("--no-pager")
        .args(["-c", "core.fsmonitor=false"])
        .stdin(Stdio::null())
        .stderr(Stdio::null());
    c
}

fn discover_git_dir(work: &Path, wd: &Dir) -> io::Result<PathBuf> {
    // Accept ordinary repositories and linked worktrees, but never discover a parent repo.
    if wd.child(".git", false).is_err() {
        wd.open_file(".git", false)?;
    }
    let output = git_command(work)
        .args(["rev-parse", "--show-toplevel", "--absolute-git-dir"])
        .output()?;
    if !output.status.success() {
        return Err(denied());
    }
    let mut paths = std::str::from_utf8(&output.stdout)
        .map_err(|_| denied())?
        .lines();
    let top = Path::new(paths.next().ok_or_else(denied)?);
    let dir = Path::new(paths.next().ok_or_else(denied)?);
    if paths.next().is_some() || root(top)?.0 != work {
        return Err(denied());
    }
    Ok(root(dir)?.0)
}

fn allowed(name: &str) -> bool {
    safe_name(name) && !credential(name) && !name.eq_ignore_ascii_case(".kordox")
}

impl Scope {
    pub fn new(work: &Path, bundle: Option<&Path>) -> io::Result<Self> {
        let (work, wd) = root(work)?;
        let bundle = bundle.map(root).transpose()?;
        if let Some((base, _)) = &bundle {
            if work.starts_with(base) {
                return Err(denied());
            }
            if let Ok(rel) = base.strip_prefix(&work) {
                // Only the top-level materialization namespace may contain .kordox.
                let rel = rel.strip_prefix(".kordox/ctx").unwrap_or(rel);
                for name in rel.iter() {
                    if !allowed(name.to_str().ok_or_else(denied)?) {
                        return Err(denied());
                    }
                }
            }
        }
        // Non-Git scopes still support the other tools. Never retry discovery at call time.
        let git_dir = discover_git_dir(&work, &wd).ok();
        Ok(Self {
            work,
            wd,
            bundle,
            git_dir,
        })
    }

    pub(crate) fn git(&self) -> io::Result<Command> {
        let dir = self.git_dir.as_deref().ok_or_else(denied)?;
        // Git can follow a gitfile even at an explicit GIT_DIR. Require a real directory.
        Dir::open(dir, false)?;
        let mut command = git_command(&self.work);
        command.env("GIT_DIR", dir).env("GIT_WORK_TREE", &self.work);
        Ok(command)
    }

    fn in_bundle(&self, path: &Path) -> bool {
        self.bundle
            .as_ref()
            .is_some_and(|(base, _)| path.starts_with(base))
    }

    pub(crate) fn contains(&self, path: &Path) -> bool {
        path.starts_with(&self.work) || self.in_bundle(path)
    }

    fn locate(&self, path: &Path) -> io::Result<(PathBuf, &Path, &Dir)> {
        let (base, rel) = if let Some(rel) = path.to_str().and_then(|p| p.strip_prefix("bundle:")) {
            (&self.bundle.as_ref().ok_or_else(denied)?.0, Path::new(rel))
        } else {
            (&self.work, path)
        };
        if rel.is_absolute()
            || rel.has_root()
            || !rel.components().all(|c| matches!(c, Component::Normal(_)))
        {
            return Err(denied());
        }
        let full = base.join(rel);
        if let Some((bundle, bd)) = &self.bundle {
            if full.starts_with(bundle) {
                return Ok((full, bundle, bd));
            }
        }
        Ok((full, &self.work, &self.wd))
    }

    fn inspect(&self, path: &Path, allow_missing: bool) -> io::Result<(PathBuf, Option<File>)> {
        let (full, base, root) = self.locate(path)?;
        let mut parts = full
            .strip_prefix(base)
            .map_err(|_| denied())?
            .components()
            .peekable();
        let mut at = base.to_path_buf();
        let mut stack = vec![rules(root, base)?];
        let mut child = None;
        let mut missing = false;
        while let Some(c) = parts.next() {
            let Component::Normal(os) = c else {
                return Err(denied());
            };
            let name = os.to_str().ok_or_else(denied)?;
            at.push(name);
            let directory = parts.peek().is_some();
            if !allowed(name) || ignored(&stack, &at, directory) {
                return Err(denied());
            }
            let parent = child.as_ref().unwrap_or(root);
            if !directory {
                if missing {
                    return Ok((full, None));
                }
                return match parent.open_file(name, false) {
                    Ok(f) => Ok((full, Some(f))),
                    Err(e) if allow_missing && e.kind() == ErrorKind::NotFound => Ok((full, None)),
                    Err(e) => Err(e),
                };
            }
            if !missing {
                match parent.child(name, false) {
                    Ok(dir) => {
                        stack.push(rules(&dir, &at)?);
                        child = Some(dir);
                    }
                    Err(e) if allow_missing && e.kind() == ErrorKind::NotFound => missing = true,
                    Err(e) => return Err(e),
                }
            }
        }
        Err(denied())
    }

    pub fn open(&self, path: &Path) -> io::Result<(String, File)> {
        let (full, file) = self.inspect(path, false)?;
        let label = if let Ok(rel) = full.strip_prefix(&self.work) {
            relative_name(rel)
        } else {
            let (base, _) = self.bundle.as_ref().ok_or_else(denied)?;
            format!(
                "bundle:{}",
                relative_name(full.strip_prefix(base).map_err(|_| denied())?)
            )
        };
        Ok((label, file.ok_or_else(denied)?))
    }

    pub(crate) fn historical(&self, path: &Path) -> bool {
        path.is_relative()
            && !path.to_string_lossy().contains(':')
            && !self.in_bundle(&self.work.join(path))
            && self.inspect(path, true).is_ok()
    }

    pub(crate) fn visit(
        &self,
        mut visitor: impl FnMut(&Path, File) -> io::Result<()>,
    ) -> io::Result<()> {
        self.walk(&self.work, &self.wd, &mut vec![], &mut visitor)
    }

    fn walk(
        &self,
        at: &Path,
        dir: &Dir,
        stack: &mut Vec<Gitignore>,
        visitor: &mut impl FnMut(&Path, File) -> io::Result<()>,
    ) -> io::Result<()> {
        stack.push(rules(dir, at)?);
        let mut entries = dir.names()?;
        entries.sort_unstable();
        for name in entries {
            let Some(name) = name.to_str() else { continue };
            let path = at.join(name);
            if !allowed(name) || self.in_bundle(&path) {
                continue;
            }
            if let Ok(child) = dir.child(name, false) {
                if !ignored(stack, &path, true) {
                    self.walk(&path, &child, stack, visitor)?;
                }
            } else if !ignored(stack, &path, false) {
                if let Ok(file) = dir.open_file(name, false) {
                    visitor(path.strip_prefix(&self.work).map_err(|_| denied())?, file)?;
                }
            }
        }
        stack.pop();
        Ok(())
    }
}

pub(crate) fn relative_name(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}
