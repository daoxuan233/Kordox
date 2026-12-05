#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]
#![cfg(windows)]
#[path = "../../tools/test_support/mod.rs"]
mod test_support;
use test_support::AssertValue as _;

use rusqlite::Connection;
use serde_json::json;
use std::{fs, path::Path, process::Command};

#[test]
fn audit_rejects_each_independent_violation() {
    let dir = tempfile::tempdir().assert_value();
    let root = dir.path();
    let program = root.join("anthropic-custom.exe");
    fs::write(&program, "not an executable; lookup only").assert_value();
    let config = root.join("policy.json");
    let policy = json!({"policies":{"allowLocalAnthropic":false},"executables":{
        "claude":{"localEnabled":false,"command":"claude","supportsProviders":["anthropic"]},
        "other":{"localEnabled":false,"command":program,"supportsProviders":["anthropic"]}}});
    fs::write(&config, policy.to_string()).assert_value();
    let path = root.join("audit.db");
    let db = Connection::open(&path).assert_value();
    db.execute_batch(
        "CREATE TABLE execution_spans(id,runner,provider,executable,state);
        CREATE TABLE cli_probes(executable);
        CREATE TABLE agent_transcripts(span_id,seq,stream,line);
        INSERT INTO execution_spans VALUES ('s','local','google','agy','running');",
    )
    .assert_value();
    let audit = |expected: bool, needle: &str| {
        let output = Command::new("powershell.exe")
            .env_remove("PSModulePath")
            .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
            .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/audit-u01.ps1"))
            .arg("-DbPath")
            .arg(&path)
            .arg("-ConfigPath")
            .arg(&config)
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
    audit(true, "local_violations=0");
    db.execute("UPDATE execution_spans SET provider='anthropic'", [])
        .assert_value();
    audit(false, "forbidden local spans=1");
    db.execute_batch(
        "UPDATE execution_spans SET provider='google'; INSERT INTO cli_probes VALUES ('claude');",
    )
    .assert_value();
    audit(false, "claude probe rows=1");
    db.execute_batch("DELETE FROM cli_probes").assert_value();
    let denied = format!(
        r"\\?\{}",
        dunce::canonicalize(program)
            .assert_value()
            .to_str()
            .assert_value()
            .to_ascii_uppercase()
    );
    db.execute(
        "INSERT INTO agent_transcripts VALUES ('s',0,'meta',?1)",
        [json!({"program":denied}).to_string()],
    )
    .assert_value();
    audit(false, "denied program");
    db.execute("UPDATE agent_transcripts SET line='{'", [])
        .assert_value();
    audit(false, "invalid metadata JSON");
    db.execute("DELETE FROM agent_transcripts", [])
        .assert_value();
    db.execute("UPDATE execution_spans SET runner='fixture-node'", [])
        .assert_value();
    db.execute(
        "INSERT INTO agent_transcripts VALUES ('s',0,'meta',?1)",
        [json!({"transportId":"fixture-node","program":null,"argv":[]}).to_string()],
    )
    .assert_value();
    audit(true, "local_violations=0");
    db.execute(
        "UPDATE agent_transcripts SET line=?1",
        [json!({"transportId":"local","program":null,"argv":[]}).to_string()],
    )
    .assert_value();
    audit(false, "transport ID does not match span");
    db.execute("DELETE FROM agent_transcripts", [])
        .assert_value();
    let mut damaged = policy;
    damaged["policies"]["allowLocalAnthropic"] = json!(true);
    fs::write(config.as_path(), damaged.to_string()).assert_value();
    audit(false, "allowLocalAnthropic must be false");
}
