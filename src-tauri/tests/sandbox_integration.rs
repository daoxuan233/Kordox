#![cfg(feature = "mod-drivers")]
#![forbid(unsafe_code)]
#![deny(clippy::unwrap_used, clippy::expect_used)]

#[path = "support/exec.rs"]
mod exec;

use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
    process::Command,
};

use arrangement_studio::{
    error::{AppError, ErrorCode},
    ids::new_id,
    ipc::dto::{
        ArtifactKind, ReviewConfig, SandboxArtifactReadReq, SandboxChangeKind,
        SandboxMergePreviewReq, SandboxMergeReq,
    },
    paths::AppPaths,
    projects::write_lock::ProjectWriteLock,
    sandbox::{FilesystemSandboxStore, HarvestCtx, SandboxSeed, SandboxStore},
    storage::Storage,
};
use rusqlite::{params, Connection};
use sha2::{Digest, Sha256};

type TestResult = Result<(), Box<dyn std::error::Error>>;
const DAY_MS: i64 = 86_400_000;

struct Fixture {
    _temp: tempfile::TempDir,
    paths: AppPaths,
    project: PathBuf,
    run: String,
    card: String,
}

impl Fixture {
    fn new() -> io::Result<Self> {
        let temp = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR"))?;
        let root = dunce::canonicalize(temp.path())?;
        let data = root.join("data");
        let project = root.join("project");
        let paths = AppPaths {
            data_dir: data.clone(),
            db_path: data.join("arrangement.db"),
            log_dir: data.join("logs"),
            config_dir: data.join("config"),
            aliases_path: data.join("config/model-aliases.json"),
            temp_dir: root.join("spans"),
            sandbox_work_dir: data.join("sandbox-work"),
        };
        for dir in [&paths.data_dir, &paths.temp_dir, &project] {
            fs::create_dir(dir)?;
        }
        Ok(Self {
            _temp: temp,
            paths,
            project,
            run: new_id(),
            card: new_id(),
        })
    }

    fn work(&self) -> io::Result<PathBuf> {
        let dir = self
            .paths
            .span_sandbox_dir(&new_id())
            .map_err(io::Error::other)?
            .join("work");
        fs::create_dir_all(&dir)?;
        Ok(dir)
    }

    fn seed(&self, attempt: u32, scope: &[&str]) -> SandboxSeed {
        SandboxSeed {
            base_head: None,
            project_root: self.project.clone(),
            run_id: self.run.clone(),
            card_key: "TC-01".into(),
            attempt,
            write_scope: scope.iter().map(|s| (*s).to_owned()).collect(),
        }
    }

    fn request(&self, path: &str, attempt: Option<u32>) -> SandboxArtifactReadReq {
        SandboxArtifactReadReq {
            run_id: self.run.clone(),
            task_card_id: self.card.clone(),
            rel_path: path.into(),
            attempt,
            max_preview_bytes: Some(3),
        }
    }

    fn db(&self) -> Result<Connection, rusqlite::Error> {
        let db = Connection::open(&self.paths.db_path)?;
        db.pragma_update(None, "foreign_keys", true)?;
        Ok(db)
    }

    fn register(&self, db: &Connection) -> TestResult {
        db.execute(
            "INSERT INTO projects (id,name,root_path,created_at) VALUES ('project','Fixture',?1,0)",
            [self.project.to_string_lossy().as_ref()],
        )?;
        db.execute_batch(
            "INSERT INTO sessions (id,project_id,title,status,created_at,updated_at)
             VALUES ('session','project','Fixture','idle',0,0);",
        )?;
        self.run(db, &self.run, 1)?;
        db.execute(
            "INSERT INTO task_cards (id,run_id,card_key,seq,title,goal,write_scope_json,acceptance_json,stage,r3_limit,created_at,updated_at)
             VALUES (?1,?2,'TC-01',1,'Fixture','Goal','[]','[]','dispatched',2,0,0)",
            params![self.card,self.run],
        )?;
        Ok(())
    }

