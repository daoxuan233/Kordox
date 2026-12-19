#[path = "../src/runner/supervisor/cmd_shim.rs"]
mod cmd_shim;

use arr_drivers::runner::supervisor::{launch_validation_counts, ProcessSupervisor, SpawnSpec};
use arr_kernel_api::ErrorCode;
use arr_types::execution::{EnvPlan, LaunchKind, LaunchPlan, ProgramKind};
use cmd_shim::{launch_route, shim_reads, LaunchPins, LaunchRoute, ShimRefusal};
use serde_json::{json, Value};
use std::{
    fs, io,
    path::{Path, PathBuf},
    time::{Duration, UNIX_EPOCH},
};
use tempfile::{tempdir_in, TempDir};

// Generated on Windows with npm 11.16.0 (cmd-shim 8.0.0) and pnpm 10.33.0
// (local file dependency, extend-node-path=false), with line endings normalized.
const NPM: &str = include_str!("fixtures/cmd_shim/npm.cmd");
const PNPM: &str = include_str!("fixtures/cmd_shim/pnpm.cmd");
const ESCAPE: &str = include_str!("fixtures/cmd_shim/escape.cmd");
const NONSTANDARD: &str = include_str!("fixtures/cmd_shim/nonstandard.cmd");
const NPM_TARGET: &str = r"..\npm-golden\bin\cli.js";
const PNPM_TARGET: &str =
    r"..\.pnpm\pnpm-golden@file+..+pnpm-golden\node_modules\pnpm-golden\bin\cli.cjs";
const BIN: &str = "install/node_modules/.bin";
const NPM_SCRIPT: &str = "install/node_modules/npm-golden/bin/cli.js";
const PNPM_SCRIPT: &str =
    "install/node_modules/.pnpm/pnpm-golden@file+..+pnpm-golden/node_modules/pnpm-golden/bin/cli.cjs";
const ESCAPE_SCRIPT: &str = "node_modules/escape-golden/bin/cli.js";
const ECHO_BATCH: &str = "@echo off\r\necho fallback:%~1\r\n";

type TestResult = Result<(), Box<dyn std::error::Error>>;

// Parser tests include their own module; only real spawns share these counters.
static VALIDATION_COUNTS_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn plan(program: &Path, kind: ProgramKind) -> LaunchPlan {
    cmd_shim::plan(program, kind, None).0
}

fn plan_with_node(
    program: &Path,
    kind: ProgramKind,
    find_node: impl FnOnce() -> Option<PathBuf>,
) -> LaunchPlan {
    cmd_shim::plan_with_node(program, kind, None, find_node)
        .expect("expected a safe fixture")
        .0
}

fn assert_unsafe(program: &Path) {
    assert!(matches!(
        cmd_shim::plan_with_node(program, ProgramKind::Cmd, None, || None),
        Err(ShimRefusal::UnsafePath(_))
    ));
}

fn test_root() -> io::Result<TempDir> {
    // A sandbox can grant write access to %TEMP% without granting read
    // handles on its profile ancestors. Use Cargo's integration-test area
    // so ordinary fixtures exercise the full production pinning checks.
    let base = Path::new(env!("CARGO_TARGET_TMPDIR"));
    fs::create_dir_all(base)?;
    tempdir_in(dunce::canonicalize(base)?)
}

fn put(root: &Path, name: &str, data: impl AsRef<[u8]>) -> io::Result<PathBuf> {
    let path = root.join(name);
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    fs::write(&path, data)?;
    Ok(path)
}

fn shim_root() -> io::Result<TempDir> {
    let root = test_root()?;
    put(root.path(), &format!("{BIN}/node.exe"), [])?;
    Ok(root)
}

fn write_shim(root: &TempDir, name: &str, contents: impl AsRef<[u8]>) -> io::Result<PathBuf> {
    put(root.path(), &format!("{BIN}/{name}"), contents)
}

fn assert_golden(name: &str, text: &str, expected: &str, script_file: &str) -> TestResult {
    let root = shim_root()?;
    put(root.path(), script_file, [])?;
    let shim = write_shim(&root, name, text)?;
    let result = cmd_shim::plan_with_node(&shim, ProgramKind::Cmd, None, || None);
    let mut actual = match &result {
        Ok((plan, _)) => json!({ "kind": plan.kind() }),
        Err(ShimRefusal::UnsafePath(_)) => json!({ "refusal": "unsafe_path" }),
        Err(ShimRefusal::UnsupportedFormat) => return Err("unmapped format refusal".into()),
    };
    if let Ok((LaunchPlan::NodeScript { node, script }, _)) = result {
        let base = dunce::canonicalize(root.path())?;
        for (key, path) in [("node", node), ("script", script)] {
            assert!(path.is_absolute());
            #[cfg(windows)]
            assert!(
                !path.as_os_str().as_encoded_bytes().starts_with(b"\\\\?\\"),
                "{key} retained a verbatim prefix: {path:?}"
            );
            let relative = path
                .strip_prefix(&base)?
                .to_string_lossy()
                .replace('\\', "/");
            actual[key] = json!(relative);
        }
    }
    assert_eq!(actual, serde_json::from_str::<Value>(expected)?);
    Ok(())
}

#[test]
fn npm_golden() -> TestResult {
    assert_golden(
        "npm.cmd",
        NPM,
        include_str!("fixtures/cmd_shim/npm.expected.json"),
        NPM_SCRIPT,
    )
}

#[test]
fn pnpm_golden() -> TestResult {
    assert_golden(
        "pnpm.cmd",
        PNPM,
        include_str!("fixtures/cmd_shim/pnpm.expected.json"),
        PNPM_SCRIPT,
    )
}

#[cfg(windows)]
#[tokio::test]
async fn rejects_a_change_to_the_verbatim_prefix() -> TestResult {
    let _serial = VALIDATION_COUNTS_LOCK.lock().await;
    let root = test_root()?;
    // Only the leaf crosses MAX_PATH, so no ancestor or test facade can
    // reject this on behalf of the production leaf check.
    let dir = root.path().join("a".repeat(90));
    let short = put(&dir, "short.cmd", NPM)?;
    let shim = put(&dir, &format!("{}.cmd", "b".repeat(180)), NPM)?;
    assert_eq!(dunce::canonicalize(&dir)?, dir);
    cmd_shim::pinned_local(&short, &mut LaunchPins::default())?;
    assert!(dunce::canonicalize(&shim)?
        .as_os_str()
        .as_encoded_bytes()
        .starts_with(b"\\\\?\\"));
    assert_eq!(
        cmd_shim::pinned_local(&shim, &mut LaunchPins::default())
            .unwrap_err()
            .kind(),
        io::ErrorKind::InvalidData
    );
    assert_spawn_unsafe(
        &ProcessSupervisor::new()?,
        spawn_spec(&shim, root.path()),
        0,
    )
    .await;
    Ok(())
}

#[test]
fn nonstandard_golden() -> TestResult {
    assert_golden(
        "nonstandard.cmd",
        NONSTANDARD,
        include_str!("fixtures/cmd_shim/nonstandard.expected.json"),
        NPM_SCRIPT,
    )
}

