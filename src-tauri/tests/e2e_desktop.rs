#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]
#[path = "../../tools/test_support/mod.rs"]
mod test_support;
use test_support::AssertValue as _;

use arrangement_studio::aliases::ModelAliasRegistry;
use serde_json::{json, Value};
use std::{
    sync::mpsc,
    time::{Duration, Instant},
};

const FIXTURE: &[u8] = include_bytes!("../../config/model-aliases.e2e.json");

#[test]
fn offline_registry_reloads_and_rolls_back() {
    let tmp = tempfile::tempdir().assert_value();
    let config = tmp.path().join("aliases.json");
    let mut doc: Value = serde_json::from_slice(FIXTURE).assert_value();
    doc["runners"]["mac-bridge"]["scriptPath"] = json!(tmp.path().join("bridge"));
    let publish = |bytes: &[u8]| {
        use std::io::Write;
        let mut f = tempfile::NamedTempFile::new_in(tmp.path()).assert_value();
        f.write_all(bytes).assert_value();
        f.persist(&config).assert_value();
    };
    publish(&serde_json::to_vec(&doc).assert_value());
    let (tx, rx) = mpsc::channel();
    let registry = ModelAliasRegistry::watch(&config, move |event| {
        let _ = tx.send(event);
    });
    assert_eq!(registry.config().assert_value().revision, "be09-offline");
    doc["revision"] = json!("be09-hot");
    for (bytes, expected) in [
        (serde_json::to_vec(&doc).assert_value(), None),
        (b"{".to_vec(), Some("CONFIG_INVALID")),
        (
            {
                doc["executables"]["claude"]["localEnabled"] = json!(true);
                serde_json::to_vec(&doc).assert_value()
            },
            Some("V-19"),
        ),
    ] {
        let start = Instant::now();
        publish(&bytes);
        let event = rx
            .recv_timeout(Duration::from_secs(1).saturating_sub(start.elapsed()))
            .assert_value();
        let elapsed = start.elapsed();
        assert!(elapsed <= Duration::from_secs(1));
        assert_eq!(event.data.ok, expected.is_none());
        if let Some(rule) = expected {
            assert!(event.data.issues.iter().any(|i| i.rule == rule));
        }
        assert_eq!(registry.config().assert_value().revision, "be09-hot");
        eprintln!(
            "watch rule={expected:?} elapsed_ms={} retained=be09-hot",
            elapsed.as_millis()
        );
    }
}

#[cfg(all(windows, feature = "e2e-hooks"))]
mod desktop {
    use super::*;
    use rusqlite::{Connection, OpenFlags, OptionalExtension};
    use sha2::{Digest, Sha256};
    use std::{
        env, fs,
        path::{Path, PathBuf},
        process::{Child, Command},
        thread::sleep,
    };
    use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

