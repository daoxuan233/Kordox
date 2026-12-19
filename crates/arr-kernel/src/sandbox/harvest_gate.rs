use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    fmt::Write as _,
    fs,
    future::Future,
    io::{self, Read},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, Weak},
};

use arr_kernel_api::{exec::ExecServices, HookCtx, HookOutcome, HookPoint};
use arr_types::harvest::{Change, PackageJsonChange, ScanInput, GATES_HOOK};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::{
    error::AppError,
    kernel::HookRegistry,
    paths::is_link_or_reparse,
    storage::{
        repo::{card_worktrees::CardWorktree, harvest_findings::Finding},
        Storage,
    },
};

use super::{
    file_error,
    git::{git_sha_ok, WorktreeGit},
    path, violation,
};

tokio::task_local! { static SCAN: ScanInput; }

/// Only available while the kernel is evaluating this harvest on the controller.
pub fn with_scan_input<T>(f: impl FnOnce(&ScanInput) -> T) -> Option<T> {
    SCAN.try_with(f).ok()
}

pub(super) async fn with_scan<T>(input: ScanInput, scan: impl Future<Output = T>) -> T {
    SCAN.scope(input, scan).await
}

pub(super) async fn enforce(
    db: &Storage,
    row: &CardWorktree,
    findings: Vec<Finding>,
) -> Result<(), AppError> {
    if findings.is_empty() {
        return Ok(());
    }
    db.record_harvest_findings(row.id.clone(), findings).await?;
    Err(violation("Harvest blocked by an integrity finding"))
}

pub(super) async fn scan(
    hooks: &HookRegistry,
    row: &CardWorktree,
    sha: &str,
    input: Option<ScanInput>,
) -> Result<Vec<Finding>, AppError> {
    let required = hooks.registered(HookPoint::AfterHarvest, GATES_HOOK);
    let hook = hooks.run(
        HookCtx::AfterHarvest {
            run_id: &row.run_id,
            task_card_id: &row.task_card_id,
            card_worktree_id: &row.id,
            base_sha: &row.base_sha,
            harvest_sha: sha,
        },
        HookOutcome::Continue,
    );
    let evaluation = match input {
        Some(input) => with_scan(input, hook).await,
        None => hook.await,
    };
    let mut complete = false;
    let mut findings = Vec::new();
    for amendment in evaluation.amendments {
        if let Some(risks) = amendment.get("harvestFindings") {
            findings.extend(Finding::risks(risks.clone())?);
            complete = true;
        }
    }
    if required && !complete {
        return Err(violation("Harvest risk scan did not finish"));
    }
    Ok(findings)
}

pub(super) async fn scan_commit(
    db: &Storage,
    hooks: &HookRegistry,
    row: &CardWorktree,
    git: &WorktreeGit,
    sha: &str,
    write_scope: &[String],
) -> Result<(Vec<u8>, Vec<Finding>), AppError> {
    let checked = inspect_commit(
        git,
        &row.base_sha,
        sha,
        hooks
            .registered(HookPoint::AfterHarvest, GATES_HOOK)
            .then(|| write_scope.to_vec()),
    )
    .await;
    if let Err(error) = &checked {
        let finding = enforce(
            db,
            row,
            vec![Finding::blocked(
                "git_integrity",
                ".",
                "unverifiable_commit",
            )],
        )
        .await;
        // Record the integrity finding, but do not replace Git's tree receipt
        // with the (ordinary) policy or database error from recording it.
        if !arr_kernel_api::exec::tree_unconfirmed(error) {
            finding?;
        }
    }
    let checked = checked?;
    enforce(db, row, checked.findings).await?;
    let findings = scan(hooks, row, sha, checked.scan).await?;
    Ok((checked.name_status, findings))
}

pub(crate) fn digest(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn git_name(part: &str) -> bool {
    let part = part.trim_end_matches([' ', '.']).to_ascii_lowercase();
    part == ".git" || part.starts_with("git~")
}

fn path_finding(value: &str) -> Option<Finding> {
    if value.split(['/', '\\']).any(git_name) {
        Some(Finding::blocked(
            "git_integrity",
            value,
            "git_metadata_path",
        ))
    } else if path::relative(value).is_err() {
        Some(Finding::blocked("path_integrity", value, "unsafe_path"))
    } else {
        None
    }
}

/// Validate a complete Git tree inventory, including directory-prefix collisions.
pub fn check_paths<'a>(names: impl IntoIterator<Item = &'a str>) -> Vec<Finding> {
    let mut folded = BTreeMap::new();
    let mut findings = Vec::new();
    for name in names {
        if let Some(finding) = path_finding(name) {
            findings.push(finding);
            continue;
        }
        let mut part = name;
        loop {
            match folded.entry(part.to_lowercase()) {
                std::collections::btree_map::Entry::Occupied(old) => {
                    if *old.get() != part {
                        let mut finding =
                            Finding::blocked("path_integrity", part, "case_collision");
                        finding.detail["otherPath"] = json!(old.get());
                        findings.push(finding);
                    }
                    break;
                }
                std::collections::btree_map::Entry::Vacant(entry) => {
                    entry.insert(part);
                }
            }
            let Some((parent, _)) = part.rsplit_once('/') else {
                break;
            };
            part = parent;
        }
    }
    findings
}

fn absolute(target: &str) -> bool {
    target.starts_with(['/', '\\']) || target.as_bytes().get(1) == Some(&b':')
}

// Resolve each hop before processing the next component, including ".." after a link.
fn escapes(name: &str, target: &str, mut link: impl FnMut(&str) -> Option<String>) -> bool {
    fn parts(value: &str) -> impl DoubleEndedIterator<Item = String> + '_ {
        value.split(['/', '\\']).map(str::to_owned)
    }
    if target.is_empty() || absolute(target) || target.contains('\0') {
        return true;
    }
    let mut at: Vec<_> = name.split('/').map(str::to_owned).collect();
    at.pop();
    let mut pending: VecDeque<_> = parts(target).collect();
    let mut hops = 0;
    while let Some(part) = pending.pop_front() {
        match part.as_str() {
            "" | "." => continue,
            ".." => {
                if at.pop().is_none() {
                    return true;
                }
            }
            _ => {
                if git_name(&part)
                    || (cfg!(windows) && (part.ends_with(['.', ' ']) || part.contains(':')))
                {
                    return true;
                }
                at.push(part);
                if let Some(target) = link(&at.join("/")) {
                    hops += 1;
                    if hops > 40 || target.is_empty() || absolute(&target) || target.contains('\0')
                    {
                        return true;
                    }
                    at.pop();
                    for item in parts(&target).rev() {
                        pending.push_front(item);
                    }
                }
            }
        }
    }
    false
}

pub(super) fn check_disk(root: &Path) -> Result<Vec<Finding>, AppError> {
    check_disk_layout(root, true)
}

pub(super) fn check_disk_layout(root: &Path, git_checkout: bool) -> Result<Vec<Finding>, AppError> {
    if path::root(root).is_err() {
        return Ok(vec![Finding::blocked(
            "path_integrity",
            ".",
            "unsafe_checkout_root",
        )]);
    }
    let mut pending = vec![String::new()];
    let mut findings = Vec::new();
    let mut links = BTreeMap::new();
    let mut names = Vec::new();
    while let Some(dir) = pending.pop() {
        for entry in fs::read_dir(root.join(&dir)).map_err(file_error)? {
            let entry = entry.map_err(file_error)?;
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                findings.push(Finding::blocked("path_integrity", &dir, "non_unicode_path"));
                continue;
            };
            if git_checkout && dir.is_empty() && name == ".git" {
                continue;
            }
            let rel = if dir.is_empty() {
                name.to_owned()
            } else {
                format!("{dir}/{name}")
            };
            names.push(rel.clone());
            if path_finding(&rel).is_some() {
                continue;
            }
            if gitmodules(&rel) {
                findings.push(Finding::blocked(
                    "git_integrity",
                    &rel,
                    "gitmodules_or_gitlink",
                ));
                continue;
            }
            let meta = fs::symlink_metadata(entry.path()).map_err(file_error)?;
            if is_link_or_reparse(&meta) {
                let target = fs::read_link(entry.path())
                    .ok()
                    .and_then(|p| p.into_os_string().into_string().ok())
                    .unwrap_or_default();
                if !git_checkout {
                    findings.push(Finding::blocked("symlink", &rel, "seed_workspace_link"));
                }
                links.insert(rel.to_lowercase(), (rel, target));
            } else if meta.is_dir() {
                pending.push(rel);
            } else if !meta.is_file() {
                findings.push(Finding::blocked("path_integrity", &rel, "special_file"));
            }
        }
    }
    findings.extend(check_paths(names.iter().map(String::as_str)));
    for (rel, target) in links.values() {
        if escapes(rel, target, |key| {
            links
                .get(&key.to_lowercase())
                .map(|(_, target)| target.clone())
        }) {
            findings.push(Finding::blocked("symlink", rel, "escaping_link"));
        }
    }
    Ok(findings)
}

#[derive(PartialEq, Eq)]
struct TreeEntry {
    mode: String,
    oid: String,
}