    fn run(&self, db: &Connection, id: &str, seq: u32) -> TestResult {
        db.execute(
            "INSERT INTO turns (id,session_id,seq,user_prompt,created_at) VALUES (?1,'session',?2,'Fixture',0)",
            params![id, seq],
        )?;
        db.execute(
            "INSERT INTO orchestration_runs (id,project_id,session_id,turn_id,state,route_mode,execution_mode,review_json,aliases_revision,created_at,updated_at)
             VALUES (?1,'project','session',?1,'execution','auto','sandbox','{}','test',0,0)",
            [id],
        )?;
        Ok(())
    }

    fn step(&self, db: &Connection, attempt: u32) -> Result<String, rusqlite::Error> {
        let step = new_id();
        db.execute(
            "INSERT INTO orchestration_steps (id,run_id,task_card_id,seq,phase,kind,role,attempt,state,created_at)
             VALUES (?1,?2,?3,?4,'execution','execution','codex',?4,'done',0)",
            params![step, self.run, self.card, attempt],
        )?;
        Ok(step)
    }
}

#[test]
fn sandbox_seed_rejects_both_temporary_roots() -> TestResult {
    let mut fixture = Fixture::new()?;
    let old = fixture.paths.span_temp_dir(&new_id())?.join("work");
    fs::create_dir_all(&old)?;
    // A canonical configured sandbox base still cannot be under the app temp root.
    fixture.paths.sandbox_work_dir = fixture.paths.temp_dir.join("sandbox-work");
    let in_app_temp = fixture.work()?;
    let os_temp = tempfile::tempdir()?;
    fixture.paths.sandbox_work_dir = dunce::canonicalize(os_temp.path())?.join("sandbox-work");
    let in_os_temp = fixture.work()?;
    let seed = SandboxSeed {
        base_head: None,
        project_root: fixture.project.clone(),
        run_id: new_id(),
        card_key: "TC-01".into(),
        attempt: 1,
        write_scope: Vec::new(),
    };
    for work in [in_app_temp, in_os_temp] {
        fixture.paths.sandbox_work_dir = work
            .ancestors()
            .nth(2)
            .ok_or_else(|| io::Error::other("missing sandbox base"))?
            .to_owned();
        let store = FilesystemSandboxStore::new(&fixture.paths).with_exec(exec::services());
        assert!(matches!(
            store.seed(&seed, &work),
            Err(error) if error.code == ErrorCode::SandboxViolation
        ));
        assert!(matches!(
            store.seed(&seed, &old),
            Err(error) if error.code == ErrorCode::SandboxViolation
        ));
    }
    Ok(())
}

fn error_code<T>(result: Result<T, AppError>) -> Option<ErrorCode> {
    result.err().map(|error| error.code)
}

#[test]
fn m1_path_traversal_matrix_is_rejected_by_seed_and_read() -> TestResult {
    let fixture = Fixture::new()?;
    let store = FilesystemSandboxStore::new(&fixture.paths).with_exec(exec::services());
    let work = fixture.work()?;
    for entry in [
        "../x",
        r"..\x",
        r"C:\Windows\win.ini",
        r"C:x",
        r"\\?\C:\",
        r"\\server\x",
        r"\rooted.txt",
        "/x",
        "a.txt:ads",
        "nested/.. /x",
        "CON",
        "CON.txt",
        "PRN",
        "AUX",
        "NUL.txt",
        "nested/cOm9.tar.gz",
        "LPT1 .txt",
        "COM\u{b9}.txt",
        "a\0b",
        "a//b",
        ".",
        "",
        "foo..bar",
    ] {
        let expected = Some(ErrorCode::SandboxViolation);
        assert_eq!(
            error_code(store.seed(&fixture.seed(1, &[entry]), &work)),
            expected,
            "{entry:?}"
        );
        assert_eq!(
            error_code(store.read(&fixture.request(entry, None))),
            expected,
            "{entry:?}"
        );
    }
    assert_eq!(
        error_code(store.seed(&fixture.seed(1, &[]), &fixture.project)),
        Some(ErrorCode::SandboxViolation)
    );
    let mut seed = fixture.seed(1, &[]);
    seed.card_key = "../x".into();
    assert_eq!(
        error_code(store.seed(&seed, &work)),
        Some(ErrorCode::SandboxViolation)
    );
    assert!(fs::read_dir(work)?.next().is_none());
    Ok(())
}

