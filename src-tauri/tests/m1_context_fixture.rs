#![cfg(all(
    feature = "mod-context",
    feature = "mod-isolation",
    feature = "mod-drivers"
))]
use arr_drivers::{runner::supervisor::ProcessSupervisor, DriversModule};
use arr_kernel::{
    ids::new_id,
    paths::AppPaths,
    runner::ExecServices,
    sandbox::{CardAttempt, CardIsolation, FilesystemSandboxStore, SandboxSeed},
    storage::Storage,
};
use arr_kernel_api::{context::*, isolation::*, AppError};
use arr_mod_context::BundleStore;
use arr_mod_isolation::IsolationModule;
#[path = "../../tools/test_support/context_leaf.rs"]
mod context_leaf;
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
};
type Result<T = ()> = std::result::Result<T, Box<dyn std::error::Error>>;

#[cfg(unix)]
type Unlinks = Arc<std::sync::Mutex<Vec<arr_mod_context::secure_fs::release_probe::Unlink>>>;

type AfterRelease = fn(&Path) -> std::io::Result<()>;
struct TracedRelease {
    store: Arc<BundleStore>,
    after: Option<AfterRelease>,
    #[cfg(unix)]
    unlinks: Unlinks,
}

impl ContextBundleProvider for TracedRelease {
    fn build(
        &self,
        base: Option<String>,
        inputs: Vec<BundleInput>,
    ) -> std::result::Result<ContextManifest, AppError> {
        self.store.build(base, inputs)
    }
    fn compressed_chunk(&self, hash: &str, size: usize) -> std::result::Result<Vec<u8>, AppError> {
        self.store.compressed_chunk(hash, size)
    }
    fn materialize(
        &self,
        manifest: &ContextManifest,
        work: &Path,
        attempt: &str,
        state: &Path,
    ) -> std::result::Result<MaterializeReceipt, AppError> {
        ContextBundleProvider::materialize(self.store.as_ref(), manifest, work, attempt, state)
    }
    fn release(
        &self,
        work: &Path,
        receipt: &MaterializeReceipt,
    ) -> std::result::Result<(), AppError> {
        let release = || self.store.release(work, receipt);
        #[cfg(unix)]
        let release = || {
            let (result, calls) = arr_mod_context::secure_fs::release_probe::trace_unlinks(release);
            *self.unlinks.lock().map_err(|_| incomplete())? = calls;
            result
        };
        release()?;
        if let Some(after) = self.after {
            after(work).map_err(|_| incomplete())?;
        }
        Ok(())
    }
}