async fn tree(git: &WorktreeGit, sha: &str) -> Result<BTreeMap<String, TreeEntry>, AppError> {
    if !git_sha_ok(sha) {
        return Err(violation("Invalid harvest commit"));
    }
    let raw = git
        .command_full(&["ls-tree", "-r", "-t", "-z", "--full-tree", sha])
        .await?;
    let mut entries = BTreeMap::new();
    for record in records(&raw) {
        let (header, name) = std::str::from_utf8(record)
            .ok()
            .and_then(|s| s.split_once('\t'))
            .ok_or_else(|| violation("Invalid Git tree entry"))?;
        let mut header = header.split(' ');
        let (Some(mode), Some(_), Some(oid), None) =
            (header.next(), header.next(), header.next(), header.next())
        else {
            return Err(violation("Invalid Git tree entry"));
        };
        if !git_sha_ok(oid)
            || entries
                .insert(
                    name.into(),
                    TreeEntry {
                        mode: mode.into(),
                        oid: oid.into(),
                    },
                )
                .is_some()
        {
            return Err(violation("Invalid Git tree object"));
        }
    }
    Ok(entries)
}

pub(super) struct ChangeSet {
    pub name_status: Vec<u8>,
    pub findings: Vec<Finding>,
    pub scan: Option<ScanInput>,
}

pub(crate) fn changed_paths(raw: &[u8]) -> Result<Vec<(&[u8], &str)>, AppError> {
    let mut fields = records(raw);
    let mut paths = Vec::new();
    while let Some(status) = fields.next() {
        let rel = fields
            .next()
            .and_then(|name| std::str::from_utf8(name).ok())
            .ok_or_else(|| violation("Git diff reports an invalid path"))?;
        if !matches!(status, b"A" | b"D" | b"M" | b"T") {
            return Err(violation("Git diff reports an invalid change"));
        }
        paths.push((status, rel));
    }
    Ok(paths)
}

// Git's -z records have exactly one terminal separator, not an empty last record.
fn records(raw: &[u8]) -> impl Iterator<Item = &[u8]> {
    raw.strip_suffix(&[0])
        .unwrap_or(raw)
        .split(|b| *b == 0)
        .take(if raw.is_empty() { 0 } else { usize::MAX })
}

async fn blob(git: &WorktreeGit, entry: Option<&TreeEntry>) -> Result<Option<Vec<u8>>, AppError> {
    match entry {
        Some(entry) if matches!(entry.mode.as_str(), "100644" | "100755" | "120000") => git
            .command_full(&["cat-file", "blob", &entry.oid])
            .await
            .map(Some),
        _ => Ok(None),
    }
}

fn gitmodules(name: &str) -> bool {
    name.split('/')
        .any(|part| part.eq_ignore_ascii_case(".gitmodules"))
}

pub(super) async fn inspect_tree_pair(
    git: &WorktreeGit,
    base: &str,
    head: &str,
) -> Result<Vec<Finding>, AppError> {
    inspect_trees(git, &tree(git, base).await?, &tree(git, head).await?).await
}

async fn inspect_trees(
    git: &WorktreeGit,
    before: &BTreeMap<String, TreeEntry>,
    entries: &BTreeMap<String, TreeEntry>,
) -> Result<Vec<Finding>, AppError> {
    let mut findings = check_paths(entries.keys().map(String::as_str));
    let names: BTreeSet<_> = before.keys().chain(entries.keys()).collect();
    let changed = names
        .iter()
        .filter(|&&name| before.get(name) != entries.get(name));
    // Compare parsed entries, not the configurable diff presentation.
    findings.extend(check_paths(changed.map(|name| name.as_str())));
    for name in names {
        if gitmodules(name)
            || [before.get(name), entries.get(name)]
                .into_iter()
                .flatten()
                .any(|entry| entry.mode == "160000")
        {
            findings.push(Finding::blocked(
                "git_integrity",
                name,
                "gitmodules_or_gitlink",
            ));
        }
    }
    let mut links = BTreeMap::new();
    for (name, entry) in entries {
        if entry.mode == "120000" {
            let bytes = blob(git, Some(entry)).await?.unwrap_or_default();
            links.insert(
                name.to_lowercase(),
                (name, String::from_utf8(bytes).unwrap_or_default()),
            );
        }
    }
    for (name, target) in links.values() {
        if escapes(name, target, |key| {
            links
                .get(&key.to_lowercase())
                .map(|(_, target)| target.clone())
        }) {
            findings.push(Finding::blocked("symlink", name, "escaping_link"));
        }
    }
    Ok(findings)
}

pub(super) async fn inspect_commit(
    git: &WorktreeGit,
    base: &str,
    sha: &str,
    write_scope: Option<Vec<String>>,
) -> Result<ChangeSet, AppError> {
    if !git_sha_ok(base) || !git_sha_ok(sha) {
        return Err(violation("Invalid harvest commit"));
    }
    let parent = git
        .command(&["rev-list", "--parents", "-n", "1", sha, "--"])
        .await?;
    if std::str::from_utf8(&parent).ok().map(str::trim_end) != Some(&format!("{sha} {base}")) {
        return Err(violation("Harvest is not a single commit on the card base"));
    }
    let entries = tree(git, sha).await?;
    let before = tree(git, base).await?;
    let findings = inspect_trees(git, &before, &entries).await?;
    if !findings.is_empty() {
        return Ok(ChangeSet {
            name_status: Vec::new(),
            findings,
            scan: None,
        });
    }
    let range = format!("{base}..{sha}");
    let name_status = git
        .command_full(&[
            "-c",
            "diff.ignoreSubmodules=none",
            "diff",
            "--name-status",
            "-z",
            "--no-relative",
            "--no-renames",
            "--no-ext-diff",
            "--no-textconv",
            &range,
            "--",
        ])
        .await?;
    let changes = changed_paths(&name_status)?;
    let mut input = Vec::new();
    for (_, name) in changes {
        let old = before.get(name);
        let new = entries.get(name);
        let leaf = name.rsplit('/').next().unwrap_or(name);
        if write_scope.is_some() {
            let package_json = if leaf.eq_ignore_ascii_case("package.json") {
                Some(PackageJsonChange {
                    before: blob(git, old).await?,
                    after: blob(git, new).await?,
                })
            } else {
                None
            };
            input.push(Change {
                path: name.into(),
                symlink: new.is_some_and(|e| e.mode == "120000"),
                package_json,
            });
        }
    }
    let patch = if write_scope.is_some() {
        // Do not let .gitattributes suppress additions from the secret scanner.
        git.command_full(&[
            "-c",
            "core.quotePath=false",
            "-c",
            "diff.ignoreSubmodules=none",
            "diff",
            "--text",
            "--unified=0",
            "--output-indicator-new=+",
            "--output-indicator-old=-",
            "--output-indicator-context= ",
            "--no-color",
            "--no-relative",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "--no-renames",
            "--no-ext-diff",
            "--no-textconv",
            &range,
            "--",
        ])
        .await?
    } else {
        Vec::new()
    };
    let scan = write_scope.map(|write_scope| ScanInput {
        write_scope,
        changes: input,
        patch,
    });
    Ok(ChangeSet {
        name_status,
        findings,
        scan,
    })
}

#[derive(Clone, Serialize, PartialEq)]
struct Reference {
    oid: String,
    symbolic: Option<String>,
}

async fn refs(git: &WorktreeGit) -> Result<BTreeMap<String, Reference>, AppError> {
    let bytes = git
        .command_strict(&[
            "for-each-ref",
            "--format=%(refname)%00%(objectname)%00%(symref)",
            "--",
        ])
        .await?;
    let text = std::str::from_utf8(&bytes).map_err(|_| violation("Git refs are not Unicode"))?;
    let mut refs = BTreeMap::new();
    for line in text.lines() {
        let mut fields = line.split('\0');
        let (Some(name), Some(oid), Some(target), None) =
            (fields.next(), fields.next(), fields.next(), fields.next())
        else {
            return Err(violation("Invalid Git reference snapshot"));
        };
        if !name.starts_with("refs/")
            || name.chars().any(char::is_whitespace)
            || target.chars().any(char::is_whitespace)
            || !git_sha_ok(oid)
        {
            return Err(violation("Invalid Git reference snapshot"));
        }
        if !name.starts_with("refs/kordox/") {
            refs.insert(
                name.to_owned(),
                Reference {
                    oid: oid.into(),
                    symbolic: (!target.is_empty()).then(|| target.into()),
                },
            );
        }
    }
    Ok(refs)
}

#[derive(Clone)]
enum Node {
    Directory,
    File {
        hash: String,
        bytes: Vec<u8>,
        permissions: fs::Permissions,
    },
    Unsafe,
}

impl PartialEq for Node {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Directory, Self::Directory) => true,
            (
                Self::File {
                    hash, permissions, ..
                },
                Self::File {
                    hash: actual,
                    permissions: actual_permissions,
                    ..
                },
            ) => hash == actual && permissions == actual_permissions,
            _ => false,
        }
    }
}

fn node_path(root: &Path, name: &Path) -> PathBuf {
    if name.as_os_str().is_empty() {
        root.to_path_buf()
    } else {
        root.join(name)
    }
}