#[test]
fn escape_golden() -> TestResult {
    assert_golden(
        "escape.cmd",
        ESCAPE,
        include_str!("fixtures/cmd_shim/escape.expected.json"),
        ESCAPE_SCRIPT,
    )
}

#[test]
fn accepts_crlf_and_an_mjs_script_under_the_shim_directory() -> TestResult {
    let root = shim_root()?;
    let text = NPM.replace(NPM_TARGET, r"node_modules\fixture\main.mjs");
    let text = format!("{}\r\n", text.lines().collect::<Vec<_>>().join("\r\n"));
    let script = put(
        root.path(),
        &format!("{BIN}/node_modules/fixture/main.mjs"),
        [],
    )?;
    let shim = write_shim(&root, "fixture.cmd", text)?;
    assert!(matches!(
        plan(&shim, ProgramKind::Cmd),
        LaunchPlan::NodeScript { script: found, .. } if found == dunce::canonicalize(script)?
    ));
    Ok(())
}

#[test]
fn npm_call_alone_cannot_mask_changes_to_the_template() -> TestResult {
    let root = shim_root()?;
    put(root.path(), NPM_SCRIPT, [])?;
    let npm = NPM.replace("\r\n", "\n");
    let call = npm.lines().last().ok_or("missing npm invocation")?;
    let variants = [
        format!("{call}\n"),
        npm.replace("GOTO start", "GOTO find_dp0"),
        npm.replace("SET dp0=%~dp0", "SET dp0=%CD%"),
        npm.replace("IF EXIST", "IF NOT EXIST"),
        npm.replace(r#"  SET "_prog=node""#, r#"  SET "_prog=different""#),
        npm.replace("  SET PATHEXT=%PATHEXT:;.JS;=;%\n", ""),
        npm.replace("CALL :find_dp0\n", "CALL :find_dp0\nECHO extra\n"),
        format!("{npm}{call}\n"),
        format!("{npm}ECHO extra\n"),
    ];
    for (index, variant) in variants.into_iter().enumerate() {
        assert_ne!(variant, npm);
        assert!(variant.lines().any(|line| line == call));
        let shim = write_shim(&root, &format!("variant-{index}.cmd"), variant)?;
        assert_eq!(
            plan(&shim, ProgramKind::Cmd),
            LaunchPlan::BatchFallback,
            "variant {index}"
        );
    }
    Ok(())
}

#[test]
fn pnpm_requires_the_same_target_in_both_unmodified_branches() -> TestResult {
    let root = shim_root()?;
    put(root.path(), PNPM_SCRIPT, [])?;
    put(root.path(), NPM_SCRIPT, [])?;
    let variants = [
        PNPM.replacen(PNPM_TARGET, NPM_TARGET, 1),
        PNPM.replace("@SETLOCAL", "@SETLOCAL\n@SET \"NODE_PATH=other\""),
        PNPM.replace("  node  ", "  node --no-warnings "),
        PNPM.replace("  @SET PATHEXT=", "  @SET EXTRA="),
    ];
    for (index, variant) in variants.into_iter().enumerate() {
        assert_ne!(variant, PNPM);
        let shim = write_shim(&root, &format!("variant-{index}.cmd"), variant)?;
        assert_eq!(
            plan(&shim, ProgramKind::Cmd),
            LaunchPlan::BatchFallback,
            "variant {index}"
        );
    }
    Ok(())
}

#[test]
fn rejects_traversal_and_nonliteral_or_nonlocal_targets() -> TestResult {
    let root = shim_root()?;
    put(root.path(), NPM_SCRIPT, [])?;
    let leading = write_shim(
        &root,
        "leading.cmd",
        NPM.replace(NPM_TARGET, r"..\..\node_modules\npm-golden\bin\cli.js"),
    )?;
    assert_unsafe(&leading);
    for target in [
        r"..\npm-golden\..\npm-golden\bin\cli.js",
        r"..\npm-golden\bin\cli.js:stream",
        r"..\npm-golden\bin\%NAME%.js",
        r"..\npm-golden\bin\NUL.js",
        r"\node_modules\fixture\cli.js",
        r"C:\node_modules\fixture\cli.js",
        r"\\host\share\node_modules\fixture\cli.js",
        r"\\?\C:\node_modules\fixture\cli.js",
        r"\\.\node_modules\fixture\cli.js",
    ] {
        let shim = write_shim(&root, "nonlocal.cmd", NPM.replace(NPM_TARGET, target))?;
        assert_unsafe(&shim);
    }
    Ok(())
}

#[test]
fn requires_a_regular_file_and_a_node_modules_component() -> TestResult {
    let root = test_root()?;
    let node = dunce::canonicalize(put(root.path(), "install/bin/node.exe", [])?)?;
    put(root.path(), "install/bin/node_modules_backup/cli.js", [])?;
    let shim = put(
        root.path(),
        "install/bin/backup.cmd",
        NPM.replace(NPM_TARGET, r"node_modules_backup\cli.js"),
    )?;
    assert_unsafe(&shim);

    let shim = put(
        root.path(),
        "install/bin/missing.cmd",
        NPM.replace(NPM_TARGET, r"node_modules\cli.js"),
    )?;
    let target = root.path().join("install/bin/node_modules/cli.js");
    assert_unsafe(&shim);
    fs::create_dir_all(&target)?;
    assert_unsafe(&shim);
    fs::remove_dir(&target)?;
    fs::write(&target, [])?;
    assert_eq!(
        plan(&shim, ProgramKind::Cmd),
        LaunchPlan::NodeScript {
            node,
            script: dunce::canonicalize(&target)?
        }
    );
    Ok(())
}

#[test]
fn only_node_modules_dot_bin_can_resolve_one_parent_hop() -> TestResult {
    let root = test_root()?;
    put(root.path(), NPM_SCRIPT, [])?;
    for (dir, target) in [
        ("install/bin", r"..\node_modules\npm-golden\bin\cli.js"),
        ("install/.bin", r"..\node_modules\npm-golden\bin\cli.js"),
        ("install/node_modules/bin", NPM_TARGET),
    ] {
        put(root.path(), &format!("{dir}/node.exe"), [])?;
        let shim = put(
            root.path(),
            &format!("{dir}/fixture.cmd"),
            NPM.replace(NPM_TARGET, target),
        )?;
        assert_unsafe(&shim);
    }
    Ok(())
}

#[cfg(windows)]
fn link_dir(target: &Path, link: &Path) -> io::Result<()> {
    use std::os::windows::fs::symlink_dir;

    const ERROR_PRIVILEGE_NOT_HELD: i32 = 1314;
    match symlink_dir(target, link) {
        Err(err) if err.raw_os_error() == Some(ERROR_PRIVILEGE_NOT_HELD) => junction(target, link),
        result => result,
    }
}

#[cfg(windows)]
fn junction(target: &Path, link: &Path) -> io::Result<()> {
    use std::{os::windows::process::CommandExt, process::Command};

    // Pass paths through quoted variables so cmd's command line stays fixed.
    let output = Command::new("cmd.exe")
        .args(["/d", "/v:off", "/c"])
        .raw_arg(r#"mklink /J "%ARR_TEST_LINK%" "%ARR_TEST_TARGET%""#)
        .env("ARR_TEST_LINK", link)
        .env("ARR_TEST_TARGET", dunce::canonicalize(target)?)
        .output()?;
    if !output.status.success() {
        return Err(io::Error::other(format!(
            "mklink /J failed for {link:?} ({}): {}{}",
            output.status,
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        )));
    }
    Ok(())
}

#[cfg(any(unix, windows))]
#[test]
fn cached_targets_reject_links_inside_and_outside_the_boundary() -> TestResult {
    #[cfg(windows)]
    use std::fs::remove_dir as unlink_dir;
    #[cfg(unix)]
    use std::fs::remove_file as unlink_dir;

    let root = shim_root()?;
    let script = dunce::canonicalize(put(root.path(), NPM_SCRIPT, [])?)?;
    let modules = root.path().join("install").join("node_modules");
    let installed = modules.join("npm-golden");
    let link = modules.join("linked");
    fs::rename(&installed, &link)?;

    let shim = write_shim(
        &root,
        "linked.cmd",
        NPM.replace(NPM_TARGET, r"..\linked\bin\cli.js"),
    )?;
    let reads = shim_reads();
    assert_eq!(plan(&shim, ProgramKind::Cmd).kind(), LaunchKind::NodeScript);

    fs::rename(&link, &installed)?;
    link_dir(&installed, &link)?;
    assert_eq!(dunce::canonicalize(link.join("bin/cli.js"))?, script);
    assert_unsafe(&shim);
    unlink_dir(&link)?;

    #[cfg(windows)]
    {
        junction(&installed, &link)?;
        assert_unsafe(&shim);
        unlink_dir(&link)?;
    }

    let outside = root.path().join("outside");
    fs::create_dir(&outside)?;
    let back_link = outside.join("bin");
    link_dir(&installed.join("bin"), &back_link)?;
    link_dir(&outside, &link)?;
    assert_eq!(dunce::canonicalize(link.join("bin/cli.js"))?, script);
    assert_unsafe(&shim);
    assert_eq!(shim_reads(), reads + 1);
    unlink_dir(&link)?;
    unlink_dir(&back_link)?;
    Ok(())
}

#[cfg(any(unix, windows))]
#[test]
fn linked_shim_and_node_candidates_have_no_launch_plan() -> TestResult {
    #[cfg(windows)]
    use std::fs::remove_dir as unlink_dir;
    #[cfg(unix)]
    use std::fs::remove_file as unlink_dir;

    let root = shim_root()?;
    put(root.path(), NPM_SCRIPT, [])?;
    let shim = write_shim(&root, "npm.cmd", NPM)?;
    let linked_bin = root.path().join("linked-bin");
    link_dir(&root.path().join(BIN), &linked_bin)?;
    let requested = linked_bin.join("npm.cmd");
    assert_unsafe(&requested);
    #[cfg(windows)]
    {
        let (resolved, kind) = arr_drivers::runner::supervisor::which_program(&requested)
            .ok_or("the shared resolver did not find the linked shim")?;
        assert_eq!(resolved, dunce::canonicalize(&shim)?);
        assert!(matches!(
            cmd_shim::plan_with_node(&resolved, kind, Some(&requested), || None),
            Err(ShimRefusal::UnsafePath(_))
        ));
    }
    unlink_dir(&linked_bin)?;

    let host = put(root.path(), "host/node.exe", [])?;
    let adjacent = root.path().join(BIN).join("node.exe");
    fs::remove_file(&adjacent)?;
    let host_dir = root.path().join("host");
    link_dir(&host_dir, &adjacent)?;
    assert!(matches!(
        cmd_shim::plan_with_node(&shim, ProgramKind::Cmd, None, || Some(host)),
        Err(ShimRefusal::UnsafePath(_))
    ));
    unlink_dir(&adjacent)?;

    let linked_host = root.path().join("linked-host");
    link_dir(&host_dir, &linked_host)?;
    assert!(matches!(
        cmd_shim::plan_with_node(&shim, ProgramKind::Cmd, None, || Some(
            linked_host.join("node.exe")
        )),
        Err(ShimRefusal::UnsafePath(_))
    ));
    unlink_dir(&linked_host)?;
    Ok(())
}

#[test]
fn rejects_nul_and_non_utf8_text() -> TestResult {
    let root = shim_root()?;
    put(root.path(), NPM_SCRIPT, [])?;
    for byte in [0, 0xff] {
        let mut text = NPM.as_bytes().to_vec();
        let target = NPM.find(NPM_TARGET).ok_or("missing npm target")?;
        text.insert(target, byte);
        let shim = write_shim(&root, &format!("byte-{byte}.cmd"), text)?;
        assert_eq!(plan(&shim, ProgramKind::Cmd), LaunchPlan::BatchFallback);
    }
    Ok(())
}

#[test]
fn never_reads_a_shim_above_64_kib() -> TestResult {
    let root = shim_root()?;
    let reads = shim_reads();
    let at_limit = write_shim(&root, "limit.cmd", vec![b'a'; 64 * 1024])?;
    assert_eq!(plan(&at_limit, ProgramKind::Cmd), LaunchPlan::BatchFallback);
    assert_eq!(shim_reads(), reads + 1);
    let too_large = write_shim(&root, "oversize.cmd", vec![b'a'; 64 * 1024 + 1])?;
    assert_eq!(
        plan(&too_large, ProgramKind::Cmd),
        LaunchPlan::BatchFallback
    );
    assert_eq!(shim_reads(), reads + 1);
    Ok(())
}

#[test]
fn node_resolution_prefers_adjacent_then_path_and_rejects_missing_or_batch_node() -> TestResult {
    let root = shim_root()?;
    let script = dunce::canonicalize(put(root.path(), NPM_SCRIPT, [])?)?;
    let shim = write_shim(&root, "node-lookup.cmd", NPM)?;
    let adjacent = root.path().join(BIN).join("node.exe");
    let host = put(root.path(), "host/node.exe", [])?;
    let batch = put(root.path(), "host/node.cmd", [])?;
    let (result, pins) =
        cmd_shim::plan_with_node(&shim, ProgramKind::Cmd, None, || Some(host.clone()))
            .expect("both node candidates are regular executables");
    assert_eq!(
        result,
        LaunchPlan::NodeScript {
            node: dunce::canonicalize(&adjacent)?,
            script: script.clone()
        }
    );
    // The shim, script and both executables must stay pinned.
    let files = pins
        .iter()
        .filter(|file| file.metadata().unwrap().is_file());
    assert_eq!(files.count(), 4);
    drop(pins);
    assert!(matches!(
        cmd_shim::plan_with_node(&shim, ProgramKind::Cmd, None, || Some(batch.clone())),
        Err(ShimRefusal::UnsafePath(_))
    ));

    fs::remove_file(&adjacent)?;
    fs::create_dir(&adjacent)?;
    assert_eq!(
        plan_with_node(&shim, ProgramKind::Cmd, || Some(host.clone())),
        LaunchPlan::NodeScript {
            node: dunce::canonicalize(&host)?,
            script
        }
    );
    fs::remove_dir(&adjacent)?;
    assert_unsafe(&shim);
    assert!(matches!(
        cmd_shim::plan_with_node(&shim, ProgramKind::Cmd, None, || Some(batch)),
        Err(ShimRefusal::UnsafePath(_))
    ));
    Ok(())
}

#[test]
fn launch_pins_reuse_the_same_ancestor_chain() -> TestResult {
    let root = test_root()?;
    let first = put(root.path(), "Shared/Parent/first.js", [])?;
    let second = put(root.path(), "Shared/Parent/second.js", [])?;
    let mut pins = LaunchPins::default();
    for _ in 0..16 {
        for path in [&first, &second] {
            let _ = cmd_shim::pinned_local(path, &mut pins)?;
        }
    }
    // The leaf handles were returned separately, not stored in pins.
    assert_eq!(pins.into_vec().len(), first.ancestors().skip(1).count());
    Ok(())
}

#[test]
fn launch_pins_check_case_distinct_directories_separately() -> TestResult {
    let root = test_root()?;
    let first = put(root.path(), "Dir/first.js", [])?;
    let second = put(root.path(), "dir/second.js", [])?;
    let mut pins = LaunchPins::default();
    if cfg!(target_os = "macos") && dunce::canonicalize(&second)? != second {
        // Case-insensitive APFS folds "dir" to "Dir", which Unix same_path rejects fail-closed.
        let _ = cmd_shim::pinned_local(&first, &mut pins)?;
        assert_eq!(
            cmd_shim::pinned_local(&second, &mut pins)
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidData
        );
        return Ok(());
    }
    for path in [&first, &second, &first, &second] {
        let _ = cmd_shim::pinned_local(path, &mut pins)?;
    }
    // Even on case-insensitive volumes each spelling needs its own initial
    // no-follow open. Only the ancestors through the temp root are shared.
    assert_eq!(pins.into_vec().len(), root.path().ancestors().count() + 2);
    Ok(())
}

#[test]
fn cache_keys_use_path_mtime_and_length_and_cache_negative_parses() -> TestResult {
    let root = shim_root()?;
    put(root.path(), NPM_SCRIPT, [])?;
    let shim = write_shim(&root, "cache.cmd", NPM)?;
    let other = write_shim(&root, "other.cmd", NPM)?;
    let before = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
    let after = before + Duration::from_secs(120);
    let store = |path: &Path, text: &str, stamp| -> io::Result<()> {
        fs::write(path, text)?;
        fs::OpenOptions::new()
            .write(true)
            .open(path)?
            .set_modified(stamp)
    };
    let altered = NPM.replace("@ECHO off", "@ECHO bad");
    assert_eq!(altered.len(), NPM.len());
    store(&shim, NPM, before)?;
    store(&other, &altered, before)?;

    let reads = shim_reads();
    assert_eq!(plan(&shim, ProgramKind::Cmd).kind(), LaunchKind::NodeScript);
    assert_eq!(plan(&shim, ProgramKind::Cmd).kind(), LaunchKind::NodeScript);
    assert_eq!(shim_reads(), reads + 1);
    assert_eq!(plan(&other, ProgramKind::Cmd), LaunchPlan::BatchFallback);
    assert_eq!(shim_reads(), reads + 2);

    store(&shim, &altered, after)?;
    assert_eq!(plan(&shim, ProgramKind::Cmd), LaunchPlan::BatchFallback);
    assert_eq!(plan(&shim, ProgramKind::Cmd), LaunchPlan::BatchFallback);
    assert_eq!(shim_reads(), reads + 3);

    // The same mtime but a different len must miss the negative cache entry.
    let longer = NPM.replace(NPM_TARGET, r"..\npm-golden\bin\longer.js");
    assert_ne!(longer.len(), altered.len());
    put(
        root.path(),
        "install/node_modules/npm-golden/bin/longer.js",
        [],
    )?;
    store(&shim, &longer, after)?;
    assert_eq!(plan(&shim, ProgramKind::Cmd).kind(), LaunchKind::NodeScript);
    assert_eq!(shim_reads(), reads + 4);
    Ok(())
}

#[cfg(any(unix, windows))]
#[test]
fn cache_misses_on_changed_creation_time_or_replaced_unix_inode() -> TestResult {
    let root = shim_root()?;
    put(root.path(), NPM_SCRIPT, [])?;
    let shim = write_shim(&root, "cache-identity.cmd", NPM)?;
    let stamp = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
    let writable = |path: &Path| fs::OpenOptions::new().write(true).open(path);
    writable(&shim)?.set_modified(stamp)?;
    let reads = shim_reads();
    assert_eq!(plan(&shim, ProgramKind::Cmd).kind(), LaunchKind::NodeScript);

    let altered = NPM.replace("@ECHO off", "@ECHO bad");
    assert_eq!(altered.len(), NPM.len());
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileTimesExt;

        // Deliberately change creation time. This is not a content check for
        // an in-place edit restoring *all* stamped fields.
        assert_ne!(fs::metadata(&shim)?.created()?, stamp);
        fs::write(&shim, altered)?;
        writable(&shim)?.set_times(fs::FileTimes::new().set_modified(stamp).set_created(stamp))?;
    }
    #[cfg(unix)]
    {
        let replacement = write_shim(&root, "replacement.cmd", altered)?;
        writable(&replacement)?.set_modified(stamp)?;
        fs::rename(replacement, &shim)?;
    }
    assert_eq!(plan(&shim, ProgramKind::Cmd), LaunchPlan::BatchFallback);
    assert_eq!(plan(&shim, ProgramKind::Cmd), LaunchPlan::BatchFallback);
    assert_eq!(shim_reads(), reads + 2);
    Ok(())
}

#[test]
fn launch_route_keeps_verifiers_separate_from_batch_drivers() {
    for kind in [ProgramKind::Cmd, ProgramKind::Bat] {
        assert_eq!(launch_route(true, kind), Err(ErrorCode::ConfigInvalid));
        assert_eq!(launch_route(false, kind), Ok(LaunchRoute::DriverBatch));
    }
    let other_verifier_route = if cfg!(windows) {
        Err(ErrorCode::ConfigInvalid)
    } else {
        Ok(LaunchRoute::VerifierDirect)
    };
    assert_eq!(launch_route(true, ProgramKind::Other), other_verifier_route);
    assert_eq!(
        launch_route(true, ProgramKind::Exe),
        Ok(LaunchRoute::VerifierDirect)
    );
    for kind in [ProgramKind::Exe, ProgramKind::Other] {
        assert_eq!(launch_route(false, kind), Ok(LaunchRoute::DriverDirect));
    }
}

#[test]
fn only_cmd_kind_can_be_unwrapped() -> TestResult {
    let root = shim_root()?;
    put(root.path(), NPM_SCRIPT, [])?;
    let shim = write_shim(&root, "driver.cmd", NPM)?;
    let reads = shim_reads();
    assert_eq!(plan(&shim, ProgramKind::Exe).kind(), LaunchKind::Direct);
    assert_eq!(plan(&shim, ProgramKind::Other), LaunchPlan::Direct);
    assert_eq!(plan(&shim, ProgramKind::Bat), LaunchPlan::BatchFallback);
    assert_eq!(shim_reads(), reads);
    assert_eq!(plan(&shim, ProgramKind::Cmd).kind(), LaunchKind::NodeScript);
    assert_eq!(shim_reads(), reads + 1);
    Ok(())
}

fn spawn_spec(program: &Path, cwd: &Path) -> SpawnSpec {
    let mut spec = SpawnSpec::new(
        program.to_owned(),
        cwd.to_owned(),
        EnvPlan {
            inherit: true,
            remove: vec![],
            set: Default::default(),
        },
    );
    spec.timeout = Duration::from_secs(15);
    spec
}

// Isolate script checks from any unsafe entries in the host's PATH.
fn adjacent_spec(program: &Path, cwd: &Path) -> SpawnSpec {
    let mut spec = spawn_spec(program, cwd);
    spec.env.inherit = false;
    spec
}

fn validation_delta((plans, batch_calls): (usize, usize)) -> (usize, usize) {
    let (now_plans, now_batch_calls) = launch_validation_counts();
    (
        now_plans.wrapping_sub(plans),
        now_batch_calls.wrapping_sub(batch_calls),
    )
}

async fn assert_spawn_unsafe(supervisor: &ProcessSupervisor, spec: SpawnSpec, plans: usize) {
    let before = launch_validation_counts();
    assert_eq!(
        supervisor.spawn(spec).await.unwrap_err().code,
        ErrorCode::UnsafeArgument
    );
    assert_eq!(validation_delta(before), (plans, 0));
}

async fn assert_verifier_rejects_batch(
    supervisor: &ProcessSupervisor,
    path: &Path,
    cwd: &Path,
) -> TestResult {
    let mut spec = spawn_spec(path, cwd);
    spec.verify_direct = true;
    let calls = launch_validation_counts();
    assert_eq!(
        supervisor.spawn(spec).await.unwrap_err().code,
        ErrorCode::ConfigInvalid
    );
    assert_eq!(validation_delta(calls), (0, 0));
    Ok(())
}

#[tokio::test]
async fn verifier_rejects_explicit_parent_hops_before_lookup() -> TestResult {
    let _serial = VALIDATION_COUNTS_LOCK.lock().await;
    let root = test_root()?;
    let supervisor = ProcessSupervisor::new()?;
    for path in ["dir/../verify.cmd", "dir/../verify.bat"] {
        assert_verifier_rejects_batch(&supervisor, Path::new(path), root.path()).await?;
    }
    Ok(())
}

#[cfg(unix)]
fn link_dir(target: &Path, link: &Path) -> io::Result<()> {
    std::os::unix::fs::symlink(target, link)
}

fn linked_file(target: &Path, link: &Path) -> io::Result<PathBuf> {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link)?;
    #[cfg(windows)]
    match std::os::windows::fs::symlink_file(target, link) {
        Err(err) if err.raw_os_error() == Some(1314) => {
            let directory = link.with_extension("junction");
            junction(target.parent().unwrap(), &directory)?;
            return Ok(directory.join(target.file_name().unwrap()));
        }
        other => other?,
    }
    Ok(link.to_owned())
}