fn git(root: &Path, args: &[&str]) -> Result<Vec<u8>> {
    let out = Command::new("git")
        .current_dir(root)
        .args([
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=f@localhost",
            "-c",
            "core.autocrlf=false",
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

struct Lab {
    _tmp: tempfile::TempDir,
    state: PathBuf,
    card: CardCheckout,
    store: Arc<BundleStore>,
    manifest: ContextManifest,
    sandbox: FilesystemSandboxStore,
    db: Storage,
    isolation: CardIsolation,
    attempt: Option<CardAttempt>,
    run: String,
    stop_at_leaf: Option<ObjectId>,
    after: Option<AfterRelease>,
    #[cfg(unix)]
    unlinks: Unlinks,
}
impl Lab {
    async fn new() -> Result<Self> {
        let tmp = tempfile::tempdir()?;
        let root = dunce::canonicalize(tmp.path())?;
        let project = root.join("project");
        let state = root.join("attempt");
        fs::create_dir(&state)?;
        fs::create_dir_all(project.join(".kordox/ctx"))?;
        git(&project, &["init", "-q"])?;
        git(&project, &["config", "--local", "core.autocrlf", "false"])?;
        fs::write(project.join(".kordox/ctx/keep.md"), b"tracked")?;
        fs::write(project.join("last.txt"), b"original\n")?;
        git(&project, &["add", "."])?;
        git(&project, &["commit", "-qm", "base"])?;
        let store = Arc::new(BundleStore::new(&root.join("cache"), MIN_CHUNK_BYTES));
        let manifest = store.build(
            None,
            vec![BundleInput {
                path: "nested/input.md".into(),
                kind: EntryKind::Doc,
                source: ContextSource::Bytes(b"evidence".to_vec()),
            }],
        )?;
        let data = root.join("data");
        fs::create_dir(&data)?;
        let paths = AppPaths {
            data_dir: data.clone(),
            db_path: data.join("fixture.db"),
            log_dir: data.join("logs"),
            config_dir: data.join("config"),
            aliases_path: data.join("aliases.json"),
            temp_dir: data.join("temp"),
            sandbox_work_dir: data.join("work"),
        };
        let db = Storage::init(&paths)?;
        let run = new_id();
        let card = new_id();
        let step = new_id();
        let conn = rusqlite::Connection::open(&paths.db_path)?;
        conn.execute(
            "INSERT INTO projects(id,name,root_path,created_at) VALUES ('p','Fixture',?1,0)",
            [project.to_str().ok_or("path")?],
        )?;
        conn.execute_batch("INSERT INTO sessions(id,project_id,title,status,created_at,updated_at) VALUES ('s','p','fixture','idle',0,0);
            INSERT INTO turns(id,session_id,seq,user_prompt,created_at) VALUES ('t','s',1,'fixture',0)")?;
        conn.execute("INSERT INTO orchestration_runs(id,project_id,session_id,turn_id,state,route_mode,execution_mode,
            review_json,aliases_revision,isolation_json,created_at,updated_at)
            VALUES (?1,'p','s','t','execution','auto','sandbox',?2,'test',?3,0,0)",
            rusqlite::params![run, serde_json::to_string(&arr_kernel::ipc::dto::ReviewConfig::default())?, r#"{"mode":"direct"}"#])?;
        conn.execute("INSERT INTO task_cards(id,run_id,card_key,seq,title,goal,write_scope_json,acceptance_json,stage,r3_limit,created_at,updated_at)
            VALUES (?1,?2,'TC-01',1,'Fixture','Goal','[]','[]','dispatched',2,0,0)", rusqlite::params![card,run])?;
        conn.execute("INSERT INTO orchestration_steps(id,run_id,task_card_id,seq,phase,kind,role,attempt,state,created_at)
            VALUES (?1,?2,?3,1,'execution','execution','codex',1,'done',0)", rusqlite::params![step,run,card])?;
        drop(conn);
        let sandbox = FilesystemSandboxStore::new(&paths).with_exec(ExecServices::new(
            Arc::new(ProcessSupervisor::new()?),
            Arc::new(DriversModule),
        ));
        let isolation = CardIsolation {
            provider: Arc::new(IsolationModule),
            hooks: Default::default(),
        };
        let seed = SandboxSeed {
            base_head: None,
            project_root: project,
            run_id: run.clone(),
            card_key: "TC-01".into(),
            attempt: 1,
            write_scope: vec!["first.txt".into(), "last.txt".into()],
        };
        let attempt = sandbox
            .open_card(
                &db,
                &isolation,
                &db.get_run_view(&run).await?,
                seed,
                (card, step),
            )
            .await?;
        Ok(Self {
            card: attempt.checkout.clone(),
            state,
            _tmp: tmp,
            store,
            manifest,
            stop_at_leaf: None,
            after: None,
            #[cfg(unix)]
            unlinks: Default::default(),
            attempt: Some(attempt),
            sandbox,
            db,
            isolation,
            run,
        })
    }
    fn materialize(&self) -> Result<MaterializeReceipt> {
        Ok(ContextBundleProvider::materialize(
            self.store.as_ref(),
            &self.manifest,
            &self.card.path,
            "one",
            &self.state,
        )?)
    }
    fn dest(&self) -> PathBuf {
        self.card
            .path
            .join(".kordox/ctx")
            .join(&self.manifest.bundle_id)
    }
    async fn capture(
        &mut self,
        r: Option<&MaterializeReceipt>,
    ) -> Result<arr_kernel::sandbox::HarvestReport> {
        let mut attempt = self.attempt.take().ok_or("attempt already ended")?;
        let provider = Arc::new(TracedRelease {
            store: self.store.clone(),
            after: self.after,
            #[cfg(unix)]
            unlinks: self.unlinks.clone(),
        });
        attempt.context = r.map(|r| (provider as Arc<dyn ContextBundleProvider>, r.clone()));
        let _stop = self.stop_at_leaf.map(|id| {
            arr_mod_context::secure_fs::release_probe::on_leaf(id, || {
                Err(std::io::ErrorKind::Interrupted.into())
            })
        });
        Ok(self
            .sandbox
            .harvest_card(&self.db, &self.isolation, attempt, Ok(()))
            .await?)
    }
    async fn harvest_sha(&self) -> Result<String> {
        self.db
            .card_worktrees(&self.run)
            .await?
            .into_iter()
            .next()
            .and_then(|row| row.harvest_sha)
            .ok_or_else(|| "missing harvest commit".into())
    }
    fn unchanged(&self, refs: &[u8], index: &[u8]) -> Result {
        assert_eq!(git(&self.card.path, &["show-ref"])?, refs);
        assert_eq!(fs::read(self.card.path.join(".git/index"))?, index);
        assert!(git(&self.card.path, &["diff", "--cached", "--name-only"])?.is_empty());
        Ok(())
    }
}

#[tokio::test]
async fn direct_ownership() -> Result {
    let mut lab = Lab::new().await?;
    let keep = lab.card.path.join(".kordox/ctx/keep.md");
    let when = fs::metadata(&keep)?.modified()?;
    let r = lab.materialize()?;
    assert_eq!(lab.materialize()?, r);
    let other = lab.state.join("other");
    fs::create_dir(&other)?;
    let original = lab.dest().join("nested/input.md");
    let original_time = fs::metadata(&original)?.modified()?;
    let error = ContextBundleProvider::materialize(
        lab.store.as_ref(),
        &lab.manifest,
        &lab.card.path,
        "two",
        &other,
    )
    .unwrap_err();
    assert_eq!(
        error.code,
        arr_kernel_api::ErrorCode::ContextBundleIncomplete
    );
    assert!(!other.join("context-receipt.json").exists());
    assert_eq!(fs::read(&original)?, b"evidence");
    assert_eq!(fs::metadata(original)?.modified()?, original_time);
    let (result, calls) = arr_mod_isolation::trace_git(lab.capture(Some(&r))).await;
    result?;
    for cmd in ["add", "commit-tree"] {
        assert_eq!(
            calls
                .iter()
                .filter(|args| args.iter().any(|arg| arg == cmd))
                .count(),
            1
        );
    }
    assert_eq!(
        calls
            .iter()
            .filter(|argv| argv.ends_with(&["add".into(), "-A".into(), "--".into(), ".".into()]))
            .count(),
        1
    );
    assert!(!lab.dest().exists());
    assert_eq!(fs::read(&keep)?, b"tracked");
    assert_eq!(fs::metadata(keep)?.modified()?, when);
    let mut lab = Lab::new().await?;
    let stray = lab.card.path.join(".kordox/ctx/stray.md");
    fs::write(&stray, b"keep")?;
    let refs = git(&lab.card.path, &["show-ref"])?;
    let index = fs::read(lab.card.path.join(".git/index"))?;
    assert!(lab.capture(None).await.is_err());
    assert_eq!(fs::read(stray)?, b"keep");
    lab.unchanged(&refs, &index)
}

#[tokio::test]
async fn mismatched_identity() -> Result {
    // Keep bundle-root replacement coverage distinct from the managed directory leaf.
    let mut lab = Lab::new().await?;
    let receipt = lab.materialize()?;
    let retained = lab.state.join("original");
    fs::rename(lab.dest(), &retained)?;
    fs::create_dir(lab.dest())?;
    fs::write(lab.dest().join("mine"), b"keep")?;
    let refs = git(&lab.card.path, &["show-ref"])?;
    let index = fs::read(lab.card.path.join(".git/index"))?;
    assert!(lab.capture(Some(&receipt)).await.is_err());

    assert_eq!(fs::read(lab.dest().join("mine"))?, b"keep");
    assert_eq!(fs::read(retained.join("nested/input.md"))?, b"evidence");
    lab.unchanged(&refs, &index)?;

    enum Replacement {
        Entry(context_leaf::StaleLeaf),
        Window(context_leaf::Window),
    }
    for in_window in [false, true] {
        for (directory, move_aside) in [(false, true), (false, false), (true, true), (true, false)]
        {
            let mut lab = Lab::new().await?;
            let receipt = lab.materialize()?;
            let receipt = arr_mod_context::secure_fs::Dir::open(&lab.state, false)?
                .receipt()?
                .filter(|saved| saved == &receipt)
                .ok_or("missing persisted receipt")?;
            let change = if in_window {
                Replacement::Window(context_leaf::Window::arm(
                    lab.dest(),
                    lab.state.clone(),
                    &receipt,
                    directory,
                    move_aside,
                )?)
            } else {
                Replacement::Entry(context_leaf::StaleLeaf::prepare(
                    &lab.dest(),
                    &lab.state,
                    &receipt,
                    directory,
                    move_aside,
                )?)
            };
            let refs = git(&lab.card.path, &["show-ref"])?;
            let index = fs::read(lab.card.path.join(".git/index"))?;
            let head = git(&lab.card.path, &["rev-parse", "HEAD"])?;
            let (result, calls) = arr_mod_isolation::trace_git(lab.capture(Some(&receipt))).await;
            let err = result
                .err()
                .ok_or("unexpected capture")?
                .downcast::<AppError>()?;
            assert_eq!(err.code, arr_kernel_api::ErrorCode::ContextBundleIncomplete);
            assert!(calls.is_empty(), "isolation ran Git: {calls:?}");

            let ids = match change {
                Replacement::Entry(change) => change.check(&lab.card.path)?,
                Replacement::Window(change) => change.check(&lab.card.path)?,
            };
            #[cfg(unix)]
            {
                let calls = lab.unlinks.lock().map_err(|_| "unlink recorder poisoned")?;
                assert_eq!(calls.is_empty(), !in_window);
                assert!(calls
                    .iter()
                    .all(|call| call.target.is_some_and(|id| !ids.contains(&id))));
            }
            #[cfg(not(unix))]
            let _ = ids;
            assert!(lab.harvest_sha().await.is_err());
            lab.unchanged(&refs, &index)?;
            assert_eq!(git(&lab.card.path, &["rev-parse", "HEAD"])?, head);
            assert!(!lab
                .card
                .shadow_index
                .as_deref()
                .ok_or("missing shadow index path")?
                .exists());
            eprintln!("composition release: window={in_window} directory={directory} move_aside={move_aside}: git add -A / add / commit = 0/0/0");
        }
    }
    for directory in [false, true] {
        let rel = context_leaf::relative(directory);
        let mut lab = Lab::new().await?;
        let receipt = lab.materialize()?;
        lab.stop_at_leaf = Some(receipt.bundle_dirs[0].leaves[rel].id);
        let refs = git(&lab.card.path, &["show-ref"])?;
        let index = fs::read(lab.card.path.join(".git/index"))?;
        let (result, calls) = arr_mod_isolation::trace_git(lab.capture(Some(&receipt))).await;
        let error = result
            .err()
            .ok_or("interruption ignored")?
            .downcast::<AppError>()?;
        assert_eq!(
            error.code,
            arr_kernel_api::ErrorCode::ContextBundleIncomplete
        );
        assert!(calls.is_empty());
        context_leaf::check_interrupted(&lab.dest(), &receipt, directory)?;
        lab.unchanged(&refs, &index)?;
        context_leaf::check_no_staging(&lab.card.path)?;
        eprintln!("composition release: interrupted after identity check at {rel}; git add -A / add / commit = 0/0/0");
    }
    Ok(())
}

#[tokio::test]
async fn staged_boundary() -> Result {
    for action in ["clean", "added", "renamed"] {
        let mut lab = Lab::new().await?;
        let r = lab.materialize()?;
        let refs = git(&lab.card.path, &["show-ref"])?;
        let index = fs::read(lab.card.path.join(".git/index"))?;
        lab.after = match action {
            "added" => Some(|work| fs::write(work.join(".kordox/ctx/late"), b"late")),
            "renamed" => {
                Some(|work| fs::rename(work.join(".kordox/ctx/keep.md"), work.join("moved")))
            }
            _ => None,
        };
        if action == "clean" {
            let h = lab.capture(Some(&r)).await?;
            assert!(h.diff.is_empty() && h.outputs.is_empty());
            let files = git(
                &lab.card.path,
                &["ls-tree", "-r", "--name-only", &lab.harvest_sha().await?],
            )?;
            assert!(!String::from_utf8(files)?.contains(&lab.manifest.bundle_id));
        } else {
            assert!(lab.capture(Some(&r)).await.is_err());
            lab.unchanged(&refs, &index)?;
        }
    }
    Ok(())
}

#[tokio::test]
async fn linked_context() -> Result {
    let mut lab = Lab::new().await?;
    let receipt = lab.materialize()?;
    let outside = lab.state.join("outside");
    fs::create_dir(&outside)?;
    fs::write(outside.join("keep"), b"untouched")?;
    fs::rename(lab.dest(), lab.state.join("held"))?;
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, lab.dest())?;
    #[cfg(windows)]
    assert!(Command::new("cmd")
        .args(["/d", "/c", "mklink", "/J"])
        .arg(lab.dest().components().collect::<PathBuf>())
        .arg(&outside)
        .status()?
        .success());
    let refs = git(&lab.card.path, &["show-ref"])?;
    let index = fs::read(lab.card.path.join(".git/index"))?;
    assert!(lab.capture(Some(&receipt)).await.is_err());

    assert_eq!(fs::read(outside.join("keep"))?, b"untouched");
    lab.unchanged(&refs, &index)
}

#[tokio::test]
async fn commit_range_bundle() -> Result {
    let mut lab = Lab::new().await?;
    fs::write(lab.card.path.join("first.txt"), b"first hunk\n")?;
    let mut bytes = b"line with CRLF\r\n".repeat(9000);
    bytes.extend_from_slice(b"final non-UTF8 \xff\r\n");
    fs::write(lab.card.path.join("last.txt"), bytes)?;
    lab.capture(None).await?;
    let sha = lab.harvest_sha().await?;
    fs::write(lab.card.path.join("last.txt"), b"not harvested")?;
    let expected = git(
        &lab.card.path,
        &[
            "diff",
            "--binary",
            "--no-color",
            "--no-renames",
            "--no-ext-diff",
            "--no-textconv",
            &format!("{}..{}", lab.card.base_sha, sha),
            "--",
        ],
    )?;
    // No Git command can succeed here. R3 must consume the original archived bytes.
    fs::rename(lab.card.path.join(".git"), lab.state.join("held-git"))?;
    let read = || {
        lab.sandbox
            .card_context_diff(&lab.db, lab.store.clone(), &lab.run, "TC-01", 1)
    };
    let bytes = read().await?;
    let archive = lab
        ._tmp
        .path()
        .join("data/sandboxes")
        .join(&lab.run)
        .join("TC-01/a1/diff.patch");
    let mut changed = bytes.clone();
    changed[0] ^= 1;
    fs::write(&archive, &changed)?;
    assert!(read().await.is_err());
    fs::write(&archive, &changed[1..])?;
    assert!(read().await.is_err());
    // Even an exact copy at a redirected ancestor must not be consumed.
    let parent = archive.parent().ok_or("missing archive parent")?;
    let moved = lab.state.join("archive");
    fs::rename(parent, &moved)?;
    fs::write(moved.join("diff.patch"), &bytes)?;
    #[cfg(unix)]
    std::os::unix::fs::symlink(&moved, parent)?;
    #[cfg(windows)]
    assert!(Command::new("cmd")
        .args(["/d", "/c", "mklink", "/J"])
        .arg(parent.components().collect::<PathBuf>())
        .arg(&moved)
        .status()?
        .success());
    assert!(read().await.is_err());
    let assembled = lab.store.assemble(AssembleRequest {
        budget: ContextBudget {
            window_tokens: 8192,
            delivery_max_bytes: 4096,
            audience: ContextAudience::ReviewerSanitized,
        },
        task: "Review".into(),
        materials: vec![ContextMaterial {
            path: "review.patch".into(),
            kind: EntryKind::Diff,
            bytes,
            author: None,
            conversation: false,
        }],
        base_sha: Some(lab.card.base_sha.clone()),
        rules: None,
    })?;
    let manifest = assembled.bundle.ok_or("missing R3 bundle")?;
    let dest = lab.store.materialize(&manifest, &lab.card.path)?;
    let patch = fs::read(dest.join("review.patch"))?;
    assert!(patch.len() > 64 * 1024 && patch.ends_with(b"+final non-UTF8 \xff\r\n"));
    assert!(patch.windows(4).filter(|p| *p == b"\n@@ ").count() >= 2);
    assert_eq!(patch, expected);
    Ok(())
}

#[tokio::test]
async fn unconfirmed_shutdown_preserves_the_materialized_checkout() -> Result {
    let mut lab = Lab::new().await?;
    let receipt = lab.materialize()?;
    let mut card = lab.attempt.take().ok_or("missing attempt")?;
    card.context = Some((lab.store.clone(), receipt.clone()));
    let tree = Err(arr_kernel_api::exec::unconfirmed_tree(incomplete()));
    assert!(lab
        .sandbox
        .harvest_card(&lab.db, &lab.isolation, card, tree)
        .await
        .is_err());
    assert_eq!(fs::read(lab.dest().join("nested/input.md"))?, b"evidence");
    assert_eq!(lab.materialize()?, receipt);
    assert_eq!(
        lab.db.card_worktrees(&lab.run).await?[0].integrity["treeUnconfirmed"],
        true
    );
    Ok(())
}
