#![cfg(feature = "mod-sandbox")]
#![forbid(unsafe_code)]

#[path = "../build.rs"]
mod build;
use arr_kernel::{kernel::KernelBuilder, paths::AppPaths, runs::RunService, storage::Storage};
use arr_kernel_api::{
    memory::{
        BinaryIdentity, HardCheckOutcome, HardCheckRequest, ProbeReport, ProbeRequest,
        UnavailableReason, CAP_MEMORY_HARD_CHECK,
    },
    TestOnly, API_REQ,
};
use arrangement_studio::{
    hard_check::{AstGrepProbeView, HostHardCheckModule},
    ipc::commands::apply_feature_setting,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};

type Test = Result<(), Box<dyn std::error::Error>>;

fn sha(bytes: impl AsRef<[u8]>) -> String {
    hex::encode(Sha256::digest(bytes))
}
fn program(dir: &Path) -> PathBuf {
    dir.join(format!("ast-grep{}", std::env::consts::EXE_SUFFIX))
}
fn write_binary(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    fs::write(path, bytes)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755))?;
    }
    Ok(())
}
fn paths(dir: &Path) -> AppPaths {
    AppPaths {
        data_dir: dir.into(),
        db_path: dir.join("test.db"),
        log_dir: dir.join("log"),
        config_dir: dir.join("config"),
        aliases_path: dir.join("aliases"),
        temp_dir: dir.join("tmp"),
        sandbox_work_dir: dir.join("sandbox"),
    }
}
fn request(path: &Path) -> HardCheckRequest {
    HardCheckRequest {
        rule_bytes: b"approved".to_vec(),
        checkout: path.into(),
        changed_paths: vec!["src/test.rs".into()],
        binary: BinaryIdentity::Bundled,
    }
}

#[test]
fn path_discovery_rejects_sg_and_links() -> Test {
    const CHILD: &str = "KORDOX_AST_PATH_FIXTURE";
    if let Some(root) = std::env::var_os(CHILD) {
        let root = PathBuf::from(root);
        let db = Storage::init(&paths(&root))?;
        let module = HostHardCheckModule::new(&root, db);
        assert!(module.discover_identity(TestOnly::new()).is_err());
        let file = program(&root);
        write_binary(&file, b"external")?;
        assert_eq!(module.discover_identity(TestOnly::new()), Ok(file.clone()));
        fs::remove_file(&file)?;
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join("sg"), &file)?;
        #[cfg(windows)]
        if let Err(e) = std::os::windows::fs::symlink_file(root.join("sg.exe"), &file) {
            if e.raw_os_error() == Some(1314) {
                return Ok(());
            }
            return Err(e.into());
        }
        assert!(module.discover_identity(TestOnly::new()).is_err());
        return Ok(());
    }
    let tmp = tempfile::tempdir()?;
    let root = dunce::canonicalize(tmp.path())?;
    write_binary(
        &root.join(format!("sg{}", std::env::consts::EXE_SUFFIX)),
        b"not ast-grep",
    )?;
    let status = std::process::Command::new(std::env::current_exe()?)
        .args(["--exact", "path_discovery_rejects_sg_and_links"])
        .env(CHILD, &root)
        .env("PATH", &root)
        .status()?;
    assert!(status.success());
    Ok(())
}

#[cfg(all(windows, feature = "mod-drivers"))]
#[test]
#[ignore = "requires the reviewed Windows sidecar in src-tauri/binaries"]
fn staged_windows_binary_is_pinned_but_never_started() -> Test {
    let temp = tempfile::tempdir()?;
    let dir = dunce::canonicalize(temp.path())?;
    let binary = program(&dir);
    fs::copy("binaries/ast-grep-x86_64-pc-windows-msvc.exe", &binary)?;
    let pin = env!("KORDOX_AST_GREP_BINARY_SHA256");
    assert_eq!(sha(fs::read(&binary)?), pin);
    let paths = paths(&dir);
    let db = Storage::init(&paths)?;
    let module = HostHardCheckModule::fixture(
        TestOnly::new(),
        &dir,
        db.clone(),
        dir.join("host.exe"),
        pin.into(),
    );
    assert_eq!(
        module.check_identity(TestOnly::new(), BinaryIdentity::Bundled),
        Ok(binary)
    );
    module.attach(
        Arc::new(arr_sandbox::HostSandbox),
        Arc::new(arr_drivers::runner::supervisor::ProcessSupervisor::new()?),
    );
    let kernel = KernelBuilder::new(db)
        .with_module(Arc::new(module))
        .build()?;
    let runner = RunService::new(&paths, |_| {})
        .with_hard_check(&kernel)
        .hard_check_runner()
        .ok_or("missing runner")?;
    assert_eq!(
        runner.probe(ProbeRequest::Bundled),
        ProbeReport::Unavailable(UnavailableReason::SandboxUnsupported)
    );
    assert_eq!(
        runner.run(request(&dir)),
        HardCheckOutcome::Skipped(UnavailableReason::SandboxUnsupported)
    );
    Ok(())
}