// Keep the exact candidate name even without symlink privileges on Windows.
fn link_node(target: &Path, link: &Path) -> io::Result<()> {
    #[cfg(windows)]
    match std::os::windows::fs::symlink_file(target, link) {
        Err(err) if err.raw_os_error() == Some(1314) => junction(target.parent().unwrap(), link),
        other => other,
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link)
}

#[tokio::test]
async fn spawn_checks_ancestors_before_reporting_a_missing_program() -> TestResult {
    let _serial = VALIDATION_COUNTS_LOCK.lock().await;
    let root = test_root()?;
    let plain = root.path().join("plain");
    let linked = root.path().join("linked");
    fs::create_dir_all(plain.join("empty"))?;
    #[cfg(windows)]
    junction(&plain, &linked)?;
    #[cfg(unix)]
    link_dir(&plain, &linked)?;

    let supervisor = ProcessSupervisor::new()?;
    for name in ["empty/tool", "missing/tool.exe"] {
        let spec = spawn_spec(&plain.join(name), root.path());
        assert_eq!(
            supervisor.spawn(spec).await.unwrap_err().code,
            ErrorCode::ExecutableNotFound
        );
        assert_spawn_unsafe(&supervisor, spawn_spec(&linked.join(name), root.path()), 0).await;
    }
    Ok(())
}