#[cfg(any(windows, unix))]
fn link_to_directory(link: &Path, target: &Path) -> io::Result<()> {
    #[cfg(windows)]
    {
        let output = Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command",
                "$ErrorActionPreference = 'Stop'; New-Item -ItemType Junction -Path $env:ARR_TEST_LINK -Value $env:ARR_TEST_TARGET | Out-Null"])
            .env("ARR_TEST_LINK", link).env("ARR_TEST_TARGET", target).output()?;
        if !output.status.success() {
            return Err(io::Error::other(String::from_utf8_lossy(&output.stderr)));
        }
        Ok(())
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link)
}

#[cfg(any(windows, unix))]
#[test]
fn project_and_work_junctions_are_rejected_even_if_leaf_does_not_exist() -> TestResult {
    let fixture = Fixture::new()?;
    let store = FilesystemSandboxStore::new(&fixture.paths).with_exec(exec::services());
    let outside = fixture.paths.data_dir.join("outside");
    fs::create_dir(&outside)?;
    fs::write(outside.join("sentinel.txt"), b"unmodified")?;
    link_to_directory(&fixture.project.join("junction"), &outside)?;
    let work = fixture.work()?;
    let expected = Some(ErrorCode::SandboxViolation);
    assert_eq!(
        error_code(store.seed(&fixture.seed(1, &["junction/sentinel.txt"]), &work)),
        expected
    );
    assert_eq!(
        error_code(store.seed(&fixture.seed(1, &["junction/missing.txt"]), &work)),
        expected
    );

    let seed = store.seed(&fixture.seed(1, &["in.txt"]), &work)?;
    fs::write(work.join("in.txt"), b"candidate")?;
    link_to_directory(&work.join("junction"), &outside)?;
    let ctx = HarvestCtx {
        task_card_id: fixture.card.clone(),
        step_id: new_id(),
        seed,
    };
    assert_eq!(error_code(store.harvest(&ctx, &work)), expected);
    assert!(!fixture.paths.data_dir.join("sandboxes").exists());
    assert_eq!(fs::read(outside.join("sentinel.txt"))?, b"unmodified");
    Ok(())
}

#[cfg(any(windows, unix))]
#[tokio::test]
async fn merge_refuses_a_new_link_in_the_target_path() -> TestResult {
    let fixture = Fixture::new()?;
    let storage = Storage::init(&fixture.paths)?;
    let db = fixture.db()?;
    fixture.register(&db)?;
    db.execute(
        "UPDATE orchestration_runs SET state='completed', ended_at=1, review_json=?1",
        [serde_json::to_string(&ReviewConfig::default())?],
    )?;
    let step_id = fixture.step(&db, 1)?;
    let work = fixture.work()?;
    let store = FilesystemSandboxStore::new(&fixture.paths).with_exec(exec::services());
    let seed = store.seed(&fixture.seed(1, &["link/file.txt"]), &work)?;
    fs::create_dir(work.join("link"))?;
    fs::write(work.join("link/file.txt"), b"reviewed content")?;
    let report = store.harvest(
        &HarvestCtx {
            task_card_id: fixture.card.clone(),
            step_id,
            seed,
        },
        &work,
    )?;
    storage.record_outputs(&report).await?;
    let outside = fixture.paths.data_dir.join("outside");
    fs::create_dir(&outside)?;
    link_to_directory(&fixture.project.join("link"), &outside)?;
    let preview = FilesystemSandboxStore::new(&fixture.paths)
        .with_exec(exec::services())
        .merge_preview(
            &storage,
            SandboxMergePreviewReq {
                run_id: fixture.run.clone(),
                task_card_id: fixture.card.clone(),
                attempt: Some(1),
                target_worktree_id: None,
            },
        )
        .await?;
    assert_eq!(preview.non_overridable_paths, ["link/file.txt"]);
    let error = store
        .merge_outputs(
            &storage,
            &ProjectWriteLock::default(),
            SandboxMergeReq {
                run_id: fixture.run.clone(),
                task_card_id: fixture.card.clone(),
                attempt: Some(1),
                target_worktree_id: None,
                expected_outputs_digest: preview.outputs_digest,
                expected_target_state: preview.target_state,
                expected_target_head: preview.target_head,
                confirm: preview.confirm,
                idempotency_key: new_id(),
                approved_out_of_scope_paths: vec![],
                allow_remerge: false,
            },
        )
        .await
        .err()
        .map(|error| error.code);
    assert_eq!(error, Some(ErrorCode::SandboxViolation));
    assert!(!outside.join("file.txt").exists());
    assert!(storage
        .list_audit_logs(Some(&fixture.card), 10)
        .await?
        .is_empty());
    Ok(())
}