#[test]
fn release_lock_and_invalid_build_pins() -> Test {
    let original: Value = serde_json::from_str(include_str!("../sidecars/ast-grep.lock.json"))?;
    let target = "x86_64-pc-windows-msvc";
    for t in [target, "aarch64-apple-darwin", "x86_64-unknown-linux-gnu"] {
        assert_eq!(
            build::binary_pin(&original, t).as_deref(),
            original["assets"][t]["binarySha256"].as_str()
        );
        assert!(build::binary_pin(&original, t).is_some());
    }
    assert!(build::binary_pin(&original, "other").is_none());
    for (key, bad) in [
        ("archiveSha256", json!("bad")),
        ("binarySha256", json!("<pending-online-fetch>")),
        ("binarySha256", json!("F".repeat(64))),
        ("archiveBytes", json!(0)),
        ("archiveBytes", json!(1.1)),
    ] {
        let mut lock = original.clone();
        lock["assets"][target][key] = bad;
        assert!(build::binary_pin(&lock, target).is_none());
    }
    Ok(())
}

#[test]
fn production_registry_and_unsupported_backend_fail_closed() -> Test {
    let root = tempfile::tempdir()?;
    let paths = paths(root.path());
    let db = Storage::init(&paths)?;
    let module = Arc::new(HostHardCheckModule::new(&paths.data_dir, db.clone()));
    let builder = KernelBuilder::new(db);
    #[cfg(feature = "mod-drivers")]
    let builder = builder.with_module(Arc::new(arr_drivers::DriversModule));
    #[cfg(feature = "mod-isolation")]
    let builder = builder.with_module(Arc::new(arr_mod_isolation::IsolationModule));
    #[cfg(feature = "mod-gates")]
    let builder = builder.with_module(Arc::new(arr_mod_gates::GatesModule(
        arr_kernel::sandbox::harvest_gate::with_scan_input,
    )));
    #[cfg(feature = "mod-context")]
    let builder = builder.with_module(Arc::new(arr_mod_context::ContextModule::new(
        &paths.data_dir,
    )));
    #[cfg(feature = "mod-smdp")]
    let builder = builder.with_module(Arc::new(arr_mod_smdp::SmdpModule));
    #[cfg(feature = "mod-contracts")]
    let builder = builder.with_module(Arc::new(arr_mod_contracts::ContractsModule));
    #[cfg(feature = "mod-memory")]
    let builder = builder.with_module(Arc::new(arr_mod_memory::MemoryModule));
    let kernel = builder.with_module(module.clone()).build()?;
    assert!(kernel.disabled_modules().is_empty());
    let manifest = kernel
        .active_modules()
        .find(|m| m.id == "host-hard-check")
        .ok_or("missing module")?;
    assert_eq!(manifest.api, API_REQ);
    assert_eq!(manifest.provides, [CAP_MEMORY_HARD_CHECK]);
    assert!(include_str!("../src/lib.rs").contains("builder.with_module(hard_check.clone())"));
    let runs = RunService::new(&paths, |_| {})
        .with_kernel(&kernel)
        .with_hard_check(&kernel);
    let runner = runs.hard_check_runner().ok_or("missing capability")?;
    #[cfg(windows)]
    {
        assert!(arrangement_studio::host_sandbox().is_none());
        #[cfg(feature = "mod-drivers")]
        module.attach(
            Arc::new(arr_sandbox::HostSandbox),
            Arc::new(arr_drivers::runner::supervisor::ProcessSupervisor::new()?),
        );
    }
    for req in [ProbeRequest::Bundled, ProbeRequest::DiscoverExternal] {
        assert_eq!(
            runner.probe(req),
            ProbeReport::Unavailable(UnavailableReason::SandboxUnsupported)
        );
    }
    let view = AstGrepProbeView::probe(runner.as_ref());
    assert!(!view.bundled.ok && view.external.is_empty());
    assert_eq!(
        runner.run(request(root.path())),
        HardCheckOutcome::Skipped(UnavailableReason::SandboxUnsupported)
    );
    assert!(!root.path().join("hard-check").exists());
    Ok(())
}