#[tokio::test]
async fn unsupported_script_extensions_do_not_bypass_target_checks() -> TestResult {
    let _serial = VALIDATION_COUNTS_LOCK.lock().await;
    let supervisor = ProcessSupervisor::new()?;
    for (text, target) in [(NPM, NPM_TARGET), (PNPM, PNPM_TARGET)] {
        let root = shim_root()?;
        let modules = root.path().join("install/node_modules");
        let script = put(&modules, "pkg/main.txt", [])?;
        let shim = write_shim(&root, "plain.cmd", text.replace(target, r"..\pkg\main.txt"))?;
        assert_unsafe(&shim);
        assert_spawn_unsafe(&supervisor, adjacent_spec(&shim, root.path()), 1).await;

        link_dir(script.parent().unwrap(), &modules.join("linked"))?;
        let linked = write_shim(
            &root,
            "linked.cmd",
            text.replace(target, r"..\linked\main.txt"),
        )?;
        assert_unsafe(&linked);
        assert_spawn_unsafe(&supervisor, adjacent_spec(&linked, root.path()), 1).await;

        let node = put(root.path(), "host/node.exe", [])?;
        let adjacent = modules.join(".bin/node.exe");
        fs::remove_file(&adjacent)?;
        link_node(&node, &adjacent)?;
        assert_unsafe(&shim);
        assert_spawn_unsafe(&supervisor, adjacent_spec(&shim, root.path()), 1).await;
    }
    Ok(())
}

