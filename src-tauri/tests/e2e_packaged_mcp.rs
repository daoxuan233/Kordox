#![cfg(all(windows, feature = "e2e-hooks"))]
#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::Value;
use std::{
    env, fs,
    path::Path,
    process::{Child, Command},
    thread::sleep,
    time::{Duration, Instant},
};
use sysinfo::{Process, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

const PREFIX: &str = "b14-p3:";
const DRIVER_ID: &str = "b14-p3-fixture";
const SIDECAR: &str = "kordox-ctx-mcp.exe";

struct App(Child);

impl Drop for App {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn read_db(path: &Path) -> rusqlite::Result<Connection> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.busy_timeout(Duration::from_secs(3))?;
    Ok(db)
}

fn receipt(path: &Path) -> rusqlite::Result<Option<String>> {
    if !path.is_file() {
        return Ok(None);
    }
    let db = read_db(path)?;
    if !db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='sessions')",
        [],
        |row| row.get::<_, bool>(0),
    )? {
        return Ok(None);
    }
    db.query_row(
        "SELECT title FROM sessions WHERE title LIKE ?1 LIMIT 1",
        [format!("{PREFIX}%")],
        |row| row.get(0),
    )
    .optional()
}

fn same_path(path: &Path, expected: &Path) -> bool {
    dunce::simplified(path)
        .as_os_str()
        .eq_ignore_ascii_case(dunce::simplified(expected).as_os_str())
}

fn observe_probe(system: &mut System, app: u32, fake: &Path, sidecar: &Path, temp: &Path) -> bool {
    system.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
    let candidates: Vec<_> = system
        .processes()
        .values()
        .filter(|p| {
            [SIDECAR, "fake-cli.exe", "job-launcher.exe"]
                .iter()
                .any(|name| p.name().eq_ignore_ascii_case(name))
        })
        .map(Process::pid)
        .collect();
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&candidates),
        true,
        ProcessRefreshKind::nothing()
            .with_exe(UpdateKind::Always)
            .with_cmd(UpdateKind::Always),
    );

    // Match executable paths and parent PIDs from the same live snapshot, not
    // just names. The only argv inspected is the sidecar's audit operand.
    for server in candidates.iter().filter_map(|pid| system.process(*pid)) {
        if !server.exe().is_some_and(|path| same_path(path, sidecar)) {
            continue;
        }
        let chain = server
            .parent()
            .and_then(|pid| system.process(pid))
            .and_then(|client| Some((client, system.process(client.parent()?)?)));
        let Some((client, job)) = chain else {
            continue;
        };
        if !client.exe().is_some_and(|path| same_path(path, fake))
            || job.parent().map(|pid| pid.as_u32()) != Some(app)
            || !job.exe().is_some_and(|path| {
                dunce::simplified(path).starts_with(temp)
                    && path.file_name() == Some(std::ffi::OsStr::new("job-launcher.exe"))
            })
        {
            continue;
        }
        let audit = server
            .cmd()
            .windows(2)
            .find(|pair| pair[0] == "--audit")
            .and_then(|pair| dunce::canonicalize(&pair[1]).ok())
            .filter(|path| {
                path.starts_with(temp) && path.file_name().is_some_and(|name| name == "audit.jsonl")
            })
            .and_then(|path| fs::read_to_string(path).ok());
        let Some(audit) = audit else { continue };
        for row in audit
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        {
            if row["tool"] == "read_range"
                && row["rel_path"] == "probe-fixture.txt"
                && row["status"] == "ok"
                && row["status_code"] == 0
            {
                eprintln!(
                    "MCP_ANCESTRY=app:{app} -> job-launcher:{} -> fake-cli:{} -> kordox-ctx-mcp:{}",
                    job.pid(),
                    client.pid(),
                    server.pid()
                );
                eprintln!("MCP_AUDIT method=tools/call {row}");
                return true;
            }
        }
    }
    false
}

#[test]
#[ignore = "real Windows installer payload; use scripts/verify-b14-p3.ps1"]
fn packaged_mcp_probe() -> Result<(), Box<dyn std::error::Error>> {
    let root = dunce::canonicalize(env::var("ARR_B14_P3_ROOT")?)?;
    let app_exe = dunce::canonicalize(env::var("ARR_B14_P3_APP")?)?;
    assert!(app_exe.starts_with(root.join("install")));
    let install = app_exe.parent().ok_or("Missing installed app directory")?;
    let sidecar = dunce::canonicalize(install.join(SIDECAR))?;
    let fake = dunce::canonicalize(root.join("fake-cli.exe"))?;
    assert_eq!(sidecar.parent(), Some(install));
    assert_eq!(fake.parent(), Some(root.as_path()));

    let db = Path::new(&env::var("ARR_B14_P3_DATA")?).join("arrangement.db");
    let logs = env::var("ARR_B14_P3_LOGS")?;
    assert!(
        !db.exists() && !Path::new(&logs).exists(),
        "Expected fresh app data"
    );
    let temp = dunce::canonicalize(root.join("temp"))?;
    let child = Command::new(&app_exe)
        .current_dir(install)
        .env("ARRANGEMENT_ALIASES_PATH", root.join("aliases.json"))
        .env_remove("WEBVIEW2_USER_DATA_FOLDER")
        .env("TEMP", &temp)
        .env("TMP", &temp)
        .env("FAKE_CLI_HOLD_MS", "15000")
        .spawn()?;
    let mut app = App(child);
    let mut system = System::new();
    let mut observed = false;
    let start = Instant::now();
    let message = loop {
        assert!(app.0.try_wait()?.is_none(), "Installed app exited early");
        if !observed {
            observed = observe_probe(&mut system, app.0.id(), &fake, &sidecar, &temp);
        }
        if let Some(title) = receipt(&db)? {
            break title;
        }
        assert!(
            start.elapsed() < Duration::from_secs(120),
            "No WebView probe receipt"
        );
        sleep(Duration::from_millis(100));
    };
    let receipt = message.strip_prefix(PREFIX).ok_or("Wrong receipt")?;
    let result: Value = serde_json::from_str(receipt)?;
    assert_eq!(
        result["via"], "probe:mcp",
        "WebView probe receipt: {result}"
    );
    let stored: String = read_db(&db)?.query_row(
        "SELECT caps_json FROM exe_caps WHERE executable_id=?1 AND device_id='local'",
        [DRIVER_ID],
        |row| row.get(0),
    )?;
    let stored: Value = serde_json::from_str(&stored)?;
    assert_eq!(stored["supportsMcp"]["verified"]["via"], "probe:mcp");
    eprintln!("supportsMcp.verified.via=probe:mcp (IPC and persisted)");
    assert!(
        observed,
        "No live installed app -> CLI -> sidecar chain with a successful audit row"
    );
    eprintln!("MCP_ROUNDTRIP=initialize,tools/list:5,tools/call:read_range");

    let marker = "Resolved context MCP sidecar binary sidecar=";
    let line = fs::read_dir(logs)?
        .filter_map(Result::ok)
        .filter_map(|entry| fs::read_to_string(entry.path()).ok())
        .find_map(|log| {
            log.lines().find_map(|line| {
                let (_, path) = line.split_once(marker)?;
                let path = Path::new(path);
                (path.is_absolute() && same_path(path, &sidecar)).then(|| line.to_owned())
            })
        })
        .ok_or("No application log resolved the sidecar to the installed binary")?;
    eprintln!("APP_LOG={line}");
    Ok(())
}
