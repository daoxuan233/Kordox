//! Private shadows preserve exact disk bytes using stdin and a disposable index.
//! Only integration deltas need Git's built-in worktree conversions.
use std::{
    collections::{BTreeMap, BTreeSet},
    fs, io,
    path::{Path, PathBuf},
    time::Duration,
};

use arr_kernel_api::exec::{ExecServices, SpawnSpec, StdinInput, StdinPlan};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::runtime::Handle;

use super::{
    file_error,
    git::git_sha_ok,
    merge::{disk_mode, hash, regular, GitFileMode},
    path, violation,
};
use crate::{
    error::{AppError, ErrorCode},
    ipc::dto::TranscriptStream,
    runner::contract::{EnvPlan, ProgramKind},
};

const GIT_TIMEOUT: Duration = Duration::from_secs(30);
const PREFIX: &str = "refs/kordox/shadows";
pub(super) const MERGE: &str = "pre-merge";
pub(super) const ROLLBACK: &str = "pre-rollback";
pub(super) const DISCARD: &str = "pre-discard";

fn invalid() -> AppError {
    violation("Cannot verify sandbox snapshot")
}

pub(super) fn missing(reference: &str) -> AppError {
    let mut err = AppError::new(ErrorCode::ShadowMissing, "Sandbox snapshot is unavailable");
    err.detail = Some(json!({"shadowRef":reference}));
    err
}

