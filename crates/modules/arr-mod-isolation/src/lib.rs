use std::{
    fs, io,
    path::{Component, Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use arr_kernel_api::{
    exec::{ProcessLauncher, SpawnSpec},
    isolation::{
        CardCheckout, CardHarvest, Hydrate, IsolationProvider, OrphanScan, ProvisionCard,
        ProvisionedCard, RunMerge, CAP_ISOLATION,
    },
    AppError, ErrorCode, KernelModule, ModuleManifest, Registrar,
};
use arr_types::{
    runner::contract::{EnvPlan, ProgramKind},
    types::TranscriptStream,
};
use async_trait::async_trait;

mod reflink;

pub struct IsolationModule;

impl KernelModule for IsolationModule {
    fn manifest(&self) -> ModuleManifest {
        ModuleManifest {
            id: "isolation",
            version: env!("CARGO_PKG_VERSION"),
            api: arr_kernel_api::API_REQ,
            provides: &[CAP_ISOLATION],
            requires: &[arr_kernel_api::exec::CAP_PROCESS],
        }
    }

    fn register(&self, r: &mut dyn Registrar) -> Result<(), AppError> {
        let provider: Arc<dyn IsolationProvider> = Arc::new(Self);
        r.provide_typed(CAP_ISOLATION, Arc::new(provider))
    }
}

#[async_trait]
impl IsolationProvider for IsolationModule {
    async fn provision_card_worktree(
        &self,
        process: &dyn ProcessLauncher,
        request: &ProvisionCard,
    ) -> Result<ProvisionedCard, AppError> {
        let card = &request.checkout;
        let git = Git::open(process, &card.project)?;
        if let Some(index) = &card.shadow_index {
            let sha = git
                .snapshot(index, &card.base_sha, "Direct write shadow snapshot")
                .await?;
            let reference = card
                .shadow_ref()
                .ok_or_else(|| failed("Missing Direct shadow ref"))?;
            git.run(&["update-ref", "--no-deref", &reference, &sha, ""], None)
                .await?;
            return Ok(ProvisionedCard {
                base_sha: sha,
                notice: None,
            });
        }
        git.run(
            &[
                "worktree",
                "add",
                "--detach",
                "--lock",
                text(&card.path)?,
                &card.base_sha,
            ],
            None,
        )
        .await?;
        let notice = if request.hydrate == Hydrate::Reflink {
            let project = card.project.clone();
            let checkout = card.path.clone();
            let cache_dirs = git
                .run(
                    &[
                        "ls-files",
                        "--others",
                        "--ignored",
                        "--exclude-standard",
                        "--directory",
                        "-z",
                        "--",
                        "node_modules",
                        "target",
                    ],
                    None,
                )
                .await;
            let hydrated = match cache_dirs {
                Ok(list) => tokio::task::spawn_blocking(move || {
                    reflink::hydrate(&project, &checkout, &list)
                })
                .await
                .map_err(|_| failed("Reflink worker did not finish"))?
                .map_err(|_| failed("Could not remove partial reflink hydration"))?,
                Err(error) if arr_kernel_api::exec::tree_unconfirmed(&error) => return Err(error),
                Err(_) => false,
            };
            (!hydrated).then(|| "Reflink hydration unavailable; using a clean worktree".into())
        } else {
            None
        };
        Ok(ProvisionedCard {
            base_sha: card.base_sha.clone(),
            notice,
        })
    }

    async fn harvest_card_worktree(
        &self,
        process: &dyn ProcessLauncher,
        card: &CardCheckout,
    ) -> Result<CardHarvest, AppError> {
        let git = Git::open(process, &card.path)?;
        let sha = if let Some(index) = &card.shadow_index {
            git.snapshot(index, &card.base_sha, "Direct write harvest")
                .await?
        } else {
            if git.head().await? != card.base_sha
                || git
                    .run(&["symbolic-ref", "--quiet", "HEAD"], None)
                    .await
                    .is_ok()
            {
                return Err(failed("Card worktree HEAD changed during execution"));
            }
            // Harvest without changing any of the protected linked-worktree metadata.
            let index = tempfile::tempdir().map_err(|_| failed("Cannot allocate harvest index"))?;
            git.snapshot(
                &index.path().join("index"),
                &card.base_sha,
                "Kordox card harvest",
            )
            .await?
        };
        git.run(
            &["update-ref", "--no-deref", &card.harvest_ref, &sha, ""],
            None,
        )
        .await?;
        let range = format!("{}..{sha}", card.base_sha);
        let diff = git
            .run(
                &[
                    "diff",
                    "--binary",
                    "--no-color",
                    "--no-renames",
                    "--no-ext-diff",
                    "--no-textconv",
                    &range,
                    "--",
                ],
                None,
            )
            .await?;
        let name_status = git
            .run(
                &[
                    "diff",
                    "--name-status",
                    "-z",
                    "--no-renames",
                    "--no-ext-diff",
                    "--no-textconv",
                    &range,
                    "--",
                ],
                None,
            )
            .await?;
        Ok(CardHarvest {
            sha,
            diff,
            name_status,
        })
    }

    async fn merge_to_run(
        &self,
        process: &dyn ProcessLauncher,
        request: &RunMerge,
    ) -> Result<(), AppError> {
        let git = Git::open(process, &request.checkout)?;
        if !git
            .run(&["status", "--porcelain", "-z"], None)
            .await?
            .is_empty()
            || git
                .run(&["rev-parse", "--verify", "CHERRY_PICK_HEAD"], None)
                .await
                .is_ok()
        {
            return Err(conflict("Run integration worktree is not clean"));
        }
        let head = git.head().await?;
        if git
            .run(
                &["merge-base", "--is-ancestor", &request.harvest_sha, &head],
                None,
            )
            .await
            .is_ok()
        {
            return Ok(());
        }
        let marker = format!("(cherry picked from commit {})", request.harvest_sha);
        if !git
            .run(
                &[
                    "log",
                    "-1",
                    "--format=%H",
                    "--fixed-strings",
                    "--grep",
                    &marker,
                ],
                None,
            )
            .await?
            .is_empty()
        {
            return Ok(());
        }
        if git
            .run(
                &[
                    "cherry-pick",
                    "-x",
                    "--allow-empty",
                    "--keep-redundant-commits",
                    "--no-edit",
                    &request.harvest_sha,
                ],
                None,
            )
            .await
            .is_err()
        {
            if git
                .run(&["rev-parse", "--verify", "CHERRY_PICK_HEAD"], None)
                .await
                .is_ok()
            {
                git.run(&["cherry-pick", "--abort"], None)
                    .await
                    .map_err(|_| {
                        conflict("Run integration conflict; Git could not abort the cherry-pick")
                    })?;
            }
            return Err(conflict(
                "Card harvest conflicts with the run integration branch",
            ));
        }
        Ok(())
    }

    async fn discard_or_retain(
        &self,
        process: &dyn ProcessLauncher,
        checkout: &CardCheckout,
        retain: bool,
    ) -> Result<(), AppError> {
        if retain || checkout.shadow_index.is_some() {
            return Ok(());
        }
        Git::open(process, &checkout.project)?
            .remove(&checkout.path)
            .await
    }

    async fn reconcile_orphans(
        &self,
        process: &dyn ProcessLauncher,
        request: &OrphanScan,
    ) -> Result<Vec<PathBuf>, AppError> {
        let git = Git::open(process, &request.project)?;
        let mut removed = Vec::new();
        for path in git.registrations().await? {
            if managed(&path, &request.managed_root)
                && !request.keep.iter().any(|keep| same(keep, &path))
                && [path.parent(), Some(path.as_path())]
                    .into_iter()
                    .flatten()
                    .all(|part| match std::fs::symlink_metadata(part) {
                        Ok(meta) => reflink::plain_dir(&meta),
                        Err(error) => error.kind() == std::io::ErrorKind::NotFound,
                    })
            {
                match fs::symlink_metadata(&path) {
                    Ok(meta) if reflink::plain_dir(&meta) => {
                        git.remove(&path).await?;
                        removed.push(path);
                    }
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {
                        if git.remove_missing_registration(&path, request).await? {
                            removed.push(path);
                        }
                    }
                    _ => (),
                }
            }
        }
        Ok(removed)
    }
}

fn text(path: &Path) -> Result<&str, AppError> {
    path.to_str()
        .ok_or_else(|| failed("Git path is not Unicode"))
}

fn failed(message: &str) -> AppError {
    AppError::new(ErrorCode::SandboxViolation, message)
}

fn conflict(message: &str) -> AppError {
    AppError::new(ErrorCode::MergeConflict, message)
}

fn same(left: &Path, right: &Path) -> bool {
    if cfg!(windows) {
        left.to_string_lossy()
            .replace('\\', "/")
            .eq_ignore_ascii_case(&right.to_string_lossy().replace('\\', "/"))
    } else {
        left == right
    }
}

fn managed(path: &Path, root: &Path) -> bool {
    let Some(dir) = path.parent() else {
        return false;
    };
    dir.parent().is_some_and(|parent| same(parent, root))
        && dir
            .file_name()
            .and_then(|part| part.to_str())
            .is_some_and(|part| {
                part.len() == 8 && part.bytes().all(|byte| byte.is_ascii_hexdigit())
            })
        && path
            .file_name()
            .and_then(|part| part.to_str())
            .and_then(|part| part.strip_prefix("TC-")?.split_once("-a"))
            .is_some_and(|(key, attempt)| {
                key.len() == 2
                    && key.bytes().all(|b| b.is_ascii_digit())
                    && attempt.parse::<u32>().is_ok_and(|attempt| attempt > 0)
            })
}

fn worktree_pointer(base: &Path, contents: &str) -> Option<PathBuf> {
    // Git writes a complete line. An empty or partial repair write must not
    // qualify for deletion.
    let pointer = contents.strip_suffix('\n')?.trim_end_matches('\r');
    if pointer.contains(['\r', '\n', '\0']) {
        return None;
    }
    let pointer = Path::new(pointer);
    let mut resolved = if pointer.is_absolute() {
        PathBuf::new()
    } else {
        base.to_owned()
    };
    let mut suffix = false;
    for component in pointer.components() {
        match component {
            Component::Normal(_) => {
                suffix = true;
                resolved.push(component);
            }
            Component::ParentDir if !pointer.is_absolute() && !suffix && resolved.pop() => (),
            Component::Prefix(_) | Component::RootDir if pointer.is_absolute() => {
                resolved.push(component);
            }
            Component::CurDir => (),
            // Git-generated relative pointers only ascend before descending.
            // Don't simplify traversal through a possibly linked component.
            _ => return None,
        }
    }
    if resolved.file_name()? != ".git" {
        return None;
    }
    resolved.pop();
    Some(resolved)
}

fn missing_registration(admin: &Path, original: &Path, checkout: &Path, scan: &OrphanScan) -> bool {
    let pointer = admin.join("gitdir");
    if !fs::symlink_metadata(admin).is_ok_and(|meta| reflink::plain_dir(&meta))
        || !fs::symlink_metadata(&pointer).is_ok_and(|meta| reflink::plain_file(&meta))
    {
        return false;
    }
    fs::read_to_string(pointer)
        .ok()
        .and_then(|contents| worktree_pointer(original, &contents))
        .is_some_and(|path| {
            same(&path, checkout)
                && managed(&path, &scan.managed_root)
                && !scan.keep.iter().any(|keep| same(keep, &path))
                && fs::symlink_metadata(&scan.managed_root)
                    .is_ok_and(|meta| reflink::plain_dir(&meta))
                && path
                    .parent()
                    .is_some_and(|parent| match fs::symlink_metadata(parent) {
                        Ok(meta) => reflink::plain_dir(&meta),
                        Err(error) => error.kind() == io::ErrorKind::NotFound,
                    })
                && fs::symlink_metadata(&path).is_err_and(|e| e.kind() == io::ErrorKind::NotFound)
        })
}

fn stage_missing_registration(
    common: &Path,
    admin: &Path,
    checkout: &Path,
    scan: &OrphanScan,
) -> Result<bool, AppError> {
    let slot = tempfile::Builder::new()
        .prefix("kordox-orphan-")
        .tempdir_in(common)
        .map_err(|_| failed("Cannot stage orphan Git worktree metadata"))?;
    let staged = slot.path().join("entry");
    match fs::rename(admin, &staged) {
        Ok(()) => (),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(_) => return Err(failed("Cannot stage orphan Git worktree metadata")),
    }
    // Git can no longer open this registration by name. Recheck the pointer
    // from the staged copy, resolving relative paths at the original location.
    let slot = slot.keep();
    let remove = missing_registration(&staged, admin, checkout, scan);
    if remove {
        fs::remove_dir_all(&staged)
            .map_err(|_| failed("Cannot remove orphan Git worktree metadata"))?;
    } else {
        // A failed restore must leave the staged metadata intact.
        fs::rename(&staged, admin)
            .map_err(|_| failed("Cannot restore staged Git worktree metadata"))?;
    }
    fs::remove_dir(slot)
        .map_err(|_| failed("Cannot remove empty Git worktree staging directory"))?;
    Ok(remove)
}

struct Git<'a> {
    process: &'a dyn ProcessLauncher,
    program: PathBuf,
    cwd: &'a Path,
}

#[cfg(any(test, feature = "test-hooks"))]
tokio::task_local! {
    static GIT_ARGV: std::cell::RefCell<Vec<Vec<std::ffi::OsString>>>;
}

#[cfg(any(test, feature = "test-hooks"))]
pub async fn trace_git<F: std::future::Future>(
    run: F,
) -> (F::Output, Vec<Vec<std::ffi::OsString>>) {
    GIT_ARGV
        .scope(Default::default(), async {
            (run.await, GIT_ARGV.with(|calls| calls.take()))
        })
        .await
}

impl<'a> Git<'a> {
    fn open(process: &'a dyn ProcessLauncher, cwd: &'a Path) -> Result<Self, AppError> {
        let (program, kind) = process.resolve_program(Path::new("git"))?;
        if matches!(kind, ProgramKind::Bat | ProgramKind::Cmd) {
            return Err(failed("Expected a native Git executable"));
        }
        Ok(Self {
            process,
            program,
            cwd,
        })
    }

    async fn run(&self, args: &[&str], index: Option<&Path>) -> Result<Vec<u8>, AppError> {
        let mut env = EnvPlan {
            inherit: true,
            remove: std::env::vars_os()
                .filter_map(|(name, _)| name.into_string().ok())
                .filter(|name| name.to_ascii_uppercase().starts_with("GIT_"))
                .collect(),
            set: Default::default(),
        };
        env.set.insert("GIT_OPTIONAL_LOCKS".into(), "0".into());
        env.set.insert("GIT_NO_REPLACE_OBJECTS".into(), "1".into());
        if let Some(index) = index {
            env.set.insert("GIT_INDEX_FILE".into(), text(index)?.into());
        }
        let mut spec = SpawnSpec::new(self.program.clone(), self.cwd.to_owned(), env);
        let hooks = if cfg!(windows) {
            "core.hooksPath=NUL"
        } else {
            "core.hooksPath=/dev/null"
        };
        let mut config = vec![
            "-c",
            hooks,
            "-c",
            "user.name=Kordox",
            "-c",
            "user.email=kordox@localhost",
            "-c",
            "commit.gpgSign=false",
            "-c",
            "rerere.enabled=false",
        ];
        if index.is_some() {
            // A split index can write sharedindex.* into the real gitdir even
            // with GIT_INDEX_FILE set. Keep scratch snapshots self-contained.
            config.extend(["-c", "core.splitIndex=false"]);
        }
        if cfg!(windows) {
            config.extend(["-c", "core.longpaths=true"]);
        }
        spec.args = config
            .into_iter()
            .chain(args.iter().copied())
            .map(Into::into)
            .collect();
        spec.timeout = Duration::from_secs(120);
        spec.raw_output = args.starts_with(&["diff", "--binary"]);
        #[cfg(any(test, feature = "test-hooks"))]
        let _ = GIT_ARGV.try_with(|calls| calls.borrow_mut().push(spec.args.clone()));
        let mut child = self.process.spawn(spec).await?;
        let result = async {
            let mut lines = child
                .lines()
                .ok_or_else(|| failed("Git output is unavailable"))?;
            let mut bytes = Vec::new();
            while let Some(line) = lines.recv().await {
                let line = line?;
                if line.stream == TranscriptStream::Stdout {
                    bytes.extend(line.bytes);
                }
            }
            Ok((bytes, child.wait().await?))
        }
        .await;
        match result {
            Ok((bytes, exit)) if exit.code == Some(0) => Ok(bytes),
            Ok(_) => Err(failed(&format!(
                "Git isolation operation failed: {}",
                args.first().copied().unwrap_or("git")
            ))),
            Err(error) => {
                child
                    .kill_tree()
                    .await
                    .map_err(arr_kernel_api::exec::unconfirmed_tree)?;
                Err(error)
            }
        }
    }

    async fn head(&self) -> Result<String, AppError> {
        sha(self
            .run(&["rev-parse", "--verify", "HEAD^{commit}"], None)
            .await?)
    }

    async fn snapshot(&self, index: &Path, base: &str, message: &str) -> Result<String, AppError> {
        if index.exists() {
            return Err(failed("Shadow index already exists"));
        }
        let result = async {
            self.run(&["read-tree", base], Some(index)).await?;
            self.run(&["add", "-A", "--", "."], Some(index)).await?;
            let changed = self
                .run(
                    &[
                        "diff",
                        "--cached",
                        "--no-renames",
                        "--name-only",
                        "-z",
                        base,
                        "--",
                    ],
                    Some(index),
                )
                .await?;
            if changed.split(|&b| b == 0).any(|p| {
                p.eq_ignore_ascii_case(b".kordox/ctx")
                    || p.get(..12)
                        .is_some_and(|s| s.eq_ignore_ascii_case(b".kordox/ctx/"))
            }) {
                return Err(failed(
                    "Cannot snapshot changes in the managed context directory",
                ));
            }
            let tree = sha(self.run(&["write-tree"], Some(index)).await?)?;
            sha(self
                .run(
                    &["commit-tree", &tree, "-p", base, "-m", message],
                    Some(index),
                )
                .await?)
        }
        .await;
        let _ = std::fs::remove_file(index);
        result
    }

    async fn registrations(&self) -> Result<Vec<PathBuf>, AppError> {
        let list = self
            .run(&["worktree", "list", "--porcelain", "-z"], None)
            .await?;
        list.split(|b| *b == 0)
            .filter_map(|field| field.strip_prefix(b"worktree "))
            .map(|name| {
                std::str::from_utf8(name)
                    .map(PathBuf::from)
                    .map_err(|_| failed("Git reported a non-Unicode worktree path"))
            })
            .collect()
    }

    async fn remove(&self, path: &Path) -> Result<(), AppError> {
        let name = text(path)?;
        for retry in 0..=5 {
            let listed = self
                .registrations()
                .await?
                .iter()
                .any(|entry| same(entry, path));
            if !listed {
                return Ok(());
            }
            if let Err(error) = self.run(&["worktree", "unlock", name], None).await {
                if arr_kernel_api::exec::tree_unconfirmed(&error) {
                    return Err(error);
                }
            }
            match self
                .run(&["worktree", "remove", "--force", name], None)
                .await
            {
                Ok(_) => return Ok(()),
                Err(error) if arr_kernel_api::exec::tree_unconfirmed(&error) => return Err(error),
                Err(_) => (),
            }
            if retry < 5 {
                tokio::time::sleep(Duration::from_millis(50 << retry)).await;
            }
        }
        Err(failed("Could not remove card worktree after five retries"))
    }

    // Only reconciliation calls this, after checking the managed root and the
    // global keep set. Never prune unrelated registrations in the common dir.
    async fn remove_missing_registration(
        &self,
        checkout: &Path,
        scan: &OrphanScan,
    ) -> Result<bool, AppError> {
        let common = self
            .run(
                &["rev-parse", "--path-format=absolute", "--git-common-dir"],
                None,
            )
            .await?;
        let common = Path::new(
            std::str::from_utf8(&common)
                .map_err(|_| failed("Invalid Git common directory"))?
                .trim_end_matches(['\r', '\n']),
        );
        let admins = common.join("worktrees");
        if !common.is_absolute()
            || !fs::symlink_metadata(common).is_ok_and(|meta| reflink::plain_dir(&meta))
            || !fs::symlink_metadata(&admins).is_ok_and(|meta| reflink::plain_dir(&meta))
        {
            return Ok(false);
        }
        let mut removed = false;
        for entry in
            fs::read_dir(&admins).map_err(|_| failed("Cannot list Git worktree metadata"))?
        {
            let admin = entry
                .map_err(|_| failed("Cannot read Git worktree metadata"))?
                .path();
            if missing_registration(&admin, &admin, checkout, scan) {
                removed |= stage_missing_registration(common, &admin, checkout, scan)?;
            }
        }
        Ok(removed)
    }
}

fn sha(bytes: Vec<u8>) -> Result<String, AppError> {
    let text = String::from_utf8_lossy(&bytes);
    let value = text.trim_end_matches(['\r', '\n']);
    if !matches!(value.len(), 40 | 64) || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(failed("Invalid Git object ID"));
    }
    Ok(value.into())
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use arr_kernel_api::exec::{PipeSpec, ProcessControl, ProcessHandle, ProcessPipes};
    use arr_types::runner::contract::{ExitInfo, RawLine};
    use tokio::sync::mpsc;

    use super::*;

    const CHECKOUT: &str = "/data/wt/facade12/TC-01-a1";

    #[derive(Default)]
    struct Removal {
        attempts: AtomicUsize,
    }

    struct Child(Option<mpsc::Receiver<Result<RawLine, AppError>>>, i32);
    struct Control;
    impl ProcessControl for Control {
        fn cancel(&self) {}
    }
    #[async_trait]
    impl ProcessHandle for Child {
        fn lines(&mut self) -> Option<mpsc::Receiver<Result<RawLine, AppError>>> {
            self.0.take()
        }
        fn cancel_handle(&self) -> Arc<dyn ProcessControl> {
            Arc::new(Control)
        }
        async fn wait(&mut self) -> Result<ExitInfo, AppError> {
            Ok(ExitInfo { code: Some(self.1) })
        }
    }

    #[async_trait]
    impl ProcessLauncher for Removal {
        fn resolve_program(&self, program: &Path) -> Result<(PathBuf, ProgramKind), AppError> {
            Ok((program.to_owned(), ProgramKind::Exe))
        }
        async fn spawn(&self, spec: SpawnSpec) -> Result<Box<dyn ProcessHandle>, AppError> {
            let args = spec
                .args
                .iter()
                .filter_map(|arg| arg.to_str())
                .collect::<Vec<_>>();
            if cfg!(windows) {
                assert!(args
                    .windows(2)
                    .any(|pair| pair == ["-c", "core.longpaths=true"]));
            }
            assert_eq!(
                spec.env.set.get("GIT_OPTIONAL_LOCKS").map(String::as_str),
                Some("0")
            );
            let verb = args
                .iter()
                .position(|arg| *arg == "worktree")
                .and_then(|at| args.get(at + 1))
                .ok_or_else(|| failed("Expected worktree operation"))?;
            let (tx, rx) = mpsc::channel(1);
            if *verb == "list" {
                tx.send(Ok(RawLine {
                    stream: TranscriptStream::Stdout,
                    bytes: format!("worktree {CHECKOUT}\0detached\0\0").into_bytes(),
                    received_at: 0,
                }))
                .await
                .map_err(|_| failed("Fixture output closed"))?;
            }
            let code =
                i32::from(*verb == "remove" && self.attempts.fetch_add(1, Ordering::Relaxed) < 5);
            Ok(Box::new(Child(Some(rx), code)))
        }
        fn open_pipes(&self, _: PipeSpec) -> Result<ProcessPipes, AppError> {
            Err(failed("Unexpected duplex process"))
        }
    }

    #[test]
    fn cleanup_retries_busy_worktree_five_times_without_pruning(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let process = Removal::default();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()?;
        let (result, calls) = runtime.block_on(trace_git(async {
            Git::open(&process, Path::new("/repo"))?
                .remove(Path::new(CHECKOUT))
                .await
        }));
        result?;
        let commands = calls
            .iter()
            .map(|argv| {
                argv.windows(2)
                    .find(|args| args[0] == "worktree")
                    .and_then(|args| args[1].to_str())
                    .ok_or("expected worktree command")
            })
            .collect::<Result<Vec<_>, _>>()?;
        let expected = ["list", "unlock", "remove"].repeat(6);
        assert_eq!(commands, expected);
        Ok(())
    }

    struct OrphanFixture {
        _root: tempfile::TempDir,
        scan: OrphanScan,
        common: PathBuf,
        admin: PathBuf,
        checkout: PathBuf,
    }

    impl OrphanFixture {
        fn new(pointer: &str) -> io::Result<Self> {
            let root = tempfile::tempdir()?;
            let project = root.path().join("repo");
            let common = project.join(".git");
            let admin = common.join("worktrees/TC-01-a1");
            let managed_root = root.path().join("data/wt");
            let checkout = managed_root.join("deadbeef/TC-01-a1");
            fs::create_dir_all(&admin)?;
            fs::create_dir_all(&managed_root)?;
            fs::write(admin.join("gitdir"), pointer)?;
            fs::write(admin.join("HEAD"), "worktree HEAD\n")?;
            Ok(Self {
                _root: root,
                scan: OrphanScan {
                    project,
                    managed_root,
                    keep: Vec::new(),
                },
                common,
                admin,
                checkout,
            })
        }

        fn eligible(&self) -> bool {
            missing_registration(&self.admin, &self.admin, &self.checkout, &self.scan)
        }

        fn prune_after_scan(&self) -> Result<bool, AppError> {
            stage_missing_registration(&self.common, &self.admin, &self.checkout, &self.scan)
        }
    }

    const RELATIVE_MANAGED_POINTER: &str = "../../../../data/wt/deadbeef/TC-01-a1/.git\n";

    #[test]
    fn relative_gitdir_prunes_only_a_missing_unretained_managed_checkout(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let mut fixture = OrphanFixture::new(RELATIVE_MANAGED_POINTER)?;
        fixture.scan.keep.push(fixture.checkout.clone());
        assert!(!fixture.eligible());
        assert!(!fixture.prune_after_scan()?);
        fixture.scan.keep.clear();
        assert!(fixture.eligible());
        assert!(fixture.prune_after_scan()?);
        assert!(!fixture.admin.exists());
        assert_eq!(fs::read_dir(&fixture.common)?.count(), 1);
        Ok(())
    }

    #[test]
    fn repair_between_candidate_read_and_staging_preserves_external_registration(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let fixture = OrphanFixture::new(RELATIVE_MANAGED_POINTER)?;
        assert!(fixture.eligible());
        let external = fixture._root.path().join("external");
        fs::create_dir(&external)?;
        fs::write(
            external.join(".git"),
            format!("gitdir: {}\n", fixture.admin.display()),
        )?;
        let repaired = "../../../../external/.git\n";
        // Simulate Git repairing the backlink after the first read but before rename.
        fs::write(fixture.admin.join("gitdir"), repaired)?;
        assert!(!fixture.eligible());
        assert!(!fixture.prune_after_scan()?);
        assert_eq!(fs::read_to_string(fixture.admin.join("gitdir"))?, repaired);
        assert_eq!(
            fs::read_to_string(fixture.admin.join("HEAD"))?,
            "worktree HEAD\n"
        );
        assert_eq!(fs::read_dir(&fixture.common)?.count(), 1);
        Ok(())
    }
}