#[tokio::test]
async fn confirmed_external_is_copied_then_rechecked_and_falls_back_with_chained_audit() -> Test {
    let temp = tempfile::tempdir()?;
    let root = dunce::canonicalize(temp.path())?;
    let paths = paths(&root);
    let db = Storage::init(&paths)?;
    let user = root.join("user");
    fs::create_dir(&user)?;
    let external = program(&user);
    let private = program(&root);
    write_binary(&external, b"external")?;
    write_binary(&private, b"private")?;
    let confirmed = json!({"v":1,"source":"external","path":external,"version":"0.51.4","sha256":sha("external"),"confirmedAt":123});
    let settings = apply_feature_setting(&db, "memory.astGrep".into(), confirmed).await?;
    let module = HostHardCheckModule::fixture(
        TestOnly::new(),
        &root,
        db.clone(),
        root.join("host"),
        sha("private"),
    );
    tokio::task::spawn_blocking(move || {
        let selection = BinaryIdentity::External {
            path: external.clone(),
            sha256: sha("external"),
            version: "0.51.4".into(),
            confirmed_at: 123,
        };
        let copy = module
            .check_identity(TestOnly::new(), selection.clone())
            .expect("valid selection");
        assert_eq!(copy, program(&root.join("bin-cache").join(sha("external"))));
        assert!(copy.metadata()?.permissions().readonly());
        write_binary(&external, b"replaced")?;
        assert_eq!(fs::read(&copy)?, b"external");
        assert_eq!(
            module.check_identity(TestOnly::new(), selection),
            Ok(private.clone())
        );
        write_binary(&private, b"tampered")?;
        assert_eq!(
            module.check_identity(TestOnly::new(), BinaryIdentity::Bundled),
            Err(UnavailableReason::IntegrityFailed)
        );
        Ok::<_, std::io::Error>(())
    })
    .await??;
    assert_eq!(db.settings_get().await?.features, settings);
    let conn = rusqlite::Connection::open(&paths.db_path)?;
    let actions = conn
        .prepare("SELECT action FROM approval_audit WHERE action LIKE '%ast_grep%' ORDER BY seq")?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    assert_eq!(
        actions,
        [
            "settings.ast_grep_source",
            "memory.ast_grep.external_changed",
            "memory.ast_grep.integrity_failed"
        ]
    );
    assert!(db
        .verify_approval_audit_chain()
        .await?
        .first_broken_seq
        .is_none());
    Ok(())
}

#[cfg(feature = "mod-drivers")]
#[tokio::test]
async fn native_fixture_runs_only_when_host_enforces_the_full_policy() -> Test {
    let temp = tempfile::tempdir()?;
    let dir = dunce::canonicalize(temp.path())?;
    let path = program(&dir);
    let result = std::process::Command::new("rustc")
        .arg("--edition=2021")
        .arg("tests/fixtures/v12_m4_hard_check/ast_grep.rs")
        .arg("-o")
        .arg(&path)
        .status()?;
    assert!(result.success());
    let tree = dir.join("verifier-worktrees/project/check/tree");
    fs::create_dir_all(tree.join("src"))?;
    let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
    let outside = dir.join("outside");
    let data = format!("{}\n{}", outside.display(), listener.local_addr()?);
    fs::write(tree.join("src/test.rs"), &data)?;
    fs::write(&outside, "outside")?;
    fs::write(dir.join("neighbor.txt"), "neighbor")?;
    let paths = paths(&dir);
    let db = Storage::init(&paths)?;
    let module = HostHardCheckModule::fixture(
        TestOnly::new(),
        &dir,
        db.clone(),
        dir.join("host"),
        sha(fs::read(&path)?),
    );
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    let host = {
        let me = std::env::current_exe()?;
        let bin = me.parent().and_then(Path::parent).ok_or("bin")?;
        let carrier = if cfg!(target_os = "macos") {
            "kordox-seatbelt"
        } else {
            "kordox-sandbox-exec"
        };
        arr_sandbox::HostSandbox::new(bin.join(carrier).canonicalize()?)
    };
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let host = arr_sandbox::HostSandbox;
    module.attach(
        Arc::new(host),
        Arc::new(arr_drivers::runner::supervisor::ProcessSupervisor::new()?),
    );
    let kernel = KernelBuilder::new(db)
        .with_module(Arc::new(module))
        .build()?;
    let runner = RunService::new(&paths, |_| {})
        .with_hard_check(&kernel)
        .hard_check_runner()
        .ok_or("missing capability")?;
    let req = request(&tree);
    let (probe, run) =
        tokio::task::spawn_blocking(move || (runner.probe(ProbeRequest::Bundled), runner.run(req)))
            .await?;
    if cfg!(windows) {
        assert_eq!(
            probe,
            ProbeReport::Unavailable(UnavailableReason::SandboxUnsupported)
        );
        assert_eq!(
            run,
            HardCheckOutcome::Skipped(UnavailableReason::SandboxUnsupported)
        );
    } else {
        assert!(matches!(probe, ProbeReport::Available { .. }));
        let HardCheckOutcome::Failed { matches, excerpt } = run else {
            panic!("sandbox assertions or argv failed: {run:?}")
        };
        assert_eq!(matches, 1);
        assert_eq!(
            serde_json::from_str::<Value>(&excerpt)?,
            json!([{"path":"src/test.rs","line":4}])
        );
        assert_eq!(fs::read_dir(dir.join("hard-check"))?.count(), 0);
    }
    assert_eq!(fs::read_to_string(outside)?, "outside");
    assert_eq!(fs::read_to_string(tree.join("src/test.rs"))?, data);
    Ok(())
}