pub(super) fn reference(kind: &str, id: &str, git: bool) -> Result<String, AppError> {
    path::run_id(id)?;
    match (kind, git) {
        (MERGE | ROLLBACK | DISCARD, true) => Ok(format!("{PREFIX}/{kind}/{id}")),
        (MERGE | ROLLBACK, false) => Ok(format!("file:{kind}/{id}")),
        _ => Err(invalid()),
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Entry {
    pub rel_path: String,
    pub exists: bool,
    pub sha256: Option<String>,
    pub git_mode: Option<GitFileMode>,
}

pub(super) fn compute_state_sha(entries: &[Entry], modes: bool) -> Result<String, AppError> {
    let states = entries
        .iter()
        .map(|e| {
            let mut state = json!({"relPath":e.rel_path,"exists":e.exists,"sha256":e.sha256});
            if modes {
                state["gitMode"] = json!(e.git_mode);
            }
            state
        })
        .collect();
    hash(b"kordox.merge.target.v1\x1f", &Value::Array(states))
}

pub(super) fn validate(entries: &[Entry]) -> Result<(), AppError> {
    let mut seen = BTreeSet::new();
    for e in entries {
        path::project_file(&e.rel_path)?;
        if !seen.insert(path::scope_key(&e.rel_path))
            || e.exists != e.sha256.is_some()
            || e.sha256
                .as_ref()
                .is_some_and(|s| s.len() != 64 || !s.bytes().all(|b| b.is_ascii_hexdigit()))
            || e.git_mode == Some(GitFileMode::Symlink)
            || e.git_mode.is_some() != (e.exists && cfg!(unix))
        {
            return Err(invalid());
        }
    }
    if !entries.windows(2).all(|p| p[0].rel_path < p[1].rel_path)
        || seen.iter().any(|rel| {
            rel.match_indices('/')
                .any(|(i, _)| seen.contains(&rel[..i]))
        })
    {
        return Err(invalid());
    }
    Ok(())
}

fn sha(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

#[derive(Default)]
pub(super) struct Image {
    pub entries: Vec<Entry>,
    pub files: BTreeMap<String, Vec<u8>>,
}

impl Image {
    fn push(&mut self, rel: &str, bytes: Option<Vec<u8>>, mode: Option<GitFileMode>) {
        self.entries.push(Entry {
            rel_path: rel.to_owned(),
            exists: bytes.is_some(),
            sha256: bytes.as_deref().map(sha),
            git_mode: mode,
        });
        if let Some(bytes) = bytes {
            self.files.insert(rel.to_owned(), bytes);
        }
    }

    pub fn capture<'a>(
        root: &Path,
        paths: impl IntoIterator<Item = &'a str>,
    ) -> Result<Self, AppError> {
        let root = path::root(root)?;
        let mut image = Self::default();
        for rel in paths {
            match regular(&root, path::project_file(rel)?)? {
                Some(file) => image.push(
                    rel,
                    Some(fs::read(&file).map_err(file_error)?),
                    disk_mode(&file)?,
                ),
                None => image.push(rel, None, None),
            }
        }
        validate(&image.entries)?;
        Ok(image)
    }

    pub fn state(&self, modes: bool) -> Result<String, AppError> {
        compute_state_sha(&self.entries, modes)
    }
}

#[derive(Clone)]
pub(super) struct Snapshot {
    pub reference: String,
    pub sha: String,
}

struct Index(PathBuf);

impl Drop for Index {
    fn drop(&mut self) {
        for file in [&self.0, &self.0.with_extension("idx.lock")] {
            if let Err(e) = fs::remove_file(file) {
                if e.kind() != io::ErrorKind::NotFound {
                    tracing::warn!("Could not remove private shadow index");
                }
            }
        }
    }
}

enum GitConfigScope {
    ShadowIsolated,
    TargetWorktree,
}

// Invoked only on the SQLite writer or a blocking worker. Keep all Git invocations
// under the host's process supervisor, including the binary stdin/stdout paths.
pub(super) struct Git<'a> {
    exec: &'a ExecServices,
    runtime: &'a Handle,
    root: &'a Path,
    index: Option<Index>,
}

impl<'a> Git<'a> {
    pub fn new(exec: &'a ExecServices, runtime: &'a Handle, root: &'a Path) -> Self {
        Self {
            exec,
            runtime,
            root,
            index: None,
        }
    }

    fn with_index(&self, data: &Path, kind: &str, id: &str) -> Result<Self, AppError> {
        path::run_id(id)?;
        let temp = path::ensure_dirs(&path::root(data)?, "tmp")?;
        let name = if kind == DISCARD {
            format!("shadow-discard-{id}.idx")
        } else {
            format!("shadow-{id}.idx")
        };
        if path::existing(&temp, &name)?.is_some()
            || path::existing(&temp, &format!("{name}.lock"))?.is_some()
        {
            return Err(invalid());
        }
        Ok(Self {
            index: Some(Index(temp.join(name))),
            ..*self
        })
    }

    fn run(&self, args: &[&str], input: Option<Vec<u8>>) -> Result<Vec<u8>, AppError> {
        self.run_expect(GitConfigScope::ShadowIsolated, args, input, 0)
    }

    fn run_expect(
        &self,
        scope: GitConfigScope,
        args: &[&str],
        input: Option<Vec<u8>>,
        expected: i32,
    ) -> Result<Vec<u8>, AppError> {
        let process = self.exec.process()?;
        let (program, kind) = process.resolve_program(Path::new("git"))?;
        if matches!(kind, ProgramKind::Bat | ProgramKind::Cmd) {
            return Err(invalid());
        }
        let null = if cfg!(windows) { "NUL" } else { "/dev/null" };
        let mut env = EnvPlan {
            inherit: true,
            remove: std::env::vars_os()
                .filter_map(|(k, _)| k.into_string().ok())
                .filter(|k| k.to_ascii_uppercase().starts_with("GIT_"))
                .collect(),
            set: Default::default(),
        };
        for (key, value) in [
            ("GIT_OPTIONAL_LOCKS", "0"),
            ("GIT_NO_REPLACE_OBJECTS", "1"),
            ("GIT_LITERAL_PATHSPECS", "1"),
            ("GIT_TERMINAL_PROMPT", "0"),
            ("GIT_AUTHOR_NAME", "Kordox"),
            ("GIT_COMMITTER_NAME", "Kordox"),
            ("GIT_AUTHOR_EMAIL", "kordox@localhost"),
            ("GIT_COMMITTER_EMAIL", "kordox@localhost"),
            ("GIT_AUTHOR_DATE", "946684800 +0000"),
            ("GIT_COMMITTER_DATE", "946684800 +0000"),
        ] {
            env.set.insert(key.into(), value.into());
        }
        if let Some(index) = &self.index {
            env.set.insert(
                "GIT_INDEX_FILE".into(),
                index.0.to_str().ok_or_else(invalid)?.into(),
            );
            env.set.insert(
                "GIT_WORK_TREE".into(),
                self.root.to_str().ok_or_else(invalid)?.into(),
            );
        }
        let mut spec = SpawnSpec::new(program, self.root.to_owned(), env);
        if let GitConfigScope::ShadowIsolated = scope {
            spec.env
                .set
                .insert("GIT_CONFIG_NOSYSTEM".into(), "1".into());
            spec.env.set.insert("GIT_CONFIG_GLOBAL".into(), null.into());
            spec.args
                .extend(["-c".into(), "core.autocrlf=false".into()]);
        }
        for config in [
            "core.fsmonitor=false",
            "core.splitIndex=false",
            "core.sparseCheckout=false",
            "core.longpaths=true",
            "commit.gpgSign=false",
            "i18n.commitEncoding=UTF-8",
            &format!("core.hooksPath={null}"),
        ] {
            spec.args.extend(["-c".into(), config.into()]);
        }
        spec.args.extend(args.iter().map(Into::into));
        spec.timeout = GIT_TIMEOUT;
        spec.raw_output = true;
        if let Some(bytes) = input {
            spec.stdin = StdinPlan::WriteAndClose(StdinInput::Bytes(bytes));
        }
        self.runtime
            .block_on(async {
                let mut child = process.spawn(spec).await?;
                let result = async {
                    let mut out = Vec::new();
                    let mut lines = child.lines().ok_or_else(invalid)?;
                    while let Some(line) = lines.recv().await {
                        let line = line?;
                        if line.stream == TranscriptStream::Stdout {
                            out.extend(line.bytes);
                        }
                    }
                    if child.wait().await?.code != Some(expected) {
                        return Err(invalid());
                    }
                    Ok(out)
                }
                .await;
                if result.is_err() {
                    child
                        .kill_tree()
                        .await
                        .map_err(arr_kernel_api::exec::unconfirmed_tree)?;
                }
                result
            })
            .map_err(|_| invalid())
    }

    fn oid(&self, args: &[&str], input: Option<Vec<u8>>) -> Result<String, AppError> {
        let bytes = self.run(args, input)?;
        let oid = std::str::from_utf8(&bytes).map_err(|_| invalid())?.trim();
        if !git_sha_ok(oid) {
            return Err(invalid());
        }
        Ok(oid.into())
    }

    fn refs(&self, prefix: &str) -> Result<Vec<(String, String)>, AppError> {
        let out = self.run(
            &[
                "for-each-ref",
                "--format=%(refname)%00%(objectname)%00%(symref)",
                prefix,
            ],
            None,
        )?;
        std::str::from_utf8(&out)
            .map_err(|_| invalid())?
            .lines()
            .map(|line| {
                let (name, val) = line.split_once('\0').ok_or_else(invalid)?;
                let oid = val
                    .strip_suffix('\0')
                    .filter(|s| git_sha_ok(s))
                    .ok_or_else(invalid)?;
                Ok((name.to_owned(), oid.to_owned()))
            })
            .collect()
    }

    pub fn check_head(&self, expected: &str) -> Result<(), AppError> {
        if !expected.bytes().all(|b| b == b'0')
            && self.oid(&["rev-parse", "--verify", "HEAD^{commit}"], None)? != expected
        {
            return Err(records::stale("target_head"));
        }
        Ok(())
    }

    fn current(&self, name: &str) -> Result<Option<String>, AppError> {
        Ok(self
            .refs(name)?
            .into_iter()
            .find(|(r, _)| r == name)
            .map(|(_, s)| s))
    }

    fn create(&self, snapshot: &Snapshot) -> Result<(), AppError> {
        self.update(snapshot, &"0".repeat(snapshot.sha.len()))
    }

    fn update(&self, snapshot: &Snapshot, old: &str) -> Result<(), AppError> {
        self.run(
            &[
                "update-ref",
                "--no-deref",
                &snapshot.reference,
                &snapshot.sha,
                old,
            ],
            None,
        )?;
        Ok(())
    }

    pub fn delete(&self, snapshot: &Snapshot) -> Result<(), AppError> {
        if !git_sha_ok(&snapshot.sha)
            || self.current(&snapshot.reference)?.as_ref() != Some(&snapshot.sha)
        {
            return Err(invalid());
        }
        self.run(
            &[
                "update-ref",
                "--no-deref",
                "-d",
                &snapshot.reference,
                &snapshot.sha,
            ],
            None,
        )?;
        Ok(())
    }

    pub fn verify(&self, snapshot: &Snapshot) -> Result<(), AppError> {
        let name = &snapshot.reference;
        if !git_sha_ok(&snapshot.sha)
            || self.current(name)?.as_ref() != Some(&snapshot.sha)
            || self.oid(
                &["rev-parse", "--verify", &format!("{name}^{{commit}}")],
                None,
            )? != snapshot.sha
        {
            return Err(missing(name));
        }
        self.run(&["ls-tree", "-rz", &snapshot.sha], None)?;
        Ok(())
    }

    fn tree(&self, head: &str) -> Result<BTreeMap<String, (GitFileMode, String)>, AppError> {
        if !git_sha_ok(head) {
            return Err(invalid());
        }
        let mut files = BTreeMap::new();
        if head.bytes().all(|b| b == b'0') {
            return Ok(files);
        }
        let raw = self.run(&["ls-tree", "-rz", head], None)?;
        for item in raw.split(|b| *b == 0).filter(|b| !b.is_empty()) {
            let (meta, name) = std::str::from_utf8(item)
                .map_err(|_| invalid())?
                .split_once('\t')
                .ok_or_else(invalid)?;
            let oid = meta
                .split(' ')
                .next_back()
                .filter(|s| git_sha_ok(s))
                .ok_or_else(invalid)?;
            let mode = GitFileMode::from_tree(meta.as_bytes())?;
            files.insert(name.into(), (mode, oid.to_owned()));
        }
        Ok(files)
    }

    fn candidate(
        &self,
        data: &Path,
        kind: &str,
        id: &str,
        head: &str,
        image: &Image,
    ) -> Result<Snapshot, AppError> {
        let reference = reference(kind, id, true)?;
        let git = self.with_index(data, kind, id)?;
        let old = git.tree(head)?;
        let unborn = head.bytes().all(|b| b == b'0');
        git.run(&["read-tree", if unborn { "--empty" } else { head }], None)?;
        if kind == DISCARD
            && !git
                .run(
                    &[
                        "ls-files",
                        "--others",
                        "--ignored",
                        "--exclude-standard",
                        "-z",
                    ],
                    None,
                )?
                .is_empty()
        {
            return Err(invalid());
        }
        for e in &image.entries {
            let rel = &e.rel_path;
            if !e.exists {
                git.run(&["update-index", "--force-remove", "--", rel], None)?;
                continue;
            }
            let mode = match e
                .git_mode
                .or_else(|| old.get(rel).map(|v| v.0))
                .unwrap_or(GitFileMode::Regular)
            {
                GitFileMode::Executable => "100755",
                GitFileMode::Regular => "100644",
                GitFileMode::Symlink => return Err(invalid()),
            };
            let bytes = image.files.get(rel).ok_or_else(invalid)?;
            let oid = git.oid(
                &["hash-object", "-w", "--no-filters", "--stdin"],
                Some(bytes.clone()),
            )?;
            git.run(
                &[
                    "update-index",
                    "--add",
                    "--cacheinfo",
                    &format!("{mode},{oid},{rel}"),
                ],
                None,
            )?;
            if Some(sha(&git.run(&["cat-file", "blob", &oid], None)?)) != e.sha256 {
                return Err(invalid());
            }
        }
        let tree = git.oid(&["write-tree"], None)?;
        let message = format!("kordox {kind} {id}");
        let mut args = vec!["commit-tree", &tree];
        if !unborn {
            args.extend(["-p", head]);
        }
        args.extend(["-m", &message]);
        let sha = git.oid(&args, None)?;
        Ok(Snapshot { reference, sha })
    }

    pub fn discard_candidate(
        &self,
        data: &Path,
        id: &str,
        head: &str,
        files: &BTreeSet<String>,
    ) -> Result<Snapshot, AppError> {
        let mut paths = files.clone();
        paths.extend(self.tree(head)?.into_keys());
        let image = Image::capture(self.root, paths.iter().map(String::as_str))?;
        self.candidate(data, DISCARD, id, head, &image)
    }

    pub fn publish_discard(&self, snapshot: &Snapshot) -> Result<Option<String>, AppError> {
        let previous = self.current(&snapshot.reference)?;
        if let Some(sha) = &previous {
            if sha == &snapshot.sha {
                return Ok(None);
            }
            self.delete(&Snapshot {
                reference: snapshot.reference.clone(),
                sha: sha.clone(),
            })?;
        }
        self.create(snapshot)?;
        Ok(previous)
    }
}

fn directory(data: &Path, reference: &str, create: bool) -> Result<PathBuf, AppError> {
    let suffix = reference.strip_prefix("file:").ok_or_else(invalid)?;
    let (kind, id) = suffix.split_once('/').ok_or_else(invalid)?;
    if self::reference(kind, id, false)? != reference {
        return Err(invalid());
    }
    let data = path::root(data)?;
    if create {
        let parent = path::ensure_dirs(&data, &format!("shadows/{kind}"))?;
        fs::create_dir(parent.join(id)).map_err(file_error)?;
    }
    let (dir, _) = path::existing(&data, &format!("shadows/{suffix}"))?.ok_or_else(invalid)?;
    path::root(&dir)
}

pub(super) fn save(
    data: &Path,
    git: Option<&Git<'_>>,
    kind: &str,
    id: &str,
    head: &str,
    image: &Image,
) -> Result<Snapshot, AppError> {
    if let Some(git) = git {
        let snapshot = git.candidate(data, kind, id, head, image)?;
        git.create(&snapshot)?;
        return Ok(snapshot);
    }
    let reference = reference(kind, id, false)?;
    let dir = directory(data, &reference, true)?;
    write_files(&dir, reference, image)
}

fn write_files(dir: &Path, reference: String, image: &Image) -> Result<Snapshot, AppError> {
    let bytes = serde_json::to_vec(&image.entries).map_err(|_| invalid())?;
    for (name, file) in &image.files {
        path::write_new(dir, &format!("files/{name}"), file)?;
    }
    path::write_new(dir, "manifest.json", &bytes)?;
    Ok(Snapshot {
        reference,
        sha: sha(&bytes),
    })
}

// Only for an authorized, still-unrolled merge under the project lock.
pub(super) fn save_rollback(
    data: &Path,
    git: Option<&Git<'_>>,
    id: &str,
    head: &str,
    image: &Image,
    paths: &[String],
) -> Result<(Snapshot, Option<String>), AppError> {
    if let Some(git) = git {
        let new = git.candidate(data, ROLLBACK, id, head, image)?;
        let previous = git.current(&new.reference)?;
        if let Some(sha) = previous.as_ref().filter(|sha| *sha != &new.sha) {
            // The previous attempt may have had a different HEAD or T3-approved
            // bytes. Rebuild its deterministic commit to bind kind, id and tree.
            let old = Snapshot {
                reference: new.reference.clone(),
                sha: sha.clone(),
            };
            let prior = load(data, Some(git), &old, paths).map_err(|_| invalid())?;
            let commit = git.run(&["cat-file", "commit", sha], None)?;
            let unborn = "0".repeat(sha.len());
            let parent = std::str::from_utf8(&commit)
                .map_err(|_| invalid())?
                .lines()
                .nth(1)
                .and_then(|line| line.strip_prefix("parent "))
                .unwrap_or(&unborn);
            if git.candidate(data, ROLLBACK, id, parent, &prior)?.sha != *sha {
                return Err(invalid());
            }
        }
        // for-each-ref omits dangling symrefs; even a zero-OID update can replace one.
        git.run_expect(
            GitConfigScope::ShadowIsolated,
            &["symbolic-ref", "-q", &new.reference],
            None,
            1,
        )?;
        match &previous {
            Some(old) => git.update(&new, old)?,
            None => git.create(&new)?,
        }
        return Ok((new, previous));
    }

    let name = reference(ROLLBACK, id, false)?;
    let parent = path::ensure_dirs(&path::root(data)?, &format!("shadows/{ROLLBACK}"))?;
    let previous = if path::existing(&parent, id)?.is_some() {
        let (old, old_paths) = file_manifest(data, name.clone(), None)?;
        if old_paths != paths {
            return Err(invalid());
        }
        Some(old)
    } else {
        None
    };
    // Stage first. delete_files rechecks the old digest and verifies every blob.
    let stage = tempfile::tempdir_in(&parent).map_err(file_error)?;
    let new = write_files(stage.path(), name, image)?;
    if let Some(old) = &previous {
        delete_files(data, old)?;
    }
    fs::rename(stage.path(), parent.join(id)).map_err(file_error)?;
    Ok((new, previous.map(|old| old.sha)))
}

pub(super) fn load(
    data: &Path,
    git: Option<&Git<'_>>,
    snapshot: &Snapshot,
    paths: &[String],
) -> Result<Image, AppError> {
    let mut image = Image::default();
    if let Some(git) = git {
        git.verify(snapshot)?;
        let tree = git.tree(&snapshot.sha)?;
        for rel in paths {
            path::project_file(rel)?;
            if let Some((mode, oid)) = tree.get(rel) {
                if *mode == GitFileMode::Symlink {
                    return Err(invalid());
                }
                let bytes = git.run(&["cat-file", "blob", oid], None)?;
                image.push(rel, Some(bytes), cfg!(unix).then_some(*mode));
            } else {
                image.push(rel, None, None);
            }
        }
    } else {
        let dir = directory(data, &snapshot.reference, false)?;
        let read =
            |name: &str| fs::read(regular(&dir, name)?.ok_or_else(invalid)?).map_err(file_error);
        let raw = read("manifest.json")?;
        if sha(&raw) != snapshot.sha {
            return Err(invalid());
        }
        let entries: Vec<Entry> = serde_json::from_slice(&raw).map_err(|_| invalid())?;
        validate(&entries)?;
        if !entries.iter().map(|e| &e.rel_path).eq(paths) {
            return Err(invalid());
        }
        for e in &entries {
            let file = if e.exists {
                Some(read(&format!("files/{}", e.rel_path))?)
            } else {
                None
            };
            image.push(&e.rel_path, file, e.git_mode);
        }
        if image.entries != entries {
            return Err(invalid());
        }
    }
    validate(&image.entries)?;
    Ok(image)
}

use super::{worktree, FilesystemSandboxStore};
use crate::{
    approval::guard::Guard,
    storage::{repo::sandbox_merges as records, Storage},
};

#[doc(hidden)]
pub fn load_rollback_for_test(
    _: arr_kernel_api::TestOnly,
    store: &FilesystemSandboxStore,
    target: &Path,
    merge_id: &str,
    paths: &[String],
) -> Result<BTreeMap<String, Vec<u8>>, AppError> {
    let runtime = Handle::current();
    let git = Git::new(&store.exec, &runtime, target);
    let reference = reference(ROLLBACK, merge_id, true)?;
    let sha = git
        .current(&reference)?
        .ok_or_else(|| missing(&reference))?;
    let snapshot = Snapshot { reference, sha };
    Ok(load(&store.data_dir, Some(&git), &snapshot, paths)?.files)
}

const MAX_AGE_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const KEEP: usize = 50;

#[derive(Debug, Default)]
pub struct GcStats {
    pub removed: usize,
    pub failed: usize,
    pub unparsable: usize,
    pub unattributed: usize,
}

fn file_manifest(
    data: &Path,
    name: String,
    expected: Option<&str>,
) -> Result<(Snapshot, Vec<String>), AppError> {
    let dir = directory(data, &name, false)?;
    let raw = fs::read(regular(&dir, "manifest.json")?.ok_or_else(invalid)?).map_err(file_error)?;
    let entries: Vec<Entry> = serde_json::from_slice(&raw).map_err(|_| invalid())?;
    let digest = sha(&raw);
    if expected.is_some_and(|s| s != digest)
        || serde_json::to_vec(&entries).map_err(|_| invalid())? != raw
    {
        return Err(invalid());
    }
    let snapshot = Snapshot {
        reference: name,
        sha: digest,
    };
    Ok((snapshot, entries.into_iter().map(|e| e.rel_path).collect()))
}

fn file_snapshot(data: &Path, name: String, expected: Option<&str>) -> Result<Snapshot, AppError> {
    let (snapshot, paths) = file_manifest(data, name, expected)?;
    load(data, None, &snapshot, &paths)?;
    Ok(snapshot)
}

pub(super) fn delete_files(data: &Path, snapshot: &Snapshot) -> Result<(), AppError> {
    let dir = directory(data, &snapshot.reference, false)?;
    file_snapshot(data, snapshot.reference.clone(), Some(&snapshot.sha))?;
    fs::remove_dir_all(dir).map_err(file_error)
}

struct Candidate {
    snapshot: Snapshot,
    created: Option<i64>,
    protected: bool,
}

struct Collection<'a> {
    data: &'a Path,
    project: &'a str,
    now: i64,
    git: Option<Git<'a>>,
}