#[tokio::test]
async fn spawn_rejects_cancelled_missing_components_and_oversized_targets() -> TestResult {
    let _serial = VALIDATION_COUNTS_LOCK.lock().await;
    let supervisor = ProcessSupervisor::new()?;
    let root = shim_root()?;
    put(root.path(), NPM_SCRIPT, [])?;
    for (text, target) in [(NPM, NPM_TARGET), (PNPM, PNPM_TARGET)] {
        let shim = write_shim(
            &root,
            "missing.cmd",
            text.replace(target, r"..\npm-golden\bin\missing\..\cli.js"),
        )?;
        assert_spawn_unsafe(&supervisor, adjacent_spec(&shim, root.path()), 1).await;
    }

    put(root.path(), ESCAPE_SCRIPT, [])?;
    let escape = write_shim(&root, "escape.cmd", ESCAPE)?;
    let missing = write_shim(
        &root,
        "absent.cmd",
        NPM.replace(NPM_TARGET, r"..\absent.js"),
    )?;
    for shim in [&escape, &missing] {
        assert_unsafe(shim);
        assert_spawn_unsafe(&supervisor, adjacent_spec(shim, root.path()), 1).await;
    }

    // Count the leading parent and the leaf. All targets exist, including
    // the one beyond the component limit and the one outside node_modules.
    for (base, count, allowed) in [
        ("install/node_modules", 63, true),
        ("install/node_modules", 64, true),
        ("install/node_modules", 65, false),
        ("install", 64, false),
    ] {
        let base = root.path().join(base);
        let relative = format!("{}cli.js", "d/".repeat(count - 2));
        let script = put(&base, &relative, [])?;
        let node = put(&base, ".bin/node.exe", [])?;
        let target = format!(r"..\{}", relative.replace('/', "\\"));
        let shim = put(
            &base,
            &format!(".bin/limit-{count}.cmd"),
            NPM.replace(NPM_TARGET, &target),
        )?;
        if allowed {
            assert_eq!(
                plan(&shim, ProgramKind::Cmd),
                LaunchPlan::NodeScript {
                    node: dunce::canonicalize(node)?,
                    script: dunce::canonicalize(script)?,
                }
            );
        } else {
            assert_unsafe(&shim);
            assert_spawn_unsafe(&supervisor, adjacent_spec(&shim, root.path()), 1).await;
        }
    }
    Ok(())
}