    struct App(Child);
    impl Drop for App {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    struct Lab {
        root: PathBuf,
        db: PathBuf,
        fake: PathBuf,
        system: System,
    }
    impl Lab {
        fn sql(&self) -> Connection {
            let db = Connection::open_with_flags(&self.db, OpenFlags::SQLITE_OPEN_READ_ONLY)
                .assert_value();
            db.busy_timeout(Duration::from_secs(3)).assert_value();
            db
        }
        fn children(&mut self) -> Vec<u32> {
            self.system.refresh_processes_specifics(
                ProcessesToUpdate::All,
                true,
                ProcessRefreshKind::nothing(),
            );
            let pids: Vec<_> = self
                .system
                .processes()
                .iter()
                .filter(|(_, p)| p.name().eq_ignore_ascii_case("fake-cli.exe"))
                .map(|(id, _)| *id)
                .collect();
            self.system.refresh_processes_specifics(
                ProcessesToUpdate::Some(&pids),
                true,
                ProcessRefreshKind::nothing().with_exe(UpdateKind::Always),
            );
            pids.into_iter()
                .filter(|id| {
                    self.system
                        .process(*id)
                        .and_then(|p| p.exe())
                        .is_some_and(|path| {
                            dunce::simplified(path)
                                .as_os_str()
                                .eq_ignore_ascii_case(self.fake.as_os_str())
                        })
                })
                .map(|id| id.as_u32())
                .collect()
        }
        fn until<T>(
            &mut self,
            why: &str,
            seconds: u64,
            mut check: impl FnMut(&mut Self) -> Option<T>,
        ) -> T {
            let start = Instant::now();
            loop {
                if let Some(v) = check(self) {
                    return v;
                }
                assert!(
                    start.elapsed() < Duration::from_secs(seconds),
                    "timeout: {why}, db={}",
                    self.db.display()
                );
                sleep(Duration::from_millis(80));
            }
        }
        fn launch(&self, op: &str, remote: bool, bridge: &str) -> (App, String) {
            let nonce = uuid::Uuid::now_v7().to_string();
            fs::write(
                self.root.join("control/scenario.json"),
                json!({"op":op,"remote":remote,"nonce":nonce}).to_string(),
            )
            .assert_value();
            fs::write(
                self.root.join("bridge"),
                format!("{bridge}\n{}", self.root.join("one").display()),
            )
            .assert_value();
            let child = Command::new(self.root.join("arrangement-studio.exe"))
                .env("ARRANGEMENT_ALIASES_PATH", self.root.join("aliases.json"))
                .env("TEMP", &self.root)
                .env("TMP", &self.root)
                .env("BE09_API_KEY", "test-canary")
                .env("ANTHROPIC_AUTH_TOKEN", "test-canary")
                .spawn()
                .assert_value();
            (App(child), nonce)
        }
        fn result(&mut self, app: &mut App, nonce: &str) -> Value {
            let prefix = format!("be09:{nonce}:");
            self.until("WebView result", 100, |s| {
                assert!(
                    app.0.try_wait().assert_value().is_none(),
                    "desktop exited early"
                );
                if !s.db.is_file() {
                    return None;
                }
                let db = s.sql();
                if !db
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='sessions')",
                        [],
                        |r| r.get::<_, bool>(0),
                    )
                    .assert_value()
                {
                    return None;
                }
                let row: Option<String> = db
                    .query_row(
                        "SELECT title FROM sessions WHERE title LIKE ?1 LIMIT 1",
                        [format!("{prefix}%")],
                        |r| r.get(0),
                    )
                    .optional()
                    .assert_value();
                row.map(|r| {
                    let msg: Value =
                        serde_json::from_str(r.strip_prefix(&prefix).assert_value()).assert_value();
                    assert!(msg.get("error").is_none(), "{msg}");
                    msg["value"].clone()
                })
            })
        }
        fn scenario(&mut self, op: &str, bridge: &str) -> Value {
            let (mut app, n) = self.launch(op, true, bridge);
            self.result(&mut app, &n)
        }
        fn audit(&self) -> Vec<Vec<String>> {
            fs::read_to_string(self.root.join("bridge-audit.jsonl"))
                .assert_value()
                .lines()
                .map(|line| {
                    let row: Value = serde_json::from_str(line).assert_value();
                    assert_eq!(row["secrets"], json!([]));
                    assert_eq!(row["stdinEof"], true);
                    let args: Vec<String> =
                        serde_json::from_value(row["argv"].clone()).assert_value();
                    assert!(!args.iter().any(|a| a.starts_with("--confirm")));
                    args[1..].to_vec()
                })
                .collect()
        }
        fn count(&self, verb: &str) -> usize {
            self.audit()
                .iter()
                .filter(|a| {
                    a.first().is_some_and(|v| v == "tasks") && a.get(1).is_some_and(|v| v == verb)
                })
                .count()
        }
    }

    #[test]
    #[ignore = "real packaged GUI; use scripts/zombie-check.ps1"]
    fn packaged_app() {
        let root = dunce::canonicalize(env::var_os("ARR_BE09_ROOT").assert_value()).assert_value();
        let db = PathBuf::from(env::var_os("APPDATA").assert_value())
            .join(env::var("ARR_BE09_IDENTIFIER").assert_value())
            .join("arrangement.db");
        assert!(!db.exists(), "must use a fresh app identifier");
        let fake = root.join("fake-cli.exe");
        let mut lab = Lab {
            root,
            db,
            fake,
            system: System::new(),
        };
        assert_eq!(lab.scenario("seed", "ok"), true);
        let suite = lab.scenario("suite", "ok");
        let layout = &suite["geometry"];
        assert_eq!(layout["dark"], layout["light"]);
        assert_eq!(layout["reopened"], layout["light"]);
        assert_eq!(layout["collapsed"][0], 0);
        assert!(
            layout["collapsed"][1].as_u64().assert_value()
                > layout["light"][1].as_u64().assert_value()
        );
        eprintln!("layout_css_px={layout}");
        let remote = &suite["remote"];
        assert_eq!(remote["state"], "done", "{remote}");
        assert_eq!(remote["finalText"], "OK");
        assert!(remote["remoteTaskId"]
            .as_str()
            .is_some_and(|s| !s.is_empty()));
        let local = suite["local"].as_array().assert_value();
        assert_eq!(local.len(), 2);
        assert_ne!(local[0]["sessionId"], local[1]["sessionId"]);
        for span in local {
            assert_eq!(span["state"], "done", "{span}");
            assert_eq!(span["modelAlias"], "hydrogen");
            assert_eq!(span["effort"], "low");
            assert_eq!(span["finalText"].as_str().assert_value().trim(), "OK");
            let line: String = lab
                .sql()
                .query_row(
                    "SELECT line FROM agent_transcripts WHERE span_id=?1 AND seq=0",
                    [span["id"].as_str().assert_value()],
                    |r| r.get(0),
                )
                .assert_value();
            let meta: Value = serde_json::from_str(&line).assert_value();
            assert!(meta["envKeys"].as_array().assert_value().iter().all(|k| {
                let k = k.as_str().assert_value().to_ascii_uppercase();
                !k.ends_with("_API_KEY") && k != "ANTHROPIC_AUTH_TOKEN"
            }));
        }
        assert!(
            local
                .iter()
                .map(|s| s["startedAt"].as_i64().assert_value())
                .max()
                .assert_value()
                < local
                    .iter()
                    .map(|s| s["endedAt"].as_i64().assert_value())
                    .min()
                    .assert_value(),
            "local runs did not overlap"
        );
        let tree = lab.scenario("recover", "ok");
        assert_eq!(tree, suite["tree"]);
        let db = lab.sql();
        for span in local.iter().chain([remote]) {
            let mut stmt=db.prepare("SELECT line,raw_bytes FROM agent_transcripts WHERE span_id=?1 AND stream='stdout' ORDER BY seq").assert_value();
            let mut sha = Sha256::new();
            let mut rows = stmt
                .query([span["id"].as_str().assert_value()])
                .assert_value();
            while let Some(r) = rows.next().assert_value() {
                match r.get::<_, Option<Vec<u8>>>(1).assert_value() {
                    Some(bytes) => sha.update(bytes),
                    None => {
                        sha.update(r.get::<_, String>(0).assert_value().as_bytes());
                        sha.update(b"\n");
                    }
                }
            }
            let hash = hex::encode(sha.finalize());
            assert_eq!(span["transcriptSha256"], hash);
            eprintln!(
                "recovered span={} sha256={hash} remote_id={}",
                span["id"], span["remoteTaskId"]
            );
        }
        drop(db);
        let hash = Command::new("powershell.exe")
            .env_remove("PSModulePath")
            .args(["-NoProfile", "-File"])
            .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/hash-check.ps1"))
            .arg(lab.root.join("one/reply.jsonl"))
            .output()
            .assert_value();
        assert!(hash.status.success());
        let disk = String::from_utf8(hash.stdout).assert_value();
        assert_eq!(suite["backend"], disk.trim());
        assert_eq!(suite["browser"], disk.trim());
        eprintln!("artifact browser=backend=disk={}", disk.trim());
        for (scenario, error, lists) in [
            ("exit3", "BRIDGE_CONFIRM_REQUIRED", 0),
            ("exit4", "BRIDGE_RESULT_UNKNOWN", 1),
            ("hold", "PROCESS_TIMEOUT", 0),
        ] {
            let before = (lab.count("create"), lab.count("list"), lab.count("cancel"));
            let span = lab.scenario("wait", scenario);
            assert_eq!(span["errorCode"], error, "{span}");
            assert_eq!(lab.count("create") - before.0, 1);
            assert_eq!(lab.count("list") - before.1, lists);
            assert_eq!(lab.count("cancel"), before.2);
            eprintln!("{scenario}: error={error} create=1 list={lists} cancel=0");
        }
        let path = lab.root.join("aliases.json");
        let mut tree_config: Value =
            serde_json::from_slice(&fs::read(&path).assert_value()).assert_value();
        tree_config["executables"]["agy"]["invoke"]["baseArgs"] = json!([
            "--spawn-children",
            "1",
            "--marker",
            "be09-tree",
            "--sleep",
            "60"
        ]);
        tree_config["executables"]["agy"]["invoke"]["prompt"] = json!({
            "mode": "stdin",
            "closeStdin": true
        });
        let bytes = serde_json::to_vec(&tree_config).assert_value();
        arrangement_studio::aliases::validate::load_config(&bytes)
            .unwrap_or_else(|issues| panic!("{}", serde_json::to_string(&issues).assert_value()));
        fs::write(path, bytes).assert_value();
        for (op, var) in [("kill", "ARR_BE09_KILLS"), ("cancel", "ARR_BE09_CANCELS")] {
            let rounds: usize = env::var(var).assert_value().parse().assert_value();
            for round in 0..rounds {
                let remote = round % 2 == 0;
                let before = lab.count("cancel");
                let (mut app, n) = lab.launch(op, remote, "hold");
                let observed =
                    lab.until("live three-generation process tree", 20, |s| {
                        let p = s.children();
                        let running: bool = s.sql().query_row(
                        "SELECT EXISTS(SELECT 1 FROM execution_spans WHERE state='running' AND
                         ((?1 AND runner='mac-bridge' AND remote_task_id IS NOT NULL) OR
                          (NOT ?1 AND runner='local')))", [remote], |row|row.get(0)
                    ).assert_value();
                        (running && p.len() >= 4).then_some(p)
                    });
                if op == "cancel" {
                    fs::write(lab.root.join("control/go.txt"), &n).assert_value();
                    let span = lab.result(&mut app, &n);
                    assert_eq!(span["errorCode"], "CANCELLED_BY_USER", "{span}");
                    assert_eq!(lab.count("cancel") - before, usize::from(remote));
                } else {
                    app.0.kill().assert_value();
                    app.0.wait().assert_value();
                }
                lab.until("zombie after action", 3, |s| {
                    s.children().is_empty().then_some(())
                });
                eprintln!(
                    "action={op} round={} remote={remote} observed_pids={observed:?} remaining=0",
                    round + 1
                );
            }
        }
        let (mut app, nonce) = lab.launch("watch", false, "ok");
        let ack = |lab: &mut Lab, tag: &str| {
            let title = format!("{nonce}:{tag}");
            lab.until(tag, 15, |s| {
                s.sql()
                    .query_row("SELECT 1 FROM sessions WHERE title=?1", [&title], |r| {
                        r.get::<_, i32>(0)
                    })
                    .optional()
                    .assert_value()
            })
        };
        ack(&mut lab, "watching");
        let path = lab.root.join("aliases.json");
        let mut cfg: Value = serde_json::from_slice(&fs::read(&path).assert_value()).assert_value();
        cfg["revision"] = json!("be09-hot");
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .assert_value()
            .as_millis() as u64;
        fs::write(&path, serde_json::to_vec(&cfg).assert_value()).assert_value();
        ack(&mut lab, "painted");
        cfg["executables"]["claude"]["localEnabled"] = json!(true);
        fs::write(&path, serde_json::to_vec(&cfg).assert_value()).assert_value();
        let watch = lab.result(&mut app, &nonce);
        let ms = watch["painted"]
            .as_u64()
            .assert_value()
            .checked_sub(now)
            .assert_value();
        assert!(ms <= 1000, "watch-to-UI {ms} ms");
        assert_eq!(watch["revision"], "be09-hot");
        assert_eq!(watch["backend"], "be09-hot");
        eprintln!("watch_to_UI_ms={ms} V-19 rejected; UI=backend=be09-hot");
        eprintln!("ACCEPTANCE_DB={}", lab.db.display());
    }
}