impl Collection<'_> {
    fn collect(
        &self,
        conn: &mut rusqlite::Connection,
        stats: &mut GcStats,
        kind: &str,
    ) -> Result<(), AppError> {
        let rows = records::shadow_owners(conn, kind == DISCARD)?;
        let mut owners = BTreeMap::new();
        for row in &rows {
            owners.insert(row.id.as_str(), row);
            // All member receipts share the batch's pre-merge shadow.
            if kind == MERGE {
                if let Some(id) = row
                    .reference
                    .as_deref()
                    .and_then(|s| s.strip_prefix("refs/kordox/shadows/pre-merge/"))
                {
                    owners.insert(id, row);
                }
            }
        }
        let mut items = Vec::new();
        if let Some(git) = &self.git {
            let prefix = format!("{PREFIX}/{kind}/");
            for (name, sha) in git.refs(&prefix)? {
                let id = name.strip_prefix(&prefix).ok_or_else(invalid)?;
                if path::run_id(id).is_err() {
                    stats.unparsable += 1;
                    continue;
                }
                let (created, protected) = match owners.get(id) {
                    Some(row) if row.project != self.project => continue,
                    Some(row) => {
                        if kind != ROLLBACK && row.reference.as_ref().is_some_and(|r| r != &name) {
                            stats.unattributed += 1;
                            continue;
                        }
                        if kind != ROLLBACK && row.sha.as_ref().is_some_and(|s| s != &sha) {
                            stats.failed += 1;
                            continue;
                        }
                        let created = if row.reference.is_none() {
                            None
                        } else {
                            row.created
                        };
                        (
                            created,
                            worktree::require_terminal(row.run_state).is_err()
                                || (created.is_some() && row.pending),
                        )
                    }
                    None if kind == DISCARD => {
                        stats.unattributed += 1;
                        continue;
                    }
                    None => (None, false),
                };
                items.push(Candidate {
                    snapshot: Snapshot {
                        reference: name,
                        sha,
                    },
                    created,
                    protected,
                });
            }
        }
        if kind != DISCARD {
            if let Some((parent, _)) =
                path::existing(&path::root(self.data)?, &format!("shadows/{kind}"))?
            {
                for child in fs::read_dir(parent).map_err(file_error)? {
                    let id = child.map_err(file_error)?.file_name();
                    let id = id.to_string_lossy();
                    if path::run_id(&id).is_err() {
                        stats.unparsable += 1;
                        continue;
                    }
                    let Some(row) = owners.get(&*id) else {
                        stats.unattributed += 1;
                        continue;
                    };
                    if row.project != self.project {
                        continue;
                    }
                    if row.reference.as_deref() != Some(&reference(MERGE, &id, false)?) {
                        stats.unattributed += 1;
                        continue;
                    }
                    let expected = if kind == MERGE {
                        row.sha.as_deref()
                    } else {
                        None
                    };
                    match file_snapshot(self.data, reference(kind, &id, false)?, expected) {
                        Ok(snapshot) => items.push(Candidate {
                            snapshot,
                            created: row.created,
                            protected: row.pending
                                || worktree::require_terminal(row.run_state).is_err(),
                        }),
                        Err(_) => stats.failed += 1,
                    }
                }
            }
        }
        items.sort_by(|a, b| {
            (b.created, &b.snapshot.reference).cmp(&(a.created, &a.snapshot.reference))
        });
        for (rank, item) in items.into_iter().enumerate() {
            if item.protected
                || item
                    .created
                    .is_some_and(|at| rank < KEEP && self.now.saturating_sub(at) < MAX_AGE_MS)
            {
                continue;
            }
            let snapshot = item.snapshot;
            let mut guard = Guard::pending(
                arr_kernel_api::ActorContext::system(),
                "shadow.gc",
                self.project.into(),
            );
            let result = guard.transaction(conn, |guard, tx| {
                guard.append(
                    tx,
                    arr_kernel_api::AuditOutcome::Succeeded,
                    json!({"shadowRef":snapshot.reference,"orphan":item.created.is_none()}),
                )?;
                if snapshot.reference.starts_with("file:") {
                    delete_files(self.data, &snapshot)
                } else {
                    self.git.as_ref().ok_or_else(invalid)?.delete(&snapshot)
                }
            });
            if result.is_err() {
                stats.failed += 1;
            } else {
                stats.removed += 1;
            }
        }
        Ok(())
    }
}