#[test]
fn seed_budgets_apply_before_any_copies_and_accept_exact_limits() -> TestResult {
    const MIB: usize = 1024 * 1024;
    let fixture = Fixture::new()?;
    let store = FilesystemSandboxStore::new(&fixture.paths).with_exec(exec::services());
    let mut names = Vec::new();
    for i in 0..17 {
        let name = format!("seed-{i}.txt");
        File::create(fixture.project.join(&name))?.set_len(2 * MIB as u64)?;
        names.push(name);
    }
    File::create(fixture.project.join("oversized.txt"))?.set_len(2 * MIB as u64 + 1)?;
    let names: Vec<_> = names.iter().map(String::as_str).collect();
    let work = fixture.work()?;
    assert_eq!(
        error_code(store.seed(&fixture.seed(1, &["oversized.txt"]), &work)),
        Some(ErrorCode::FileTooLarge)
    );
    assert_eq!(
        error_code(store.seed(&fixture.seed(1, &names), &work)),
        Some(ErrorCode::FileTooLarge)
    );
    assert!(fs::read_dir(&work)?.next().is_none());
    let manifest = store
        .seed(&fixture.seed(1, &names[..16]), &work)?
        .seed_manifest;
    assert_eq!(manifest.len(), 16);
    assert_eq!(
        manifest.iter().map(|entry| entry.bytes).sum::<u64>(),
        32 * MIB as u64
    );
    Ok(())
}