fn inventory(
    root: &Path,
    keep_bytes: bool,
    exclude_kordox: bool,
) -> Result<BTreeMap<PathBuf, Node>, AppError> {
    let mut nodes = BTreeMap::new();
    let mut pending = vec![PathBuf::new()];
    while let Some(name) = pending.pop() {
        let at = node_path(root, &name);
        let meta = match fs::symlink_metadata(&at) {
            Ok(meta) => meta,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(file_error(error)),
        };
        let unsafe_link = is_link_or_reparse(&meta);
        // Exempt managed refs, not a reparse point replacing their directory.
        if exclude_kordox && name == Path::new("kordox") && meta.is_dir() && !unsafe_link {
            continue;
        }
        let node = if unsafe_link {
            Node::Unsafe
        } else if meta.is_dir() {
            for entry in fs::read_dir(&at).map_err(file_error)? {
                pending.push(name.join(entry.map_err(file_error)?.file_name()));
            }
            Node::Directory
        } else if meta.is_file() {
            let mut file = fs::File::open(at).map_err(file_error)?;
            let mut hash = Sha256::new();
            let mut bytes = Vec::new();
            let mut buffer = [0; 16 * 1024];
            loop {
                let len = file.read(&mut buffer).map_err(file_error)?;
                if len == 0 {
                    break;
                }
                hash.update(&buffer[..len]);
                if keep_bytes {
                    bytes.extend_from_slice(&buffer[..len]);
                }
            }
            Node::File {
                hash: hex::encode(hash.finalize()),
                bytes,
                permissions: meta.permissions(),
            }
        } else {
            Node::Unsafe
        };
        nodes.insert(name, node);
    }
    Ok(nodes)
}

fn remove_node(at: &Path) -> io::Result<()> {
    let meta = fs::symlink_metadata(at)?;
    if meta.is_dir() {
        fs::remove_dir(at)
    } else {
        #[cfg(windows)]
        {
            use std::os::windows::fs::FileTypeExt;
            if meta.file_type().is_symlink_dir() {
                return fs::remove_dir(at);
            }
        }
        fs::remove_file(at)
    }
}

struct Protected {
    label: &'static str,
    root: PathBuf,
    nodes: BTreeMap<PathBuf, Node>,
}

impl Protected {
    fn inventory(&self, keep_bytes: bool) -> Result<BTreeMap<PathBuf, Node>, AppError> {
        inventory(&self.root, keep_bytes, self.label == "common/refs")
    }
}

fn restore_nodes(
    root: &Path,
    expected: &BTreeMap<PathBuf, Node>,
    actual: &BTreeMap<PathBuf, Node>,
) -> Result<(), AppError> {
    for (name, node) in actual.iter().rev() {
        if expected.get(name) != Some(node) {
            remove_node(&node_path(root, name)).map_err(file_error)?;
        }
    }
    for (name, node) in expected {
        if actual.get(name) == Some(node) {
            continue;
        }
        let at = node_path(root, name);
        match node {
            Node::Directory => fs::create_dir(&at).map_err(file_error)?,
            Node::File {
                bytes, permissions, ..
            } => {
                use std::io::Write;
                let mut file = fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(at)
                    .map_err(file_error)?;
                file.write_all(bytes).map_err(file_error)?;
                file.set_permissions(permissions.clone())
                    .map_err(file_error)?;
            }
            Node::Unsafe => return Err(violation("Unsafe snapshot entry")),
        }
    }
    Ok(())
}

#[derive(Default)]
struct CommonGitCoordinator {
    gate: Arc<tokio::sync::Mutex<()>>,
    active: Mutex<Weak<SharedGitSnapshot>>,
}

#[derive(Clone, Default)]
pub struct SharedBaselines {
    coordinators: Arc<Mutex<BTreeMap<PathBuf, Arc<CommonGitCoordinator>>>>,
}

impl SharedBaselines {
    fn coordinator(&self, common: &Path) -> Arc<CommonGitCoordinator> {
        let mut map = self.coordinators.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|path, coord| {
            path == common
                || Arc::strong_count(coord) > 1
                || coord
                    .active
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .strong_count()
                    > 0
        });
        Arc::clone(map.entry(common.to_path_buf()).or_default())
    }
}

pub(super) struct CommonLockTarget {
    coord: Arc<CommonGitCoordinator>,
    common: PathBuf,
}

impl CommonLockTarget {
    pub(super) async fn lock(self) -> CommonLock {
        let guard = Arc::clone(&self.coord.gate).lock_owned().await;
        CommonLock {
            _guard: guard,
            coord: self.coord,
            common: self.common,
        }
    }
}

pub(super) struct CommonLock {
    _guard: tokio::sync::OwnedMutexGuard<()>,
    coord: Arc<CommonGitCoordinator>,
    common: PathBuf,
}

impl CommonLock {
    pub(super) fn reacquire_handle(&self) -> CommonLockTarget {
        CommonLockTarget {
            coord: Arc::clone(&self.coord),
            common: self.common.clone(),
        }
    }

    pub(super) fn sync_created_branch(&self, branch: &str, oid: &str) -> Result<(), AppError> {
        let Some(shared) = self
            .coord
            .active
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .upgrade()
        else {
            return Ok(());
        };
        let Some(rel) = arrangement_rel(branch) else {
            return Err(violation("Invalid managed worktree branch"));
        };
        let full_ref = format!("refs/heads/{branch}");
        match read_safe_branch_nodes(&self.common, &rel, oid) {
            Ok((dir_node, file_node)) => {
                let mut state = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(common_refs) = state.roots.iter_mut().find(|r| r.label == "common/refs")
                {
                    common_refs
                        .nodes
                        .entry(PathBuf::from("heads"))
                        .or_insert(Node::Directory);
                    common_refs
                        .nodes
                        .entry(PathBuf::from("heads").join("arrangement"))
                        .or_insert(dir_node);
                    common_refs.nodes.insert(rel, file_node);
                }
                state.refs.insert(
                    full_ref,
                    Reference {
                        oid: oid.to_owned(),
                        symbolic: None,
                    },
                );
                Ok(())
            }
            Err(err) if err.code == crate::error::ErrorCode::NotFound => {
                safe_optional_ref_parents(&self.common)?;
                let state = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                let no_loose_baseline = state
                    .roots
                    .iter()
                    .find(|r| r.label == "common/refs")
                    .is_some_and(|r| !r.nodes.contains_key(&rel));
                let logical_matches = matches!(
                    state.refs.get(&full_ref),
                    Some(Reference { oid: existing, symbolic: None }) if existing == oid
                );
                if no_loose_baseline
                    && logical_matches
                    && baseline_has_packed_ref_oid(&state, &full_ref, oid)
                {
                    Ok(())
                } else {
                    Err(err)
                }
            }
            Err(err) => Err(err),
        }
    }

    pub(super) fn sync_removed_branch(&self, branch: &str) -> Result<(), AppError> {
        let Some(shared) = self
            .coord
            .active
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .upgrade()
        else {
            return Ok(());
        };
        let Some(rel) = arrangement_rel(branch) else {
            return Err(violation("Invalid managed worktree branch"));
        };
        let full_ref = format!("refs/heads/{branch}");
        let arrangement_dir = PathBuf::from("heads").join("arrangement");
        let dir_meta = fs::symlink_metadata(self.common.join("refs").join(&arrangement_dir));
        let mut state = shared.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(common_refs) = state.roots.iter_mut().find(|r| r.label == "common/refs") {
            common_refs.nodes.remove(&rel);
            let has_children = common_refs
                .nodes
                .keys()
                .any(|p| p != &arrangement_dir && p.starts_with(&arrangement_dir));
            if !has_children {
                match dir_meta {
                    Err(e) if e.kind() == io::ErrorKind::NotFound => {
                        common_refs.nodes.remove(&arrangement_dir);
                    }
                    Ok(meta) if meta.is_dir() && !is_link_or_reparse(&meta) => {
                        common_refs
                            .nodes
                            .entry(arrangement_dir)
                            .or_insert(Node::Directory);
                    }
                    _ => {}
                }
            }
        }
        if let Some(packed_root) = state
            .roots
            .iter_mut()
            .find(|r| r.label == "common/packed-refs")
        {
            let old_packed = packed_root
                .nodes
                .get(Path::new(""))
                .and_then(|node| match node {
                    Node::File {
                        bytes, permissions, ..
                    } if has_packed_ref(bytes, &full_ref) => {
                        Some((bytes.clone(), permissions.clone()))
                    }
                    _ => None,
                });
            if let Some((old_bytes, old_permissions)) = old_packed {
                sync_packed_refs_after_delete(
                    &self.common.join("packed-refs"),
                    &old_bytes,
                    &old_permissions,
                    &full_ref,
                    &mut packed_root.nodes,
                );
            }
        }
        state.refs.remove(&full_ref);
        Ok(())
    }
}

async fn common_and_linked_dirs(git: &WorktreeGit) -> Result<(PathBuf, PathBuf), AppError> {
    let dirs = git
        .command(&[
            "rev-parse",
            "--path-format=absolute",
            "--git-common-dir",
            "--git-dir",
        ])
        .await?;
    let dirs =
        std::str::from_utf8(&dirs).map_err(|_| violation("Git metadata paths are not Unicode"))?;
    let (common, linked) = dirs
        .lines()
        .next()
        .zip(dirs.lines().nth(1))
        .ok_or_else(|| violation("Git metadata paths are incomplete"))?;
    let common = path::root(dunce::simplified(Path::new(common)))?;
    let linked = path::root(dunce::simplified(Path::new(linked)))?;
    Ok((common, linked))
}