#[tokio::test]
async fn spawn_rejects_linked_shim_script_and_path_node() -> TestResult {
    const FIXTURE: &str = "ARR_SHIM_LINK_TEST_ROOT";
    let Some(root) = std::env::var_os(FIXTURE).map(PathBuf::from) else {
        // PATH belongs to the child test process, not to parallel tests.
        let root = test_root()?;
        let host = put(root.path(), "host/node.exe", [])?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&host, fs::Permissions::from_mode(0o700))?;
            fs::hard_link(&host, host.with_file_name("node"))?;
        }
        let path = root.path().join("linked-host");
        link_dir(host.parent().unwrap(), &path)?;
        let child = std::process::Command::new(std::env::current_exe()?)
            .args(["--exact", "spawn_rejects_linked_shim_script_and_path_node"])
            .env(FIXTURE, root.path())
            .env("PATH", path)
            .env("PATHEXT", ".EXE;.CMD;.BAT")
            .output()?;
        assert!(
            child.status.success(),
            "{}{}",
            String::from_utf8_lossy(&child.stdout),
            String::from_utf8_lossy(&child.stderr)
        );
        return Ok(());
    };

    let entry = arr_kernel_api::exec::which_program_entry(Path::new("node.exe"))
        .ok_or("missing PATH fixture")?;
    assert_eq!(entry.parent(), Some(root.join("linked-host").as_path()));
    let supervisor = ProcessSupervisor::new()?;
    let batch = put(&root, "real/batch.cmd", ECHO_BATCH)?;
    let alias = linked_file(&batch, &root.join("alias.cmd"))?;
    assert_spawn_unsafe(&supervisor, spawn_spec(&alias, &root), 0).await;

    let script = put(&root, NPM_SCRIPT, [])?;
    let linked = linked_file(&script, &root.join("install/node_modules/linked.js"))?;
    let relative = linked.strip_prefix(root.join("install/node_modules"))?;
    let target = format!(r"..\{}", relative.to_string_lossy().replace('/', "\\"));
    let shim = put(
        &root,
        &format!("{BIN}/linked-script.cmd"),
        NPM.replace(NPM_TARGET, &target),
    )?;
    let adjacent = put(&root, &format!("{BIN}/node.exe"), [])?;
    assert_spawn_unsafe(&supervisor, adjacent_spec(&shim, &root), 1).await;

    let shim = put(&root, &format!("{BIN}/linked-node.cmd"), NPM)?;
    assert_spawn_unsafe(&supervisor, spawn_spec(&shim, &root), 1).await;
    fs::remove_file(adjacent)?;
    assert_spawn_unsafe(&supervisor, spawn_spec(&shim, &root), 1).await;
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn verifier_does_not_plan_batch_launches() -> TestResult {
    use std::os::unix::fs::PermissionsExt;

    let _serial = VALIDATION_COUNTS_LOCK.lock().await;
    let root = shim_root()?;
    put(root.path(), NPM_SCRIPT, [])?;
    let supervisor = ProcessSupervisor::new()?;
    for (name, text) in [("npm.cmd", NPM), ("driver.bat", ECHO_BATCH)] {
        let shim = write_shim(&root, name, text)?;
        fs::set_permissions(&shim, fs::Permissions::from_mode(0o700))?;
        assert_verifier_rejects_batch(&supervisor, &shim, root.path()).await?;
    }
    Ok(())
}

#[cfg(windows)]
mod windows {
    use super::*;
    use arr_drivers::runner::supervisor::{which_program, StdinInput, StdinPlan, SupervisedChild};
    use arr_types::{execution::ARGV_POINTER_MAX, types::TranscriptStream};

    const ECHO_JS: &str = r#"
const chunks = [];
process.stdin.on("data", chunk => chunks.push(chunk));
process.stdin.on("end", () => {
  console.log(JSON.stringify({
    pid: process.pid,
    argv: process.argv.slice(2),
    stdin: Buffer.concat(chunks).toString("utf8")
  }));
});
"#;

    async fn stdout(mut child: SupervisedChild) -> Result<Vec<u8>, Box<dyn std::error::Error>> {
        let mut lines = child.lines().ok_or("missing output pipe")?;
        let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
        while let Some(line) = lines.recv().await {
            let line = line?;
            if line.stream == TranscriptStream::Stdout {
                stdout.extend(line.bytes);
            } else {
                stderr.extend(line.bytes);
            }
        }
        assert_eq!(
            child.wait().await?.code,
            Some(0),
            "child stderr: {}",
            String::from_utf8_lossy(&stderr)
        );
        Ok(stdout)
    }

    fn node_exe() -> PathBuf {
        let (node, kind) = which_program(Path::new("node")).unwrap_or_else(|| {
            panic!(
                "could not resolve Node from PATH={:?}",
                std::env::var_os("PATH")
            )
        });
        assert_eq!(kind, ProgramKind::Exe);
        node
    }

    // Isolate the child search from unrelated host PATH entries (which can
    // themselves include junctions), without changing the test process.
    fn node_spec(program: &Path, cwd: &Path, dirs: &[&Path]) -> SpawnSpec {
        let mut spec = spawn_spec(program, cwd);
        spec.env
            .remove
            .push("NoDefaultCurrentDirectoryInExePath".into());
        let path = std::env::join_paths(dirs).unwrap().into_string().unwrap();
        spec.env.set.insert("Path".into(), path);
        spec.env
            .set
            .insert("pathext".into(), ".COM;.EXE;.BAT;.CMD".into());
        spec
    }