#[tokio::test]
async fn harvest_stores_and_previews_artifacts_and_retries_without_project_changes() -> TestResult {
    let fixture = Fixture::new()?;
    let store = FilesystemSandboxStore::new(&fixture.paths).with_exec(exec::services());
    for (rel, bytes) in [
        ("edit.txt", b"before\n".as_slice()),
        ("delete.txt", b"delete\n"),
        ("ignore.txt", b"ignore\n"),
    ] {
        fs::write(fixture.project.join(rel), bytes)?;
    }
    assert!(Command::new("git")
        .args(["init", "-q"])
        .current_dir(&fixture.project)
        .status()?
        .success());
    let original = project_snapshot(&fixture.project)?;
    let git_before = git_status(&fixture.project)?;
    let storage = Storage::init(&fixture.paths)?;
    let db = fixture.db()?;
    fixture.register(&db)?;

    let scope = ["edit.txt", "delete.txt", "added.txt", "large.txt"];
    let work = fixture.work()?;
    let seed = store.seed(&fixture.seed(1, &scope), &work)?;
    assert_eq!(seed.seed_manifest.len(), 2);
    assert!(seed
        .seed_manifest
        .iter()
        .any(|entry| entry.rel_path == "edit.txt" && entry.bytes == 7));
    assert!(!work.join("ignore.txt").exists());
    fs::write(work.join("edit.txt"), "x\u{20ac}\n")?;
    fs::remove_file(work.join("delete.txt"))?;
    fs::write(work.join("added.txt"), b"hello\n")?;
    fs::write(work.join("large.txt"), "long line\n".repeat(10_000))?;
    fs::write(work.join("outside.bin"), [0, 1, 2])?;
    let report = store.harvest(
        &HarvestCtx {
            task_card_id: fixture.card.clone(),
            step_id: fixture.step(&db, 1)?,
            seed,
        },
        &work,
    )?;
    assert!(report.diff.contains("--- a/edit.txt\n+++ b/edit.txt\n"));
    assert!(report.diff.contains("--- /dev/null\n+++ b/added.txt\n"));
    assert!(report.diff.contains("--- a/delete.txt\n+++ /dev/null\n"));
    assert!(report.diff.len() <= 64 * 1024);
    assert!(report
        .diff
        .ends_with("[Sandbox diff truncated at 64 KiB]\n"));
    storage.record_outputs(&report).await?;
    let rows = storage.outputs_for_card(&fixture.card).await?;
    assert_eq!(rows.len(), 5);
    for (name, kind, in_scope) in [
        ("edit.txt", SandboxChangeKind::Modified, true),
        ("delete.txt", SandboxChangeKind::Deleted, true),
        ("added.txt", SandboxChangeKind::Added, true),
        ("large.txt", SandboxChangeKind::Added, true),
        ("outside.bin", SandboxChangeKind::Added, false),
    ] {
        assert!(rows.iter().any(|row| row.rel_path == name
            && row.change_kind == kind
            && row.in_scope == in_scope));
    }
    let preview = FilesystemSandboxStore::new(&fixture.paths)
        .with_exec(exec::services())
        .read_with_storage(&storage, fixture.request("edit.txt", None))
        .await?;
    assert_eq!(preview.project_id, "project");
    assert_eq!(preview.content.as_deref(), Some("x"));
    assert!(preview.truncated && !preview.utf8_lossy);
    let large_req = fixture.request("large.txt", None);
    let large = store.read(&large_req)?;
    assert_eq!(large.content.as_deref(), Some("lon"));
    assert_eq!(large.bytes, 100_000);
    let archived = fixture
        .paths
        .data_dir
        .join("sandboxes")
        .join(&fixture.run)
        .join("TC-01/a1/files/large.txt");
    assert_eq!(large.sha256, sha_file(&archived)?);
    #[cfg(windows)]
    assert_eq!(large.sha256, powershell_sha(&archived)?);
    assert_eq!(
        store.read(&fixture.request("outside.bin", None))?.kind,
        ArtifactKind::Binary
    );
    assert_eq!(
        error_code(store.read(&fixture.request("delete.txt", None))),
        Some(ErrorCode::NotFound)
    );

    let retry = fixture.work()?;
    let seed = store.seed(&fixture.seed(2, &scope), &retry)?;
    assert_eq!(fs::read(retry.join("edit.txt"))?, "x\u{20ac}\n".as_bytes());
    assert!(!retry.join("delete.txt").exists() && !retry.join("outside.bin").exists());
    fs::remove_file(retry.join("added.txt"))?;
    let report = store.harvest(
        &HarvestCtx {
            task_card_id: fixture.card.clone(),
            step_id: fixture.step(&db, 2)?,
            seed,
        },
        &retry,
    )?;
    storage.record_outputs(&report).await?;
    assert_eq!(report.outputs.len(), 1);
    assert_eq!(
        error_code(store.read(&fixture.request("added.txt", None))),
        Some(ErrorCode::NotFound)
    );
    assert_eq!(store.read(&fixture.request("added.txt", Some(1)))?.bytes, 6);
    assert_eq!(
        store.read(&fixture.request("edit.txt", None))?.sha256,
        preview.sha256
    );
    let third = fixture.work()?;
    store.seed(&fixture.seed(3, &scope), &third)?;
    assert_eq!(fs::read(third.join("edit.txt"))?, "x\u{20ac}\n".as_bytes());
    assert!(!third.join("added.txt").exists() && !third.join("delete.txt").exists());

    #[cfg(any(windows, unix))]
    {
        // A replaced archive path must not resolve even when it points to equal content.
        let archived_files = archived
            .parent()
            .ok_or_else(|| io::Error::other("missing archive parent"))?;
        let moved = fixture.paths.data_dir.join("moved-files");
        fs::rename(archived_files, &moved)?;
        link_to_directory(archived_files, &moved)?;
        assert_eq!(
            error_code(store.read(&large_req)),
            Some(ErrorCode::SandboxViolation)
        );
    }
    assert_eq!(project_snapshot(&fixture.project)?, original);
    assert_eq!(git_status(&fixture.project)?, git_before);
    Ok(())
}