pub(super) async fn lock_common(
    shared_baselines: &SharedBaselines,
    git: &WorktreeGit,
) -> Result<CommonLock, AppError> {
    let (common, _) = common_and_linked_dirs(git).await?;
    let coord = shared_baselines.coordinator(&common);
    #[cfg(test)]
    if let Ok(before) = LOCK_BEFORE_ACQUIRE.try_with(Arc::clone) {
        before.notify_one();
    }
    let guard = Arc::clone(&coord.gate).lock_owned().await;
    Ok(CommonLock {
        _guard: guard,
        coord,
        common,
    })
}

#[cfg(test)]
tokio::task_local! {
    static LOCK_BEFORE_ACQUIRE: Arc<tokio::sync::Notify>;
}

#[cfg(test)]
#[derive(Clone)]
struct CaptureHooks {
    before_gate: Arc<tokio::sync::Barrier>,
    after_wait: Option<Arc<tokio::sync::Notify>>,
    inside_gate: Option<(Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>)>,
}

#[cfg(test)]
tokio::task_local! {
    static CAPTURE_HOOKS: CaptureHooks;
}

struct SharedSnapshotState {
    roots: Vec<Protected>,
    refs: BTreeMap<String, Reference>,
}

pub(crate) struct SharedGitSnapshot {
    state: Mutex<SharedSnapshotState>,
}

pub(super) struct GitSnapshot {
    coord: Arc<CommonGitCoordinator>,
    shared: Arc<SharedGitSnapshot>,
    card_roots: Vec<Protected>,
}

impl GitSnapshot {
    pub(super) async fn capture(
        shared_baselines: &SharedBaselines,
        git: &WorktreeGit,
        checkout: &Path,
    ) -> Result<Self, AppError> {
        let (common, linked) = common_and_linked_dirs(git).await?;
        let coord = shared_baselines.coordinator(&common);
        #[cfg(test)]
        let hook = CAPTURE_HOOKS.try_with(|h| h.clone()).ok();
        #[cfg(test)]
        if let Some(h) = &hook {
            h.before_gate.wait().await;
            if let Some(after) = &h.after_wait {
                after.notified().await;
            }
        }
        let _gate = Arc::clone(&coord.gate).lock_owned().await;
        #[cfg(test)]
        if let Some(CaptureHooks {
            inside_gate: Some((entered, proceed)),
            ..
        }) = &hook
        {
            entered.notify_one();
            proceed.notified().await;
        }
        let existing_shared = coord
            .active
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .upgrade();
        let mut card_targets = Vec::new();
        if !path::same(&common, &linked) {
            card_targets.extend([("linked", linked), ("checkout/.git", checkout.join(".git"))]);
        }
        let shared_targets = if existing_shared.is_none() {
            vec![
                ("common/HEAD", common.join("HEAD")),
                ("common/config", common.join("config")),
                ("common/hooks", common.join("hooks")),
                ("common/info", common.join("info")),
                ("common/refs", common.join("refs")),
                ("common/packed-refs", common.join("packed-refs")),
            ]
        } else {
            Vec::new()
        };
        let (shared_roots, card_roots) = tokio::task::spawn_blocking(move || {
            let snap = |targets: Vec<(&'static str, PathBuf)>| {
                targets
                    .into_iter()
                    .map(|(label, root)| {
                        let nodes = inventory(&root, true, label == "common/refs")?;
                        if nodes.values().any(|node| matches!(node, Node::Unsafe)) {
                            return Err(violation(
                                "Protected Git metadata contains an unsafe entry",
                            ));
                        }
                        Ok(Protected { label, root, nodes })
                    })
                    .collect::<Result<Vec<_>, _>>()
            };
            Ok::<_, AppError>((snap(shared_targets)?, snap(card_targets)?))
        })
        .await
        .map_err(|_| violation("Git metadata snapshot failed"))??;
        let shared = match existing_shared {
            Some(shared) => shared,
            None => {
                let candidate = Arc::new(SharedGitSnapshot {
                    state: Mutex::new(SharedSnapshotState {
                        roots: shared_roots,
                        refs: refs(git).await?,
                    }),
                });
                *coord.active.lock().unwrap_or_else(|e| e.into_inner()) =
                    Arc::downgrade(&candidate);
                candidate
            }
        };
        Ok(Self {
            coord,
            shared,
            card_roots,
        })
    }

    pub(super) fn summary(&self) -> Value {
        let state = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        let files: BTreeMap<_, _> = state
            .roots
            .iter()
            .chain(&self.card_roots)
            .flat_map(|root| {
                root.nodes.iter().filter_map(|(path, node)| match node {
                    Node::File { hash, .. } => Some((protected_name(root.label, path), hash)),
                    _ => None,
                })
            })
            .collect();
        json!({"files": files, "refs": state.refs})
    }

    pub(super) async fn verify(&self, exec: &ExecServices, project: &Path) -> Vec<Finding> {
        let _gate = Arc::clone(&self.coord.gate).lock_owned().await;
        let (mut findings, safe_git, expected_refs) = {
            let state = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            let mut findings = Vec::new();
            let mut safe_git = true;
            for protected in state.roots.iter().chain(&self.card_roots) {
                let Some(parent) = protected.root.parent() else {
                    continue;
                };
                let actual = path::root(parent).and_then(|_| protected.inventory(false));
                match actual {
                    Ok(actual) if actual == protected.nodes => (),
                    Ok(actual) => {
                        let restored = restore_nodes(&protected.root, &protected.nodes, &actual)
                            .is_ok()
                            && protected
                                .inventory(false)
                                .is_ok_and(|actual| actual == protected.nodes);
                        safe_git &= restored;
                        for path in protected
                            .nodes
                            .keys()
                            .chain(actual.keys())
                            .collect::<BTreeSet<_>>()
                        {
                            if protected.nodes.get(path) != actual.get(path) {
                                findings.push(Finding::git_metadata(
                                    &protected_name(protected.label, path),
                                    restored,
                                ));
                            }
                        }
                    }
                    Err(_) => {
                        safe_git = false;
                        findings.push(Finding::git_metadata(protected.label, false));
                    }
                }
            }
            (findings, safe_git, safe_git.then(|| state.refs.clone()))
        };
        if safe_git {
            if let Some(expected_refs) = expected_refs {
                match self.verify_refs(exec, project, &expected_refs).await {
                    Ok(changed) => findings.extend(changed),
                    Err(_) => findings.push(Finding::git_metadata("refs", false)),
                }
            }
        }
        findings
    }

    async fn verify_refs(
        &self,
        exec: &ExecServices,
        project: &Path,
        expected_refs: &BTreeMap<String, Reference>,
    ) -> Result<Vec<Finding>, AppError> {
        let git = WorktreeGit::open(exec, project).await?;
        let actual = refs(&git).await?;
        let mut changed = Vec::new();
        let mut updates = String::new();
        for name in expected_refs
            .keys()
            .chain(actual.keys())
            .collect::<BTreeSet<_>>()
        {
            let before = expected_refs.get(name);
            let after = actual.get(name);
            if before == after
                || matches!((before, after), (Some(a), Some(b)) if a.symbolic.is_some() && a.symbolic == b.symbolic)
            {
                continue;
            }
            changed.push(name);
            let _ = writeln!(updates, "option no-deref");
            match (before, after) {
                (Some(old), Some(new)) if old.symbolic.is_some() => {
                    let expect = new
                        .symbolic
                        .as_ref()
                        .map_or_else(|| format!("oid {}", new.oid), |sym| format!("ref {sym}"));
                    let _ = writeln!(
                        updates,
                        "symref-update {name} {} {expect}",
                        old.symbolic.as_deref().unwrap_or_default()
                    );
                }
                (Some(old), None) if old.symbolic.is_some() => {
                    let _ = writeln!(
                        updates,
                        "symref-create {name} {}",
                        old.symbolic.as_deref().unwrap_or_default()
                    );
                }
                (Some(old), Some(new)) => {
                    let _ = writeln!(updates, "update {name} {} {}", old.oid, new.oid);
                }
                (Some(old), None) => {
                    let _ = writeln!(updates, "create {name} {}", old.oid);
                }
                (None, Some(new)) if new.symbolic.is_some() => {
                    let _ = writeln!(
                        updates,
                        "symref-delete {name} {}",
                        new.symbolic.as_deref().unwrap_or_default()
                    );
                }
                (None, Some(new)) => {
                    let _ = writeln!(updates, "delete {name} {}", new.oid);
                }
                (None, None) => unreachable!(),
            }
        }
        let restored = updates.is_empty()
            || (git.update_refs(updates.into_bytes()).await.is_ok()
                && refs(&git).await.is_ok_and(|refs| &refs == expected_refs));
        Ok(changed
            .into_iter()
            .map(|name| Finding::git_metadata(name, restored))
            .collect())
    }
}