    #[tokio::test]
    async fn absolute_pathext_preserves_spelling_and_rejects_links() -> TestResult {
        // Program lookup uses the supervisor's PATHEXT, not the child's EnvPlan.
        const PATHEXT: &str = ".BAT;.cMd;.EXE";
        if std::env::var("PATHEXT").as_deref() != Ok(PATHEXT) {
            let child = std::process::Command::new(std::env::current_exe()?)
                .args([
                    "--exact",
                    "windows::absolute_pathext_preserves_spelling_and_rejects_links",
                ])
                .env("PATHEXT", PATHEXT)
                .output()?;
            assert!(
                child.status.success(),
                "{}{}",
                String::from_utf8_lossy(&child.stdout),
                String::from_utf8_lossy(&child.stderr)
            );
            return Ok(());
        }

        let _serial = VALIDATION_COUNTS_LOCK.lock().await;
        let root = test_root()?;
        let root = root.path();
        let requested = root.join("bar");
        let expected = root.join("bar.cMd");
        fs::create_dir(root.join("bar.BAT"))?;
        put(root, "bar.EXE", [])?;
        // On insensitive volumes the disk spelling differs from the probe.
        // On sensitive volumes the uppercase sibling must never win instead.
        put(root, "BAR.CMD", ECHO_BATCH)?;
        if !expected.try_exists()? {
            fs::write(&expected, ECHO_BATCH)?;
        }
        assert_eq!(
            cmd_shim::candidate_path(&requested, &mut LaunchPins::default())?,
            expected
        );
        fs::remove_file(&expected)?;
        let target = put(root, "real/target.cmd", ECHO_BATCH)?;
        link_node(&target, &expected)?;
        assert_spawn_unsafe(&ProcessSupervisor::new()?, spawn_spec(&requested, root), 0).await;
        Ok(())
    }