#[tokio::test]
async fn cleanup_expires_only_terminal_runs_and_keeps_rows() -> TestResult {
    let fixture = Fixture::new()?;
    let store = FilesystemSandboxStore::new(&fixture.paths).with_exec(exec::services());
    let storage = Storage::init(&fixture.paths)?;
    let db = fixture.db()?;
    fixture.register(&db)?;
    let work = fixture.work()?;
    let seed = store.seed(&fixture.seed(1, &["file.txt"]), &work)?;
    fs::write(work.join("file.txt"), b"retain the manifest")?;
    let report = store.harvest(
        &HarvestCtx {
            task_card_id: fixture.card.clone(),
            step_id: fixture.step(&db, 1)?,
            seed,
        },
        &work,
    )?;
    storage.record_outputs(&report).await?;

    let active = new_id();
    let recent = new_id();
    let archives = fixture.paths.data_dir.join("sandboxes");
    for (id, seq) in [(&active, 2), (&recent, 3)] {
        fixture.run(&db, id, seq)?;
        fs::create_dir(archives.join(id))?;
    }
    db.execute(
        "UPDATE orchestration_runs SET state='completed', ended_at=?1 WHERE id=?2",
        params![2 * DAY_MS, fixture.run],
    )?;
    db.execute(
        "UPDATE orchestration_runs SET state='failed', ended_at=?1 WHERE id=?2",
        params![2 * DAY_MS + 1, recent],
    )?;
    assert_eq!(store.cleanup_expired(&storage, 16 * DAY_MS).await?, 1);
    assert!(!archives.join(&fixture.run).exists());
    assert!(archives.join(active).exists() && archives.join(recent).exists());
    assert_eq!(storage.outputs_for_card(&fixture.card).await?.len(), 1);
    assert_eq!(
        error_code(store.read(&fixture.request("file.txt", None))),
        Some(ErrorCode::NotFound)
    );
    assert_eq!(store.cleanup_expired(&storage, 16 * DAY_MS).await?, 0);
    Ok(())
}

fn project_snapshot(project: &Path) -> io::Result<BTreeMap<PathBuf, String>> {
    let mut dirs = vec![project.to_owned()];
    let mut result = BTreeMap::new();
    while let Some(dir) = dirs.pop() {
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let path = entry.path();
            if entry.file_type()?.is_dir() {
                dirs.push(path);
            } else {
                result.insert(path.clone(), sha_file(&path)?);
            }
        }
    }
    Ok(result)
}

fn sha_file(path: &Path) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut hash = Sha256::new();
    let mut buf = [0; 32 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            return Ok(hex::encode(hash.finalize()));
        }
        hash.update(&buf[..n]);
    }
}

fn git_status(project: &Path) -> io::Result<Vec<u8>> {
    let output = Command::new("git")
        .current_dir(project)
        .args([
            "--no-optional-locks",
            "status",
            "--porcelain=v1",
            "--untracked-files=all",
        ])
        .output()?;
    if !output.status.success() {
        return Err(io::Error::other(String::from_utf8_lossy(&output.stderr)));
    }
    Ok(output.stdout)
}

#[cfg(windows)]
fn powershell_sha(path: &Path) -> io::Result<String> {
    // Use the Windows PowerShell executable, which is also used by the
    // junction fixture, and hash via .NET so CI runners where PSModulePath
    // lacks WindowsPowerShell modules still compute SHA-256 reliably.
    let output = Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "$ErrorActionPreference = 'Stop'; $s = [IO.File]::OpenRead($env:ARR_TEST_FILE); try { ([BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($s)) -replace '-', '').ToLowerInvariant() } finally { $s.Dispose() }",
        ])
        .env("ARR_TEST_FILE", path)
        .output()?;
    if !output.status.success() {
        return Err(io::Error::other(String::from_utf8_lossy(&output.stderr)));
    }
    Ok(String::from_utf8_lossy(&output.stdout)
        .trim()
        .to_ascii_lowercase())
}