fn arrangement_rel(branch: &str) -> Option<PathBuf> {
    let leaf = branch.strip_prefix("arrangement/")?;
    if leaf.is_empty() || leaf.contains(['/', '\\', '\0']) || leaf == "." || leaf == ".." {
        return None;
    }
    Some(PathBuf::from("heads").join("arrangement").join(leaf))
}

fn read_safe_branch_nodes(
    common: &Path,
    rel: &Path,
    expected_oid: &str,
) -> Result<(Node, Node), AppError> {
    let refs_root = common.join("refs");
    let heads = refs_root.join("heads");
    let arrangement = heads.join("arrangement");
    let file_path = refs_root.join(rel);
    for dir in [&refs_root, &heads, &arrangement] {
        let meta = fs::symlink_metadata(dir).map_err(file_error)?;
        if is_link_or_reparse(&meta) || !meta.is_dir() {
            return Err(violation("Protected Git metadata contains an unsafe entry"));
        }
    }
    let meta = fs::symlink_metadata(&file_path).map_err(file_error)?;
    if is_link_or_reparse(&meta) || !meta.is_file() {
        return Err(violation("Protected Git metadata contains an unsafe entry"));
    }
    let bytes = fs::read(&file_path).map_err(file_error)?;
    let text = std::str::from_utf8(&bytes)
        .map_err(|_| violation("Git ref file is not Unicode"))?
        .trim_end_matches(['\r', '\n']);
    if text != expected_oid || !git_sha_ok(text) {
        return Err(violation("Managed Git branch OID does not match snapshot"));
    }
    let hash = hex::encode(Sha256::digest(&bytes));
    Ok((
        Node::Directory,
        Node::File {
            hash,
            bytes,
            permissions: meta.permissions(),
        },
    ))
}

fn non_target_packed_lines<'a>(bytes: &'a [u8], full_ref: &str) -> Option<Vec<&'a str>> {
    let text = std::str::from_utf8(bytes).ok()?;
    let mut kept = Vec::new();
    let mut skip_peeled = false;
    for line in text.lines() {
        if line.starts_with('#') {
            skip_peeled = false;
            continue;
        }
        if line.starts_with('^') {
            if !skip_peeled {
                kept.push(line);
            }
            continue;
        }
        skip_peeled = false;
        let (oid, name) = line.split_once(' ')?;
        if !git_sha_ok(oid) {
            return None;
        }
        if name == full_ref {
            skip_peeled = true;
            continue;
        }
        kept.push(line);
    }
    Some(kept)
}

fn has_packed_ref(bytes: &[u8], full_ref: &str) -> bool {
    let Ok(text) = std::str::from_utf8(bytes) else {
        return false;
    };
    text.lines().any(|line| {
        !line.starts_with('#')
            && !line.starts_with('^')
            && line
                .split_once(' ')
                .is_some_and(|(_, name)| name == full_ref)
    })
}

fn safe_optional_ref_parents(common: &Path) -> Result<(), AppError> {
    let refs_root = common.join("refs");
    let heads = refs_root.join("heads");
    let arrangement = heads.join("arrangement");
    for dir in [&refs_root, &heads, &arrangement] {
        match fs::symlink_metadata(dir) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(file_error(e)),
            Ok(meta) if is_link_or_reparse(&meta) || !meta.is_dir() => {
                return Err(violation("Protected Git metadata contains an unsafe entry"));
            }
            Ok(_) => {}
        }
    }
    Ok(())
}

fn baseline_has_packed_ref_oid(state: &SharedSnapshotState, full_ref: &str, oid: &str) -> bool {
    let Some(packed_root) = state.roots.iter().find(|r| r.label == "common/packed-refs") else {
        return false;
    };
    let Some(Node::File { bytes, .. }) = packed_root.nodes.get(Path::new("")) else {
        return false;
    };
    let Ok(text) = std::str::from_utf8(bytes) else {
        return false;
    };
    text.lines().any(|line| {
        !line.starts_with('#')
            && !line.starts_with('^')
            && line
                .split_once(' ')
                .is_some_and(|(entry_oid, name)| entry_oid == oid && name == full_ref)
    })
}

fn strip_packed_ref_bytes(old_bytes: &[u8], full_ref: &str) -> Option<Vec<u8>> {
    let text = std::str::from_utf8(old_bytes).ok()?;
    let mut out = String::with_capacity(old_bytes.len());
    let mut skip_peeled = false;
    for raw_line in text.split_inclusive('\n') {
        let line = raw_line.trim_end_matches(['\r', '\n']);
        if line.starts_with('#') {
            skip_peeled = false;
            out.push_str(raw_line);
            continue;
        }
        if line.starts_with('^') {
            if !skip_peeled {
                out.push_str(raw_line);
            }
            continue;
        }
        skip_peeled = false;
        let (oid, name) = line.split_once(' ')?;
        if !git_sha_ok(oid) {
            return None;
        }
        if name == full_ref {
            skip_peeled = true;
            continue;
        }
        out.push_str(raw_line);
    }
    Some(out.into_bytes())
}

fn canonical_packed_refs_header_ok(disk_bytes: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(disk_bytes) else {
        return false;
    };
    let mut saw_header = false;
    for (idx, raw_line) in text.split_inclusive('\n').enumerate() {
        if !raw_line.ends_with('\n') {
            return false;
        }
        let line = &raw_line[..raw_line.len() - 1];
        if line.contains('\r') {
            return false;
        }
        if !line.starts_with('#') {
            continue;
        }
        if idx != 0 || saw_header {
            return false;
        }
        saw_header = true;
        let Some(rest) = line.strip_prefix("# pack-refs with: ") else {
            return false;
        };
        let rest = rest.strip_suffix(' ').unwrap_or(rest);
        let mut prev_rank: Option<u8> = None;
        for token in rest.split(' ') {
            let rank = match token {
                "peeled" => 0,
                "fully-peeled" => 1,
                "sorted" => 2,
                _ => return false,
            };
            if prev_rank.is_some_and(|prev| rank <= prev) {
                return false;
            }
            prev_rank = Some(rank);
        }
        if prev_rank.is_none() {
            return false;
        }
    }
    true
}

fn sync_packed_refs_after_delete(
    path: &Path,
    old_bytes: &[u8],
    old_permissions: &fs::Permissions,
    full_ref: &str,
    nodes: &mut BTreeMap<PathBuf, Node>,
) {
    let Some(old_remaining) = non_target_packed_lines(old_bytes, full_ref) else {
        return;
    };
    if old_remaining.is_empty()
        && matches!(fs::symlink_metadata(path), Err(e) if e.kind() == io::ErrorKind::NotFound)
    {
        nodes.clear();
        return;
    }
    if let Ok(meta) = fs::symlink_metadata(path) {
        if !is_link_or_reparse(&meta) && meta.is_file() {
            if let Ok(disk_bytes) = fs::read(path) {
                if canonical_packed_refs_header_ok(&disk_bytes)
                    && !has_packed_ref(&disk_bytes, full_ref)
                    && non_target_packed_lines(&disk_bytes, full_ref).as_ref()
                        == Some(&old_remaining)
                {
                    let hash = hex::encode(Sha256::digest(&disk_bytes));
                    nodes.insert(
                        PathBuf::new(),
                        Node::File {
                            hash,
                            bytes: disk_bytes,
                            permissions: old_permissions.clone(),
                        },
                    );
                    return;
                }
            }
        }
    }
    let Some(stripped) = strip_packed_ref_bytes(old_bytes, full_ref) else {
        return;
    };
    let hash = hex::encode(Sha256::digest(&stripped));
    nodes.insert(
        PathBuf::new(),
        Node::File {
            hash,
            bytes: stripped,
            permissions: old_permissions.clone(),
        },
    );
}

fn protected_name(root: &str, name: &Path) -> String {
    if name.as_os_str().is_empty() {
        root.to_owned()
    } else {
        format!("{root}/{}", name.to_string_lossy().replace('\\', "/"))
    }
}

