#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]
#![cfg(windows)]
#[path = "../../tools/test_support/mod.rs"]
mod test_support;
use test_support::AssertValue as _;

use arrangement_studio::{paths::AppPaths, storage::Storage};
use rusqlite::Connection;
use serde_json::json;
use std::{path::Path, process::Command};

#[test]
fn launch_audit_is_provider_neutral_and_rejects_bad_metadata() {
    let dir = tempfile::tempdir().assert_value();
    let root = dir.path();
    let paths = AppPaths {
        data_dir: root.into(),
        db_path: root.join("audit.db"),
        log_dir: root.into(),
        config_dir: root.into(),
        aliases_path: root.join("aliases.json"),
        temp_dir: root.join("tmp"),
        sandbox_work_dir: root.join("work"),
    };
    let _storage = Storage::init(&paths).assert_value();
    let db = Connection::open(&paths.db_path).assert_value();
    db.execute_batch(
        "INSERT INTO projects (id,name,root_path,created_at) VALUES ('p','Fixture','root',0);
         INSERT INTO sessions (id,project_id,title,status,created_at,updated_at)
            VALUES ('session','p','Fixture','idle',0,0);
         INSERT INTO turns (id,session_id,seq,user_prompt,created_at)
            VALUES ('turn','session',0,'test',0);
         INSERT INTO execution_spans
            (id,session_id,turn_id,role,provider,executable,model_alias,cli_model,effort,
             exec_node,runner,aliases_revision,state,queued_at)
            VALUES ('span','session','turn','claude','anthropic','claude','opus','model','high',
                    'local','local','fixture','done',0);
         INSERT INTO agent_transcripts (span_id,seq,stream,line,received_at)
            VALUES ('span',0,'meta','{}',0);",
    )
    .assert_value();
    let audit = |expected: bool, needle: &str| {
        let output = Command::new("powershell.exe")
            .env_remove("PSModulePath")
            .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
            .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/audit-m2.ps1"))
            .arg("-DbPath")
            .arg(&paths.db_path)
            .output()
            .assert_value();
        let log = format!(
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(output.status.success(), expected, "{log}");
        assert!(log.contains(needle), "{log}");
    };
    let meta = |line: String| {
        db.execute("UPDATE agent_transcripts SET line=?1", [line])
            .assert_value();
    };
    meta(json!({"program":root.join("fixture.exe"), "argv":[], "envKeys":[]}).to_string());
    audit(true, "bad_env_keys=0");
    meta("{".into());
    audit(false, "invalid meta JSON");
    meta(json!({"argv":[], "envKeys":["FIXTURE_API_KEY"]}).to_string());
    audit(false, "bad_env_keys=1");
    db.execute("UPDATE execution_spans SET runner='fixture-remote'", [])
        .assert_value();
    meta(json!({"argv":["--confirm"], "envKeys":[]}).to_string());
    audit(false, "confirm=1");
}