/// One pass only. Enumeration, attribution and old-value deletion share the
/// project lock with snapshot publication, including the pre-commit gap.
pub async fn gc(
    storage: &Storage,
    store: &FilesystemSandboxStore,
    now: i64,
) -> Result<GcStats, AppError> {
    let mut stats = GcStats::default();
    for (project, root) in storage.shadow_projects().await? {
        let lock = storage.lock_project(&project).await?;
        let store = store.clone();
        let runtime = Handle::current();
        stats = storage
            .write(move |conn| {
                let _lock = lock;
                let root = PathBuf::from(root);
                let git = if path::existing(&root, ".git").is_ok_and(|p| p.is_some()) {
                    if runtime
                        .block_on(worktree::project_git(&store.exec, &root))
                        .is_err()
                    {
                        stats.failed += 1;
                        return Ok(stats);
                    }
                    Some(Git::new(&store.exec, &runtime, &root))
                } else {
                    None
                };
                let collection = Collection {
                    data: &store.data_dir,
                    project: &project,
                    git,
                    now,
                };
                for kind in [MERGE, ROLLBACK, DISCARD] {
                    if collection.collect(conn, &mut stats, kind).is_err() {
                        stats.failed += 1;
                    }
                }
                Ok(stats)
            })
            .await?;
    }
    Ok(stats)
}