    #[tokio::test]
    async fn child_cwd_and_path_reject_linked_or_batch_node_before_fallback() -> TestResult {
        let _serial = VALIDATION_COUNTS_LOCK.lock().await;
        let supervisor = ProcessSupervisor::new()?;
        for in_cwd in [true, false] {
            for (name, linked) in [
                ("node.exe", true),
                ("node.cmd", true),
                ("node.cmd", false),
                ("node.bat", false),
            ] {
                let root = test_root()?;
                let cwd = root.path().join("work");
                fs::create_dir(&cwd)?;
                let dir = if in_cwd {
                    cwd.clone()
                } else {
                    root.path().join("bin")
                };
                fs::create_dir_all(&dir)?;
                let node = put(root.path(), "safe/node.exe", [])?;
                if linked {
                    link_node(&node, &dir.join(name))?;
                } else {
                    put(&dir, name, ECHO_BATCH)?;
                }
                // Skipping the bad candidate would find an ordinary node.exe.
                let safe = node.parent().unwrap();
                let mut path = vec![safe];
                if !in_cwd {
                    path.insert(0, &dir);
                }
                put(root.path(), NPM_SCRIPT, [])?;
                put(root.path(), "install/node_modules/main.txt", [])?;
                let direct = write_shim(&root, "direct.cmd", NPM)?;
                let fallback = write_shim(
                    &root,
                    "fallback.cmd",
                    PNPM.replace(PNPM_TARGET, r"..\main.txt"),
                )?;
                for shim in [&direct, &fallback] {
                    assert_spawn_unsafe(&supervisor, node_spec(shim, &cwd, &path), 1).await;
                }
                // A regular adjacent executable must not hide the same unsafe
                // cwd or PATH candidate, even for a directly runnable script.
                put(root.path(), &format!("{BIN}/node.exe"), [])?;
                assert_spawn_unsafe(&supervisor, node_spec(&direct, &cwd, &path), 1).await;
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn adjacent_node_accepts_an_empty_search_but_not_invalid_pathext() -> TestResult {
        let _serial = VALIDATION_COUNTS_LOCK.lock().await;
        let root = shim_root()?;
        let cwd = root.path();
        put(cwd, PNPM_SCRIPT, [])?;
        let shim = write_shim(&root, "pnpm.cmd", PNPM)?;
        let supervisor = ProcessSupervisor::new()?;

        // Confirm the selected executable without running the fixture stub.
        let mut spec = node_spec(&shim, cwd, &[]);
        spec.deny_programs.push(cwd.join(BIN).join("node.exe"));
        let calls = launch_validation_counts();
        assert_eq!(
            supervisor.spawn(spec).await.unwrap_err().code,
            ErrorCode::ExecutionModeForbidden
        );
        assert_eq!(validation_delta(calls), (1, 0));

        let mut spec = node_spec(&shim, cwd, &[]);
        spec.env.set.insert("pathext".into(), ".EXE;CMD".into());
        assert_spawn_unsafe(&supervisor, spec, 1).await;
        Ok(())
    }

    #[tokio::test]
    async fn plain_node_directories_do_not_shadow_the_child_path() -> TestResult {
        let _serial = VALIDATION_COUNTS_LOCK.lock().await;
        let root = test_root()?;
        let cwd = root.path();
        fs::create_dir(cwd.join("node"))?;
        fs::create_dir_all(cwd.join("tools/node"))?;
        let node = node_exe();
        let dirs = [Path::new("tools"), node.parent().unwrap()];
        let supervisor = ProcessSupervisor::new()?;
        let js =
            "console.log(JSON.stringify([process.cwd(), process.env.PATH, process.execPath]));";
        put(cwd, NPM_SCRIPT, js)?;
        put(cwd, "install/node_modules/main.txt", js)?;
        let direct = write_shim(&root, "direct.cmd", NPM)?;
        let fallback = write_shim(
            &root,
            "fallback.cmd",
            PNPM.replace(PNPM_TARGET, r"..\main.txt"),
        )?;
        let spec = node_spec(&direct, cwd, &dirs);
        let path = spec.env.set["Path"].clone();
        let calls = launch_validation_counts();
        let child = supervisor.spawn(spec).await?;
        assert_eq!(validation_delta(calls), (1, 0));
        let (actual_cwd, actual_path, exe): (PathBuf, String, PathBuf) =
            serde_json::from_slice(&stdout(child).await?)?;
        assert_eq!(dunce::canonicalize(actual_cwd)?, cwd);
        assert_eq!(actual_path, path);
        assert_eq!(dunce::canonicalize(exe)?, node);

        assert_spawn_unsafe(&supervisor, node_spec(&fallback, cwd, &dirs), 1).await;
        Ok(())
    }

    #[tokio::test]
    async fn standard_shims_launch_node_with_lossless_argv_and_stdin() -> TestResult {
        let _serial = VALIDATION_COUNTS_LOCK.lock().await;
        let node = node_exe();
        let dirs = [node.parent().unwrap()];
        let root = test_root()?;
        let cwd = root.path();
        put(cwd, NPM_SCRIPT, ECHO_JS)?;
        put(cwd, PNPM_SCRIPT, ECHO_JS)?;
        let npm = write_shim(&root, "npm.cmd", NPM)?;
        // This name would fail the legacy batch path check.
        let pnpm = write_shim(&root, "pnpm!(direct).cmd", PNPM)?;
        let supervisor = ProcessSupervisor::new()?;
        let canonical = dunce::canonicalize(&npm)?;
        assert_verifier_rejects_batch(&supervisor, &canonical, cwd).await?;
        let noncanonical = canonical.with_file_name(r".\npm.cmd");
        assert_ne!(canonical.as_os_str(), noncanonical.as_os_str());
        assert_verifier_rejects_batch(&supervisor, &noncanonical, cwd).await?;
        assert_verifier_rejects_batch(&supervisor, &pnpm, cwd).await?;

        for denied in [&npm, &node] {
            let mut spec = node_spec(&npm, cwd, &dirs);
            spec.deny_programs.push(denied.clone());
            assert_eq!(
                supervisor.spawn(spec).await.unwrap_err().code,
                ErrorCode::ExecutionModeForbidden
            );
        }

        let pointer = "pointer \"quoted\" %PATH% !x! ^ & |\nnext line";
        let input = "first line\r\nUTF-8: \u{6d4b}\u{8bd5}\nlast line";
        assert!(pointer.len() <= ARGV_POINTER_MAX);
        let input_file = put(cwd, "stdin.txt", input)?;
        for (shim, stdin) in [
            (&npm, StdinInput::Bytes(input.as_bytes().to_vec())),
            (&pnpm, StdinInput::File(input_file)),
        ] {
            let mut spec = node_spec(shim, cwd, &dirs);
            spec.args.push(pointer.into());
            spec.stdin = StdinPlan::WriteAndClose(stdin);
            let calls = launch_validation_counts();
            let child = supervisor.spawn(spec).await?;
            assert_eq!(validation_delta(calls), (1, 0));
            let pid = child.pid();
            let echoed: Value = serde_json::from_slice(&stdout(child).await?)?;
            assert_eq!(
                echoed["pid"],
                json!(pid),
                "Node was not the supervised target"
            );
            assert_eq!(echoed["argv"], json!([pointer]));
            assert_eq!(echoed["stdin"], json!(input));
        }
        Ok(())
    }

    #[tokio::test]
    async fn concurrent_node_launches_keep_script_pinned_until_both_trees_exit() -> TestResult {
        let _serial = VALIDATION_COUNTS_LOCK.lock().await;
        let root = test_root()?;
        let cwd = root.path();
        let script = put(
            cwd,
            NPM_SCRIPT,
            "console.log('ready'); setInterval(() => {}, 1000);",
        )?;
        let renamed = script.with_file_name("renamed.js");
        let shim = write_shim(&root, "npm.cmd", NPM)?;
        let supervisor = ProcessSupervisor::new()?;

        let node = node_exe();
        let dirs = [node.parent().unwrap()];
        let calls = launch_validation_counts();
        let mut first = supervisor.spawn(node_spec(&shim, cwd, &dirs)).await?;
        let mut second = supervisor.spawn(node_spec(&shim, cwd, &dirs)).await?;
        assert_eq!(validation_delta(calls), (2, 0));
        assert_ne!(first.pid(), second.pid());
        for child in [&mut first, &mut second] {
            let mut lines = child.lines().ok_or("missing output pipe")?;
            let line = lines.recv().await.ok_or("Node did not read the script")??;
            assert_eq!(line.stream, TranscriptStream::Stdout);
            assert_eq!(std::str::from_utf8(&line.bytes)?.trim_end(), "ready");
        }

        let assert_pinned = || {
            assert!(fs::File::open(&script).is_ok());
            let error = fs::OpenOptions::new()
                .write(true)
                .open(&script)
                .unwrap_err();
            assert_eq!(error.raw_os_error(), Some(32)); // ERROR_SHARING_VIOLATION
            assert!(fs::rename(&script, &renamed).is_err());
        };
        assert_pinned();
        first.kill_tree().await?;
        assert_pinned();
        second.kill_tree().await?;
        fs::rename(&script, &renamed)?;
        Ok(())
    }

    #[test]
    fn runtime_shutdown_after_successful_spawn_releases_script_pins() -> TestResult {
        let _serial = VALIDATION_COUNTS_LOCK.blocking_lock();
        let root = test_root()?;
        let script = put(
            root.path(),
            NPM_SCRIPT,
            "console.log('ready'); setInterval(() => {}, 1000);",
        )?;
        let shim = write_shim(&root, "npm.cmd", NPM)?;
        let node = node_exe();
        let spec = node_spec(&shim, root.path(), &[node.parent().unwrap()]);
        let supervisor = ProcessSupervisor::new()?;
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        let calls = launch_validation_counts();
        let mut child = runtime.block_on(supervisor.spawn(spec))?;
        assert_eq!(validation_delta(calls), (1, 0));
        let mut lines = child.lines().ok_or("missing output pipe")?;
        let ready = runtime
            .block_on(async { tokio::time::timeout(Duration::from_secs(10), lines.recv()).await })?
            .ok_or("Node did not read the script")??;
        assert_eq!(ready.stream, TranscriptStream::Stdout);
        assert_eq!(std::str::from_utf8(&ready.bytes)?.trim_end(), "ready");
        let locked = fs::OpenOptions::new()
            .write(true)
            .open(&script)
            .unwrap_err();
        assert_eq!(locked.raw_os_error(), Some(32));
        assert!(fs::remove_file(&script).is_err());

        // Keep the public child alive: no cancellation, wait or kill_tree
        // can clean up the job on behalf of the discarded supervise task.
        drop(runtime);
        let start = std::time::Instant::now();
        loop {
            match fs::write(&script, "rewritten") {
                Ok(()) => break,
                Err(err)
                    if err.raw_os_error() == Some(32)
                        && start.elapsed() < Duration::from_secs(5) =>
                {
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(err) => return Err(err.into()),
            }
        }
        fs::remove_file(&script)?;
        drop(child);
        Ok(())
    }

    #[tokio::test]
    async fn batch_fallback_keeps_shell_argument_checks() -> TestResult {
        let _serial = VALIDATION_COUNTS_LOCK.lock().await;
        let root = test_root()?;
        let cwd = root.path();
        let supervisor = ProcessSupervisor::new()?;
        let batch = write_shim(&root, "driver.bat", ECHO_BATCH)?;
        let nonstandard = write_shim(&root, "nonstandard.cmd", NONSTANDARD)?;
        put(
            cwd,
            NPM_SCRIPT,
            "console.log(JSON.stringify(process.argv.slice(2)));",
        )?;
        assert_verifier_rejects_batch(&supervisor, &batch, cwd).await?;

        for shim in [&nonstandard, &batch] {
            assert_eq!(
                plan(shim, arr_kernel_api::exec::program_kind(shim)),
                LaunchPlan::BatchFallback
            );
            for arg in ["left&right", "left|right"] {
                let mut spec = spawn_spec(shim, cwd);
                spec.args.push(arg.into());
                let calls = launch_validation_counts();
                assert_eq!(
                    supervisor.spawn(spec).await.unwrap_err().code,
                    ErrorCode::UnsafeArgument
                );
                assert_eq!(validation_delta(calls), (1, 1));
            }

            let mut spec = spawn_spec(shim, cwd);
            spec.args.push("safe argument".into());
            let calls = launch_validation_counts();
            let child = supervisor.spawn(spec).await?;
            assert_eq!(validation_delta(calls), (1, 1));
            let bytes = stdout(child).await?;
            if shim == &nonstandard {
                assert_eq!(
                    serde_json::from_slice::<Value>(&bytes)?,
                    json!(["safe argument"])
                );
            } else {
                assert_eq!(bytes, b"fallback:safe argument\r\n");
            }
        }
        Ok(())
    }
}