#[cfg(test)]
#[path = "../../../../tools/test_support/fake_exec.rs"]
mod fake_exec;

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[test]
    fn inventories_and_restores_a_file_root() -> Result<(), Box<dyn std::error::Error>> {
        let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target");
        fs::create_dir_all(&scratch)?;
        let dir = tempfile::tempdir_in(scratch)?;
        let root = dir.path().join("file");
        let name = Path::new("");
        // Path equality ignores trailing separators, so compare the raw paths.
        assert_eq!(node_path(&root, name).as_os_str(), root.as_os_str());

        fs::write(&root, b"original\n")?;
        let expected = inventory(&root, true, false)?;
        assert_eq!(expected.len(), 1);
        assert!(
            matches!(expected.get(name), Some(Node::File { bytes, .. }) if bytes == b"original\n")
        );

        fs::write(&root, b"changed\n")?;
        let actual = inventory(&root, false, false)?;
        restore_nodes(&root, &expected, &actual)?;
        assert_eq!(fs::read(&root)?, b"original\n");
        dir.close()?;
        Ok(())
    }

    fn run_git(root: &Path, args: &[&str]) -> Result<Vec<u8>, Box<dyn std::error::Error>> {
        let out = std::process::Command::new("git")
            .current_dir(root)
            .args([
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@localhost",
                "-c",
                "commit.gpgSign=false",
            ])
            .args(args)
            .output()?;
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        Ok(out.stdout)
    }

    #[tokio::test]
    async fn concurrent_cards_reuse_shared_git_baseline_and_never_restore_tampered_head(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target");
        fs::create_dir_all(&scratch)?;
        let dir = tempfile::tempdir_in(scratch)?;
        let root = dunce::canonicalize(dir.path())?;
        let project = root.join("project");
        fs::create_dir(&project)?;
        run_git(&project, &["init", "-b", "main"])?;
        fs::write(project.join("source.txt"), "base\n")?;
        run_git(&project, &["add", "."])?;
        run_git(&project, &["commit", "-m", "Base"])?;
        run_git(&project, &["branch", "user-branch"])?;
        run_git(&project, &["commit", "--allow-empty", "-m", "Main tip"])?;
        let main_head = fs::read(project.join(".git/HEAD"))?;
        let main_oid = run_git(&project, &["rev-parse", "refs/heads/main"])?;

        let wt1 = root.join("wt1");
        let wt2 = root.join("wt2");
        run_git(
            &project,
            &[
                "worktree",
                "add",
                "--detach",
                wt1.to_str().ok_or("utf8")?,
                "HEAD",
            ],
        )?;
        run_git(
            &project,
            &[
                "worktree",
                "add",
                "--detach",
                wt2.to_str().ok_or("utf8")?,
                "HEAD",
            ],
        )?;

        let exec = fake_exec::fixtures(None);
        let baselines = SharedBaselines::default();
        let git1 = WorktreeGit::open(&exec, &wt1)
            .await
            .map_err(|e| format!("open wt1: {e:?}"))?;
        let snap1 = GitSnapshot::capture(&baselines, &git1, &wt1)
            .await
            .map_err(|e| format!("capture snap1: {e:?}"))?;

        // Card 1 tampers main HEAD while running, before Card 2 opens concurrently.
        fs::write(project.join(".git/HEAD"), b"ref: refs/heads/user-branch\n")?;
        let git2 = WorktreeGit::open(&exec, &wt2)
            .await
            .map_err(|e| format!("open wt2: {e:?}"))?;
        let snap2 = GitSnapshot::capture(&baselines, &git2, &wt2)
            .await
            .map_err(|e| format!("capture snap2: {e:?}"))?;

        let f1 = snap1.verify(&exec, &project).await;
        assert_eq!(f1.len(), 1);
        assert_eq!(f1[0].path, "common/HEAD");
        assert_eq!(f1[0].resolution, "auto_restored");
        assert_eq!(fs::read(project.join(".git/HEAD"))?, main_head);
        drop(snap1);

        let f2 = snap2.verify(&exec, &project).await;
        assert!(f2.is_empty(), "{f2:?}");
        assert_eq!(fs::read(project.join(".git/HEAD"))?, main_head);
        assert_eq!(run_git(&project, &["rev-parse", "HEAD"])?, main_oid);
        Ok(())
    }

    #[tokio::test]
    async fn concurrent_first_capture_waits_for_common_gate_and_shares_clean_baseline(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target");
        fs::create_dir_all(&scratch)?;
        let dir = tempfile::tempdir_in(scratch)?;
        let root = dunce::canonicalize(dir.path())?;
        let project = root.join("project");
        fs::create_dir(&project)?;
        run_git(&project, &["init", "-b", "main"])?;
        fs::write(project.join("source.txt"), "base\n")?;
        run_git(&project, &["add", "."])?;
        run_git(&project, &["commit", "-m", "Base"])?;
        run_git(&project, &["branch", "user-branch"])?;
        let main_head = fs::read(project.join(".git/HEAD"))?;

        let wt1 = root.join("wt1");
        let wt2 = root.join("wt2");
        run_git(
            &project,
            &[
                "worktree",
                "add",
                "--detach",
                wt1.to_str().ok_or("utf8")?,
                "HEAD",
            ],
        )?;
        run_git(
            &project,
            &[
                "worktree",
                "add",
                "--detach",
                wt2.to_str().ok_or("utf8")?,
                "HEAD",
            ],
        )?;

        let exec = fake_exec::fixtures(None);
        let baselines = Arc::new(SharedBaselines::default());
        let git1 = WorktreeGit::open(&exec, &wt1)
            .await
            .map_err(|e| format!("open wt1: {e:?}"))?;
        let git2 = WorktreeGit::open(&exec, &wt2)
            .await
            .map_err(|e| format!("open wt2: {e:?}"))?;

        // Hold the per-common gate while testing two guarantees:
        // 1. Coordinator eviction (`baselines.coordinator(&repo_b)`) while `lock_common` is held
        //    must NOT evict repo A's coordinator even when `active` is empty.
        // 2. Two simultaneous cache misses (`Barrier(2)` after resolving `common`, before `coord.gate`)
        //    serialize on `coord.gate`, share `S1`, and never publish a post-capture tampered HEAD.
        let repo_b = root.join("repo-b");
        fs::create_dir(&repo_b)?;
        run_git(&repo_b, &["init", "-b", "main"])?;
        fs::write(repo_b.join("source.txt"), "b\n")?;
        run_git(&repo_b, &["add", "."])?;
        run_git(&repo_b, &["commit", "-m", "B"])?;
        let git_b = WorktreeGit::open(&exec, &repo_b)
            .await
            .map_err(|e| format!("open b: {e:?}"))?;

        let gate_guard = lock_common(&baselines, &git1)
            .await
            .map_err(|e| format!("lock: {e:?}"))?;
        // Trigger `retain` from an unrelated repo while `gate_guard` holds repo A with empty `active`.
        let _snap_b = GitSnapshot::capture(&baselines, &git_b, &repo_b)
            .await
            .map_err(|e| format!("capture b: {e:?}"))?;
        let coord_before = baselines.coordinator(&gate_guard.common);
        assert!(Arc::ptr_eq(&coord_before, &gate_guard.coord));
        drop(gate_guard);

        let before_gate = Arc::new(tokio::sync::Barrier::new(2));
        let entered_gate = Arc::new(tokio::sync::Notify::new());
        let proceed_gate = Arc::new(tokio::sync::Notify::new());
        let wait_t2 = Arc::new(tokio::sync::Notify::new());
        let waiter = tokio::spawn({
            let b2 = Arc::clone(&baselines);
            let before = Arc::clone(&before_gate);
            let after_wait = Arc::clone(&wait_t2);
            CAPTURE_HOOKS.scope(
                CaptureHooks {
                    before_gate: before,
                    after_wait: Some(after_wait),
                    inside_gate: None,
                },
                async move {
                    GitSnapshot::capture(&b2, &git2, &wt2)
                        .await
                        .map_err(|e| format!("capture wt2: {e:?}"))
                },
            )
        });
        let first = tokio::spawn({
            let b1 = Arc::clone(&baselines);
            let before = Arc::clone(&before_gate);
            let entered = Arc::clone(&entered_gate);
            let proceed = Arc::clone(&proceed_gate);
            CAPTURE_HOOKS.scope(
                CaptureHooks {
                    before_gate: before,
                    after_wait: None,
                    inside_gate: Some((entered, proceed)),
                },
                async move {
                    GitSnapshot::capture(&b1, &git1, &wt1)
                        .await
                        .map_err(|e| format!("capture wt1: {e:?}"))
                },
            )
        });

        // Wait until Task 1 holds `coord.gate` with `active == None`, then let Task 2 attempt `coord.gate`.
        tokio::time::timeout(Duration::from_secs(10), entered_gate.notified()).await?;
        wait_t2.notify_one();
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(
            !waiter.is_finished(),
            "second cache miss must block on coord.gate while first captures"
        );
        proceed_gate.notify_one();

        let snap1 = tokio::time::timeout(Duration::from_secs(10), first).await???;
        // Tamper main HEAD immediately after S1 publishes and before using snap2.
        fs::write(project.join(".git/HEAD"), b"ref: refs/heads/user-branch\n")?;
        let snap2 = tokio::time::timeout(Duration::from_secs(10), waiter).await???;
        assert!(Arc::ptr_eq(&snap1.shared, &snap2.shared));

        let f1 = snap1.verify(&exec, &project).await;
        assert_eq!(f1.len(), 1);
        assert_eq!(fs::read(project.join(".git/HEAD"))?, main_head);
        drop(snap1);

        let f2 = snap2.verify(&exec, &project).await;
        assert!(f2.is_empty(), "{f2:?}");
        Ok(())
    }

    #[tokio::test]
    async fn coordinator_branch_sync_handles_create_merge_packed_discard_and_permission_tamper(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target");
        fs::create_dir_all(&scratch)?;
        let dir = tempfile::tempdir_in(scratch)?;
        let root = dunce::canonicalize(dir.path())?;
        let project = root.join("project");
        fs::create_dir(&project)?;
        run_git(&project, &["init", "-b", "main"])?;
        fs::write(project.join("source.txt"), "base\n")?;
        run_git(&project, &["add", "."])?;
        run_git(&project, &["commit", "-m", "Base"])?;
        let base_oid = String::from_utf8(run_git(&project, &["rev-parse", "HEAD"])?)?
            .trim()
            .to_owned();
        run_git(&project, &["commit", "--allow-empty", "-m", "Tip"])?;
        let tip_oid = String::from_utf8(run_git(&project, &["rev-parse", "HEAD"])?)?
            .trim()
            .to_owned();

        let wt_a = root.join("wt-a");
        let wt_b = root.join("wt-b");
        run_git(
            &project,
            &[
                "worktree",
                "add",
                "-b",
                "arrangement/wt-runa",
                wt_a.to_str().ok_or("utf8")?,
                &base_oid,
            ],
        )?;
        // Pack existing refs (including arrangement/wt-runa) before capture so discard tests packed-refs!
        run_git(&project, &["pack-refs", "--all"])?;

        let exec = fake_exec::fixtures(None);
        let baselines = SharedBaselines::default();
        let git_a = WorktreeGit::open(&exec, &wt_a)
            .await
            .map_err(|e| format!("open wt-a: {e:?}"))?;
        let snap_a = GitSnapshot::capture(&baselines, &git_a, &wt_a)
            .await
            .map_err(|e| format!("capture a: {e:?}"))?;

        // Concurrent session B creates its own run branch under CommonLock and syncs in-memory snapshot.
        let lock = lock_common(&baselines, &git_a)
            .await
            .map_err(|e| format!("lock: {e:?}"))?;
        run_git(
            &project,
            &[
                "worktree",
                "add",
                "-b",
                "arrangement/wt-runb",
                wt_b.to_str().ok_or("utf8")?,
                &tip_oid,
            ],
        )?;
        lock.sync_created_branch("arrangement/wt-runb", &tip_oid)
            .map_err(|e| format!("sync create: {e:?}"))?;
        drop(lock);

        let git_b = WorktreeGit::open(&exec, &wt_b)
            .await
            .map_err(|e| format!("open wt-b: {e:?}"))?;
        let snap_b = GitSnapshot::capture(&baselines, &git_b, &wt_b)
            .await
            .map_err(|e| format!("capture b: {e:?}"))?;
        assert!(Arc::ptr_eq(&snap_a.shared, &snap_b.shared));

        assert!(snap_b.verify(&exec, &project).await.is_empty());
        assert!(snap_a.verify(&exec, &project).await.is_empty());

        // Permission tamper on managed branch ref without changing OID is still caught (R5 MINOR-1).
        let ref_b_path = project.join(".git/refs/heads/arrangement/wt-runb");
        let orig_perms = fs::metadata(&ref_b_path)?.permissions();
        let mut tampered_perms = orig_perms.clone();
        tampered_perms.set_readonly(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            tampered_perms = fs::Permissions::from_mode(0o600);
        }
        fs::set_permissions(&ref_b_path, tampered_perms)?;
        let perm_findings = snap_b.verify(&exec, &project).await;
        let _ = fs::set_permissions(&ref_b_path, orig_perms);
        assert!(
            !perm_findings.is_empty(),
            "permission-only tamper on managed branch ref must be detected"
        );
        assert!(snap_b.verify(&exec, &project).await.is_empty());

        // Unregistered rogue branch and OID tamper are still caught & reverted.
        run_git(
            &project,
            &["update-ref", "refs/heads/arrangement/wt-runb", &base_oid],
        )?;
        run_git(&project, &["branch", "arrangement/rogue", &tip_oid])?;
        let findings = snap_b.verify(&exec, &project).await;
        assert!(!findings.is_empty());
        assert!(findings.iter().all(|f| f.resolution == "auto_restored"));
        assert_eq!(
            String::from_utf8(run_git(
                &project,
                &["rev-parse", "refs/heads/arrangement/wt-runb"]
            )?)?
            .trim(),
            tip_oid
        );
        assert!(snap_b.verify(&exec, &project).await.is_empty());

        // Legitimate discard of packed arrangement/wt-runa updates both refs and packed-refs cleanly (R5 MAJOR-4).
        drop(snap_a);
        let lock = lock_common(&baselines, &git_b)
            .await
            .map_err(|e| format!("lock discard: {e:?}"))?;
        run_git(
            &project,
            &[
                "worktree",
                "remove",
                "--force",
                wt_a.to_str().ok_or("utf8")?,
            ],
        )?;
        run_git(
            &project,
            &[
                "update-ref",
                "--no-deref",
                "-d",
                "refs/heads/arrangement/wt-runa",
            ],
        )?;
        lock.sync_removed_branch("arrangement/wt-runa")
            .map_err(|e| format!("sync remove: {e:?}"))?;
        drop(lock);

        let after_discard = snap_b.verify(&exec, &project).await;
        assert!(after_discard.is_empty(), "{after_discard:?}");
        Ok(())
    }

    #[tokio::test]
    async fn packed_only_recovery_sync_and_tampered_packed_refs_discard_stay_consistent(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target");
        fs::create_dir_all(&scratch)?;
        let dir = tempfile::tempdir_in(scratch)?;
        let root = dunce::canonicalize(dir.path())?;
        let project = root.join("project");
        fs::create_dir(&project)?;
        run_git(&project, &["init", "-b", "main"])?;
        fs::write(project.join("source.txt"), "base\n")?;
        run_git(&project, &["add", "."])?;
        run_git(&project, &["commit", "-m", "Base"])?;
        let base_oid = String::from_utf8(run_git(&project, &["rev-parse", "HEAD"])?)?
            .trim()
            .to_owned();
        run_git(&project, &["commit", "--allow-empty", "-m", "Tip"])?;
        let tip_oid = String::from_utf8(run_git(&project, &["rev-parse", "HEAD"])?)?
            .trim()
            .to_owned();

        let wt_a = root.join("wt-a");
        let wt_b = root.join("wt-b");
        run_git(
            &project,
            &[
                "worktree",
                "add",
                "-b",
                "arrangement/wt-runa",
                wt_a.to_str().ok_or("utf8")?,
                &base_oid,
            ],
        )?;
        run_git(
            &project,
            &[
                "worktree",
                "add",
                "-b",
                "arrangement/wt-runb",
                wt_b.to_str().ok_or("utf8")?,
                &tip_oid,
            ],
        )?;
        run_git(&project, &["pack-refs", "--all"])?;
        assert!(!project.join(".git/refs/heads/arrangement/wt-runa").exists());

        let exec = fake_exec::fixtures(None);
        let baselines = SharedBaselines::default();
        let git_a = WorktreeGit::open(&exec, &wt_a)
            .await
            .map_err(|e| format!("open wt-a: {e:?}"))?;
        let snap_a = GitSnapshot::capture(&baselines, &git_a, &wt_a)
            .await
            .map_err(|e| format!("capture a: {e:?}"))?;

        // Idempotent retry of an already-merged packed-only branch (candidate == base, no loose ref)
        // succeeds cleanly under CommonLock (R6 MAJOR-3).
        let lock = lock_common(&baselines, &git_a)
            .await
            .map_err(|e| format!("lock packed recovery: {e:?}"))?;
        lock.sync_created_branch("arrangement/wt-runa", &base_oid)
            .map_err(|e| format!("packed-only sync: {e:?}"))?;
        drop(lock);
        assert!(snap_a.verify(&exec, &project).await.is_empty());

        // Regression test for R7 MAJOR-1: if baseline has packed entry at base_oid shadowed by a
        // loose entry at tip_oid (and loose file goes missing on disk), sync_created_branch MUST NOT
        // silently accept stale packed base_oid.
        run_git(
            &project,
            &["update-ref", "refs/heads/arrangement/wt-runa", &tip_oid],
        )?;
        let baselines_shadow = SharedBaselines::default();
        let snap_shadow = GitSnapshot::capture(&baselines_shadow, &git_a, &wt_a)
            .await
            .map_err(|e| format!("capture shadow: {e:?}"))?;
        fs::remove_file(project.join(".git/refs/heads/arrangement/wt-runa"))?;
        let lock = lock_common(&baselines_shadow, &git_a)
            .await
            .map_err(|e| format!("lock shadow: {e:?}"))?;
        assert!(
            lock.sync_created_branch("arrangement/wt-runa", &base_oid)
                .is_err(),
            "shadowed loose ref must not fall back to stale packed OID"
        );
        drop(lock);
        drop(snap_shadow);
        run_git(
            &project,
            &["update-ref", "refs/heads/arrangement/wt-runa", &base_oid],
        )?;
        run_git(&project, &["pack-refs", "--all"])?;
        let _ = fs::remove_file(project.join(".git/refs/heads/arrangement/wt-runa"));

        // Regression test for R7 MAJOR-2: canonical Git `# pack-refs with: ... sorted` header
        // rewrite during ref deletion must be accepted when remaining ref entries match cleanly.
        let wt_c = root.join("wt-c");
        run_git(
            &project,
            &[
                "worktree",
                "add",
                "-b",
                "arrangement/wt-runc",
                wt_c.to_str().ok_or("utf8")?,
                &tip_oid,
            ],
        )?;
        run_git(&project, &["pack-refs", "--all"])?;
        let packed_path = project.join(".git/packed-refs");
        let non_sorted_header = String::from_utf8(fs::read(&packed_path)?)?.replace(
            "# pack-refs with: peeled fully-peeled sorted",
            "# pack-refs with: peeled fully-peeled",
        );
        fs::write(&packed_path, non_sorted_header)?;
        let baselines_hdr = SharedBaselines::default();
        let snap_hdr = GitSnapshot::capture(&baselines_hdr, &git_a, &wt_a)
            .await
            .map_err(|e| format!("capture hdr: {e:?}"))?;
        let lock = lock_common(&baselines_hdr, &git_a)
            .await
            .map_err(|e| format!("lock hdr: {e:?}"))?;
        run_git(
            &project,
            &[
                "worktree",
                "remove",
                "--force",
                wt_c.to_str().ok_or("utf8")?,
            ],
        )?;
        run_git(
            &project,
            &[
                "update-ref",
                "--no-deref",
                "-d",
                "refs/heads/arrangement/wt-runc",
            ],
        )?;
        lock.sync_removed_branch("arrangement/wt-runc")
            .map_err(|e| format!("sync hdr remove: {e:?}"))?;
        drop(lock);
        let hdr_findings = snap_hdr.verify(&exec, &project).await;
        assert!(hdr_findings.is_empty(), "{hdr_findings:?}");
        drop(snap_hdr);

        // Regression test for R8 MAJOR-1: non-canonical or extra `#` comments in packed-refs during
        // discard must NOT be adopted into the snapshot baseline; verify must still catch them.
        let wt_d = root.join("wt-d");
        run_git(
            &project,
            &[
                "worktree",
                "add",
                "-b",
                "arrangement/wt-rund",
                wt_d.to_str().ok_or("utf8")?,
                &tip_oid,
            ],
        )?;
        run_git(&project, &["pack-refs", "--all"])?;
        let baselines_comment = SharedBaselines::default();
        let snap_comment = GitSnapshot::capture(&baselines_comment, &git_a, &wt_a)
            .await
            .map_err(|e| format!("capture comment: {e:?}"))?;
        let lock = lock_common(&baselines_comment, &git_a)
            .await
            .map_err(|e| format!("lock comment: {e:?}"))?;
        run_git(
            &project,
            &[
                "worktree",
                "remove",
                "--force",
                wt_d.to_str().ok_or("utf8")?,
            ],
        )?;
        run_git(
            &project,
            &[
                "update-ref",
                "--no-deref",
                "-d",
                "refs/heads/arrangement/wt-rund",
            ],
        )?;
        let extra_comment = format!(
            "{}# pack-refs with: injected-comment\n",
            String::from_utf8(fs::read(&packed_path)?)?
        );
        fs::write(&packed_path, extra_comment)?;
        lock.sync_removed_branch("arrangement/wt-rund")
            .map_err(|e| format!("sync comment remove: {e:?}"))?;
        drop(lock);
        let comment_findings = snap_comment.verify(&exec, &project).await;
        assert!(
            comment_findings
                .iter()
                .any(|f| f.path == "common/packed-refs" && f.resolution == "auto_restored"),
            "non-canonical packed-refs comment must be detected and restored: {comment_findings:?}"
        );
        drop(snap_comment);

        // Regression test for R9 MAJOR: non-canonical header (missing space after `:`) during discard
        // must route to synthesized baseline and be detected & restored by verify().
        let no_space_header = String::from_utf8(fs::read(&packed_path)?)?
            .replace("# pack-refs with: ", "# pack-refs with:");
        assert!(!canonical_packed_refs_header_ok(no_space_header.as_bytes()));
        assert!(!canonical_packed_refs_header_ok(
            b"# pack-refs with: peeled\r\n"
        ));
        assert!(!canonical_packed_refs_header_ok(
            b"# pack-refs with: peeled"
        ));
        let wt_e = root.join("wt-e");
        run_git(
            &project,
            &[
                "worktree",
                "add",
                "-b",
                "arrangement/wt-rune",
                wt_e.to_str().ok_or("utf8")?,
                &tip_oid,
            ],
        )?;
        run_git(&project, &["pack-refs", "--all"])?;
        let baselines_hdr_bad = SharedBaselines::default();
        let snap_hdr_bad = GitSnapshot::capture(&baselines_hdr_bad, &git_a, &wt_a)
            .await
            .map_err(|e| format!("capture hdr bad: {e:?}"))?;
        let orig_hdr_packed = fs::read(&packed_path)?;
        let lock = lock_common(&baselines_hdr_bad, &git_a)
            .await
            .map_err(|e| format!("lock hdr bad: {e:?}"))?;
        run_git(
            &project,
            &[
                "worktree",
                "remove",
                "--force",
                wt_e.to_str().ok_or("utf8")?,
            ],
        )?;
        run_git(
            &project,
            &[
                "update-ref",
                "--no-deref",
                "-d",
                "refs/heads/arrangement/wt-rune",
            ],
        )?;
        let tampered_no_space = String::from_utf8(fs::read(&packed_path)?)?
            .replace("# pack-refs with: ", "# pack-refs with:");
        fs::write(&packed_path, tampered_no_space)?;
        lock.sync_removed_branch("arrangement/wt-rune")
            .map_err(|e| format!("sync hdr bad remove: {e:?}"))?;
        drop(lock);
        let hdr_bad_findings = snap_hdr_bad.verify(&exec, &project).await;
        assert!(
            hdr_bad_findings
                .iter()
                .any(|f| f.path == "common/packed-refs" && f.resolution == "auto_restored"),
            "malformed header without space after colon must be caught & restored: {hdr_bad_findings:?}"
        );
        assert!(
            std::str::from_utf8(&fs::read(&packed_path)?)?.starts_with("# pack-refs with: ")
                && orig_hdr_packed.starts_with(b"# pack-refs with: ")
        );
        drop(snap_hdr_bad);

        // Regression test for R8 MINOR-1: two distinct linked worktrees (`wt_a` and `wt_b`)
        // deterministically contend on the same CommonLock (notified right after resolving common dir).
        let lock1 = lock_common(&baselines, &git_a)
            .await
            .map_err(|e| format!("lock1: {e:?}"))?;
        let before_acquire = Arc::new(tokio::sync::Notify::new());
        let acquired_lock2 = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let git_b_open = WorktreeGit::open(&exec, &wt_b)
            .await
            .map_err(|e| format!("open wt-b for lock: {e:?}"))?;
        let waiter = tokio::spawn({
            let baselines = baselines.clone();
            let before = Arc::clone(&before_acquire);
            let acquired = Arc::clone(&acquired_lock2);
            LOCK_BEFORE_ACQUIRE.scope(before, async move {
                let _lock2 = lock_common(&baselines, &git_b_open)
                    .await
                    .map_err(|e| format!("lock2: {e:?}"))?;
                acquired.store(true, std::sync::atomic::Ordering::SeqCst);
                Ok::<_, String>(())
            })
        });
        tokio::time::timeout(Duration::from_secs(5), before_acquire.notified()).await?;
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert!(
            !acquired_lock2.load(std::sync::atomic::Ordering::SeqCst),
            "second linked worktree must block on shared CommonLock"
        );
        drop(lock1);
        tokio::time::timeout(Duration::from_secs(5), waiter).await???;
        assert!(acquired_lock2.load(std::sync::atomic::Ordering::SeqCst));

        // Tamper another ref in packed-refs BEFORE/DURING discard of arrangement/wt-runb:
        // discard updates both common/packed-refs and state.refs cleanly to exclude wt-runb,
        // so next verify catches the main tamper without resurrecting wt-runb (R6 MAJOR-2).
        let snap_a = GitSnapshot::capture(&baselines, &git_a, &wt_a)
            .await
            .map_err(|e| format!("recapture a: {e:?}"))?;
        let lock = lock_common(&baselines, &git_a)
            .await
            .map_err(|e| format!("lock discard tamper: {e:?}"))?;
        run_git(
            &project,
            &[
                "worktree",
                "remove",
                "--force",
                wt_b.to_str().ok_or("utf8")?,
            ],
        )?;
        run_git(
            &project,
            &[
                "update-ref",
                "--no-deref",
                "-d",
                "refs/heads/arrangement/wt-runb",
            ],
        )?;
        let packed_path = project.join(".git/packed-refs");
        let tampered = String::from_utf8(fs::read(&packed_path)?)?.replace(&tip_oid, &base_oid);
        fs::write(&packed_path, tampered)?;
        lock.sync_removed_branch("arrangement/wt-runb")
            .map_err(|e| format!("sync remove: {e:?}"))?;
        drop(lock);

        let findings = snap_a.verify(&exec, &project).await;
        assert!(
            findings.iter().any(|f| f.path == "common/packed-refs"),
            "expected packed-refs tamper finding: {findings:?}"
        );
        assert!(findings.iter().all(|f| f.resolution == "auto_restored"));
        assert_eq!(
            String::from_utf8(run_git(&project, &["rev-parse", "refs/heads/main"])?)?.trim(),
            tip_oid
        );
        assert!(
            std::process::Command::new("git")
                .current_dir(&project)
                .args([
                    "show-ref",
                    "--verify",
                    "--quiet",
                    "refs/heads/arrangement/wt-runb"
                ])
                .status()?
                .code()
                != Some(0),
            "removed wt-runb must stay deleted after packed-refs restore"
        );
        assert!(snap_a.verify(&exec, &project).await.is_empty());
        Ok(())
    }
}