impl Git<'_> {
    // The caller has already compared the working image with the reviewed digest.
    // Use the managed directory for ref publication, never the target checkout.
    pub(super) fn save_batch(
        &self,
        data: &Path,
        id: &str,
        head: &str,
        image: &Image,
    ) -> Result<Snapshot, AppError> {
        let snapshot = self.candidate(data, MERGE, id, head, image)?;
        self.check_head(head)?;
        let dir = self.run(&["rev-parse", "--absolute-git-dir"], None)?;
        let dir = std::str::from_utf8(&dir).map_err(|_| invalid())?.trim_end();
        if !Path::new(dir).is_absolute() {
            return Err(invalid());
        }
        // A crash after publishing but before reserving can leave this exact
        // deterministic object behind. Never replace a different ref or symref.
        self.run_expect(
            GitConfigScope::ShadowIsolated,
            &["symbolic-ref", "-q", &snapshot.reference],
            None,
            1,
        )?;
        if self.current(&snapshot.reference)?.is_none() {
            Git::new(self.exec, self.runtime, data).run(
                &[
                    &format!("--git-dir={dir}"),
                    "update-ref",
                    "--no-deref",
                    &snapshot.reference,
                    &snapshot.sha,
                    &"0".repeat(snapshot.sha.len()),
                ],
                None,
            )?;
        }
        self.verify(&snapshot)?;
        Ok(snapshot)
    }

    fn reject_custom_filter(&self, rel: &str) -> Result<(), AppError> {
        let raw = self.run_expect(
            GitConfigScope::TargetWorktree,
            &["check-attr", "-z", "filter", "--", rel],
            None,
            0,
        )?;
        let mut fields = std::str::from_utf8(&raw)
            .map_err(|_| invalid())?
            .split_terminator('\0');
        if fields.next() != Some(rel) || fields.next() != Some("filter") {
            return Err(invalid());
        }
        let value = fields.next().ok_or_else(invalid)?;
        if fields.next().is_some() {
            return Err(invalid());
        }
        // check-attr also prints these sentinels for literal driver names.
        // Only exit 1 (no matching config) rules out an external driver.
        if matches!(value, "unspecified" | "unset") {
            let driver = format!(r"^filter\.{value}\.(clean|smudge|process)$");
            if self
                .run_expect(
                    GitConfigScope::TargetWorktree,
                    &["config", "--name-only", "--get-regexp", &driver],
                    None,
                    1,
                )
                .is_ok()
            {
                return Ok(());
            }
        }
        let mut error = violation("Batch merge does not support custom Git filters");
        error.detail = Some(json!({
            "reason": "unsupported_git_filter",
            "failedPath": arr_types::redact::Redactor::diagnostics().location(rel)
        }));
        Err(error)
    }

    // Compare and write both versions as the target checkout would see them,
    // but never run an external filter or materialize a symlink.
    pub(super) fn delta(&self, from: &str, to: &str) -> Result<(Image, Image), AppError> {
        // The digest binds the tip. Require the intermediate commits to be
        // exactly its first-parent chain rather than unrelated object IDs.
        if !git_sha_ok(from)
            || !git_sha_ok(to)
            || self.oid(&["rev-parse", "--verify", &format!("{to}^1")], None)? != from
        {
            return Err(invalid());
        }
        let raw = self.run(
            &[
                "diff-tree",
                "--no-commit-id",
                "--no-renames",
                "--no-abbrev",
                "--no-ext-diff",
                "--no-textconv",
                "-r",
                "--raw",
                "-z",
                from,
                to,
                "--",
            ],
            None,
        )?;
        let mut fields = std::str::from_utf8(&raw)
            .map_err(|_| invalid())?
            .split_terminator('\0');
        let mut records = BTreeMap::new();
        while let Some(header) = fields.next() {
            let name = path::project_file(fields.next().ok_or_else(invalid)?)?;
            let parts: Vec<_> = header
                .strip_prefix(':')
                .ok_or_else(invalid)?
                .split(' ')
                .collect();
            if parts.len() != 5
                || !matches!(parts[4], "A" | "D" | "M")
                || records.insert(name, parts).is_some()
            {
                return Err(invalid());
            }
        }
        let mut before = Image::default();
        let mut after = Image::default();
        for (name, fields) in records {
            self.reject_custom_filter(name)?;
            let path = format!("--path={name}");
            for (i, image) in [(0, &mut before), (1, &mut after)] {
                let oid = fields[i + 2];
                if !git_sha_ok(oid) {
                    return Err(invalid());
                }
                if fields[i] == "000000" {
                    image.push(name, None, None);
                } else {
                    let mode = GitFileMode::from_tree(fields[i].as_bytes())?;
                    if mode == GitFileMode::Symlink {
                        return Err(invalid());
                    }
                    let bytes = self.run_expect(
                        GitConfigScope::TargetWorktree,
                        &["cat-file", "--filters", &path, oid],
                        None,
                        0,
                    )?;
                    image.push(name, Some(bytes), cfg!(unix).then_some(mode));
                }
            }
        }
        validate(&before.entries)?;
        validate(&after.entries)?;
        Ok((before, after))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shadow_prefixes_require_canonical_ids() {
        let id = "00112233-4455-6677-8899-aabbccddeeff";
        for kind in [MERGE, ROLLBACK, DISCARD] {
            assert!(path::run_id(kind).is_err());
            assert!(reference(kind, id, true).is_ok());
            for bad in [id.to_uppercase(), id.replace('-', ""), format!("{{{id}}}")] {
                assert!(reference(kind, &bad, true).is_err());
            }
        }
    }
}
