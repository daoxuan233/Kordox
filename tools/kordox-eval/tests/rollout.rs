use std::collections::BTreeSet;
use std::error::Error as StdError;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use kordox_eval::{
    load, record, self_check, sha256, validate, Error, RecordOutcome, RecordingPolicy,
    RedactionKey, Rejection, Trace, MAX_FIXTURE_BYTES, MAX_LINE_BYTES, MAX_TRACE_BYTES,
    OSS_RULES_SHA256, REDACTION_VERSION, SECRET_RULES_SHA256,
};
use serde_json::json;

type Result<T = ()> = std::result::Result<T, Box<dyn StdError>>;

const SYNTHETIC: &[u8] = include_bytes!("fixtures/synthetic.jsonl");
const ENABLED: RecordingPolicy = RecordingPolicy {
    enabled_for_project: true,
};

fn entries(dir: &Path) -> Result<BTreeSet<OsString>> {
    Ok(fs::read_dir(dir)?
        .map(|entry| entry.map(|entry| entry.file_name()))
        .collect::<std::io::Result<_>>()?)
}

fn trace() -> Result<Trace> {
    Ok(validate(SYNTHETIC)?)
}

fn synthetic_key() -> RedactionKey {
    RedactionKey::new(&std::array::from_fn(|i| i as u8))
}

fn assert_no_audit(_: Rejection) {
    panic!("unexpected rejection event");
}

#[test]
fn mirror_source_fingerprints() -> Result {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    for (relative, from, to, inclusive, golden) in [
        (
            "scripts/secret-scan.mjs",
            "const rules = [",
            "const decoder",
            false,
            SECRET_RULES_SHA256,
        ),
        (
            "scripts/check-oss-hygiene.mjs",
            "const FORBIDDEN = new RegExp(",
            ");",
            true,
            OSS_RULES_SHA256,
        ),
    ] {
        let script = fs::read_to_string(root.join(relative))?.replace("\r\n", "\n");
        let start = script.find(from).ok_or("rule block start moved")?;
        let end = script[start..].find(to).ok_or("rule block end moved")? + start;
        let end = end + if inclusive { to.len() } else { 0 };
        assert_eq!(sha256(&script.as_bytes()[start..end]), golden,
            "{relative}: rule block changed; resync Rust mirror and corpus before updating the fingerprint");
    }
    Ok(())
}

#[test]
fn selfcheck_rejection_leaves_directory_unchanged_and_audits_once() -> Result {
    let dir = tempfile::tempdir()?;
    fs::write(dir.path().join("existing.jsonl"), SYNTHETIC)?;
    let before = entries(dir.path())?;
    let mut report = Vec::new();
    let mut trace = trace()?;
    let line = trace.records.len() + 2;
    // The fixed OSS rule has no numeric boundary, unlike endpoint redaction.
    let hit = ["fixture-value1", "127", ".0.0.1:18765"].concat();
    trace.records.push(json!({"t":"output","summary":hit}));
    let salt = [b'Z'; 32];
    let key = RedactionKey::new(&salt);
    let observed = record(ENABLED, &key, dir.path(), "new.jsonl", &trace, |event| {
        report.push(event);
        assert_eq!(entries(dir.path()).ok().as_ref(), Some(&before));
    });
    let expected = Rejection {
        rule_id: "oss-local-endpoint-or-user",
        line,
    };
    assert_eq!(observed, Err(Error::Rejected(expected)));
    assert_eq!(report, [expected]);
    assert_eq!(before, entries(dir.path())?);
    assert_eq!(SYNTHETIC, fs::read(dir.path().join("existing.jsonl"))?);
    let diagnostics = format!(
        "{key:?} {observed:?} {report:?} {}",
        Error::Rejected(expected)
    );
    for not_public in [
        hit,
        String::from_utf8(salt.to_vec())?,
        hex::encode(salt),
        "fixture-value".into(),
    ] {
        assert!(!diagnostics.contains(&not_public));
    }
    Ok(())
}

#[test]
fn ambiguous_pem_and_assignment_are_rejected_before_any_write() -> Result {
    let dir = tempfile::tempdir()?;
    let mut trace = trace()?;
    let marker = ["-----", "BEGIN PRIVATE KEY-----"].concat();
    let summary = format!("db_passwd={marker}\nABCD1234");
    let ssh = ["SSH_PRIVATE_KEY", "-----BEGIN OPENSSH PRIVATE KEY-----"].join("=");
    let encrypted = [
        "RSA_PRIVATE_KEY",
        concat!(
            "-----BEGIN RSA PRIVATE KEY-----\n",
            "Proc-Type: 4,ENCRYPTED\nDEK-Info: AES-256-CBC,01234567\n\n",
            "MIIEvQIBADAN\n-----END RSA PRIVATE KEY-----"
        ),
    ]
    .join("=");
    let truncated = ["PRIVATE_KEY", "-----BEGIN PRIVATE KEY----- MIIEvQIBADAN"].join("=");
    let expected = Rejection {
        rule_id: "pem-private-key",
        line: 2,
    };
    for row in [
        json!({"t":"output","summary":summary}),
        json!({"t":"parser","kind":"synthetic","payload":{"lines":[
            ssh, "b3BlbnNzaC1rZXktdjE=", "-----END OPENSSH PRIVATE KEY-----"
        ]}}),
        json!({"t":"output","summary":encrypted}),
        json!({"t":"output","summary":truncated}),
        json!({"t":"output","summary":"db_passwd=-----END PKCS8 PRIVATE KEY-----"}),
    ] {
        trace.records = vec![row];
        let mut report = Vec::new();
        let result = record(
            ENABLED,
            &synthetic_key(),
            dir.path(),
            "new.jsonl",
            &trace,
            |event| report.push(event),
        );
        assert_eq!(result, Err(Error::Rejected(expected)));
        assert_eq!(report, [expected]);
        assert!(entries(dir.path())?.is_empty());
    }
    Ok(())
}

#[test]
fn default_is_off_and_oversize_is_rejected_before_redaction() -> Result {
    let dir = tempfile::tempdir()?;
    let mut trace = trace()?;
    trace.records = vec![json!({"t":"output", "summary": "x".repeat(MAX_LINE_BYTES)})];
    let key = synthetic_key();
    assert_eq!(
        record(
            RecordingPolicy::default(),
            &key,
            dir.path(),
            "new.jsonl",
            &trace,
            assert_no_audit
        )?,
        RecordOutcome::Disabled
    );
    assert_eq!(
        record(
            ENABLED,
            &key,
            dir.path(),
            "new.jsonl",
            &trace,
            assert_no_audit
        ),
        Err(Error::LineTooLong(2))
    );
    trace.records =
        vec![json!({"t":"output", "summary": "x".repeat(15_000)}); MAX_TRACE_BYTES / 15_000 + 1];
    assert_eq!(
        record(
            ENABLED,
            &key,
            dir.path(),
            "new.jsonl",
            &trace,
            assert_no_audit
        ),
        Err(Error::TooLarge)
    );
    assert!(entries(dir.path())?.is_empty());
    Ok(())
}

#[test]
fn clean_trace_persists_only_final_file_and_matches_redaction_golden() -> Result {
    let dir = tempfile::tempdir()?;
    let mut trace = trace()?;
    trace.header.redaction = 99;
    let mail = "analyst@sample.test";
    let home = format!("{}:/{}{}", "X", "Users/", "001synthetic");
    let address = ["10", "299", "0", "1"].join(".");
    let original = "fixture-assignment-body";
    trace
        .records
        .push(json!({"t":"parser","kind":"synthetic","payload":{
            "accountEmail":"Analyst@Sample.Test",
            "device_id":"device-sample", "quotaScope":"quota-sample",
            "other.passwd":original,
            "message":format!("account {mail}; inspect {home}/demo; endpoint {address}:9000")
        }}));
    assert_eq!(
        record(
            ENABLED,
            &synthetic_key(),
            dir.path(),
            "clean.jsonl",
            &trace,
            assert_no_audit
        )?,
        RecordOutcome::Persisted
    );
    assert_eq!(
        entries(dir.path())?,
        BTreeSet::from([OsString::from("clean.jsonl")])
    );
    let path = dir.path().join("clean.jsonl");
    let bytes = fs::read(&path)?;
    let raw = std::str::from_utf8(&bytes)?;
    assert_eq!(self_check(raw), None);
    let clean = validate(&bytes)?;
    assert_eq!(REDACTION_VERSION, 1);
    assert_eq!(clean.header.redaction, 1);
    let payload = &clean.records.last().ok_or("missing synthetic parser")?["payload"];
    assert_eq!(payload["accountEmail"], "acct:b1ac72f2b47faae0c569a086");
    assert_eq!(payload["device_id"], "dev:506b3d9f38d90b7e9e0aa8ba");
    assert_eq!(payload["quotaScope"], "scope:1df519323884ae258dd8d855");
    assert_eq!(payload["other.passwd"], "redacted");
    let message = payload["message"].as_str().ok_or("message missing")?;
    assert!(message.contains("acct:b1ac72f2b47faae0c569a086"));
    assert!(message.contains("<home>/demo"));
    assert!(message.contains("<private endpoint>"));
    for hidden in [
        mail,
        "Analyst@Sample.Test",
        &home,
        &address,
        original,
        "device-sample",
        "quota-sample",
    ] {
        assert!(!raw.contains(hidden));
    }
    let dir2 = tempfile::tempdir()?;
    let other_key = RedactionKey::new(&[7; 32]);
    record(
        ENABLED,
        &other_key,
        dir2.path(),
        "clean.jsonl",
        &trace,
        assert_no_audit,
    )?;
    let other = load(&dir2.path().join("clean.jsonl"))?;
    assert_ne!(other.records.last(), clean.records.last());
    Ok(())
}

#[test]
fn credential_and_endpoint_redaction_golden_on_disk() -> Result {
    let dir = tempfile::tempdir()?;
    let mut trace = trace()?;
    let web = ["https://deploy", ":Tr0ub4dor!x9@example.com/repo"].concat();
    let multi_at = ["https://deploy", ":p@ss$word@example.com/repo"].concat();
    let ssh = ["ssh://git", ":hunter2$$z@git.example.org:22/r"].concat();
    let extra = ["demo://build", ":other*~;=,end@sample.test/path"].concat();
    let address = ["10", "0", "0", "5"].join(".");
    let assignment = format!("db_passwd={address}/s3cretTail");
    let home = ["db_passwd=/", "home/fixture/homeTail"].concat();
    let provider = ["sk-", "0123456789abcdef"].concat();
    let bearer = ["BeArEr", "\t0123456789._~+/-abcd=="].concat();
    let label = "\u{5bc6}\u{94a5}";
    let quoted = format!("db_passwd='{address}/s3cretTail'");
    let nested = json!({"links":[web, ssh, extra], "note":quoted}).to_string();
    trace.records = vec![json!({"t":"parser","kind":"synthetic","payload":{
        "urls":format!("{web} {ssh} {extra}"),
        "multiAt":multi_at,
        "values":[assignment, home, format!("db_passwd={bearer}")],
        "tokens":format!("{label}{provider} {label}{bearer}"),
        "hosts":format!("host {address}, ({address}) {address}."),
        "embedded":nested,
        "keys":{(web.clone()):"link"}
    }})];
    let path = dir.path().join("clean.jsonl");
    fs::write(&path, SYNTHETIC)?;
    assert_eq!(
        record(
            ENABLED,
            &synthetic_key(),
            dir.path(),
            "clean.jsonl",
            &trace,
            assert_no_audit
        )?,
        RecordOutcome::Persisted
    );
    let bytes = fs::read(&path)?;
    let raw = std::str::from_utf8(&bytes)?;
    assert_eq!(self_check(raw), None);
    let clean = validate(&bytes)?;
    assert_eq!(clean.header.redaction, 1);
    assert_eq!(clean.records.len(), 1);
    let payload = &clean.records[0]["payload"];
    let links = [
        "https://[redacted]@example.com/repo",
        "ssh://[redacted]@git.example.org:22/r",
        "demo://[redacted]@sample.test/path",
    ];
    assert_eq!(payload["urls"], links.join(" "));
    assert_eq!(payload["multiAt"], links[0]);
    assert_eq!(payload["keys"][links[0]], "link");
    let values = serde_json::to_value(["db_passwd=redacted"; 3])?;
    assert_eq!(payload["values"], values);
    assert_eq!(
        payload["tokens"],
        format!("{label}redacted {label}redacted")
    );
    assert_eq!(
        payload["hosts"],
        "host <private endpoint>, (<private endpoint>) <private endpoint>."
    );
    let nested: serde_json::Value = serde_json::from_str(
        payload["embedded"]
            .as_str()
            .ok_or("missing embedded JSON")?,
    )?;
    let expected = json!({"links":links,"note":"db_passwd='redacted'"});
    assert_eq!(nested, expected);
    for fragment in [
        "deploy",
        "Tr0ub4dor",
        "x9@",
        "ss$",
        "p@ss",
        "hunter2",
        "$$z",
        "other*",
        "end@",
        "s3cretTail",
        "homeTail",
        "0123456789",
        "abcd==",
        &address,
    ] {
        assert!(!raw.contains(fragment));
    }
    let scan = Command::new("node")
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .args([
            "--input-type=module",
            "--eval",
            r#"
                import assert from 'node:assert/strict';
                import { readFileSync } from 'node:fs';
                import { scanText } from '../../scripts/check-oss-hygiene.mjs';
                assert.equal(scanText('clean.jsonl', readFileSync(0, 'utf8')).length, 0);
            "#,
        ])
        .stdin(fs::File::open(path)?)
        .status()?;
    assert!(scan.success());
    Ok(())
}

#[test]
fn failed_persist_cleans_up_the_temp_file() -> Result {
    let dir = tempfile::tempdir()?;
    fs::create_dir(dir.path().join("blocked.jsonl"))?;
    let before = entries(dir.path())?;
    let result = record(
        ENABLED,
        &synthetic_key(),
        dir.path(),
        "blocked.jsonl",
        &trace()?,
        assert_no_audit,
    );
    assert!(matches!(
        result,
        Err(Error::Io {
            operation: "persist trace",
            ..
        })
    ));
    assert_eq!(entries(dir.path())?, before);
    Ok(())
}

#[test]
fn line_limit_is_bytes_and_disk_reads_are_bounded() -> Result {
    let source = std::str::from_utf8(SYNTHETIC)?;
    let empty = json!({"t":"output","summary":""}).to_string().len();
    let tail = (MAX_LINE_BYTES - empty) / 2;
    let padding = "a".repeat((MAX_LINE_BYTES - empty) % 2);
    let max = format!(
        "{source}{}\n",
        json!({"t":"output", "summary":format!("{padding}{}", "\u{e9}".repeat(tail))})
    );
    validate(max.as_bytes())?;
    let long = format!(
        "{source}{}\n",
        json!({"t":"output", "summary":"\u{e9}".repeat(tail + 1)})
    );
    assert!(matches!(
        validate(long.as_bytes()),
        Err(Error::LineTooLong(10))
    ));
    let tmp = tempfile::NamedTempFile::new()?;
    tmp.as_file().set_len((MAX_TRACE_BYTES + 1) as u64)?;
    assert!(matches!(load(tmp.path()), Err(Error::TooLarge)));
    assert!(MAX_FIXTURE_BYTES >= SYNTHETIC.len());
    let header = trace()?.header;
    assert!(header.synthetic);
    assert_eq!(header.redaction, 1);
    Ok(())
}

#[test]
fn compare_counts_extensions_without_using_their_payload() -> Result {
    let original = std::str::from_utf8(SYNTHETIC)?;
    let extended = format!(
        "{}{}\n{}\n{}\n",
        original.replace("\"graph\"", "\"future-engine\""),
        json!({"t":"event","seq":5,"kind":"future.kind","schemaVersion":1,"payload":{}}),
        json!({"t":"event","seq":6,"kind":"usage.recorded","schemaVersion":9,"payload":{"inputTokens":1000}}),
        json!({"t":"future","payload":{}})
    );
    let trace = validate(extended.as_bytes())?;
    let metrics = trace.metrics();
    assert!(!metrics.engine_known);
    assert_eq!(metrics.pass_rate, Some(1.0));
    assert_eq!(metrics.review_rounds, 1);
    assert_eq!(metrics.decisions, 1);
    assert_eq!(metrics.total_tokens, 15);
    assert_eq!(metrics.cost_micros, 7);
    assert_eq!(metrics.elapsed_ms, Some(125));
    assert_eq!(metrics.event_kinds["usage.recorded"], 2);
    assert_eq!(metrics.event_kinds["future.kind"], 1);
    assert_eq!(metrics.unknown_event_kinds["future.kind"], 1);
    assert_eq!(metrics.unknown_row_types["future"], 1);
    assert_eq!(metrics.newer_schema_events, 1);
    assert_eq!(
        trace.replay_compatibility(),
        Err(Error::Unsupported {
            line: 1,
            field: "engine"
        })
    );
    assert_eq!(
        validate(
            original
                .replace("\"schemaVersion\":1", "\"schemaVersion\":9")
                .as_bytes()
        )?
        .replay_compatibility(),
        Err(Error::Unsupported {
            line: 6,
            field: "event.schemaVersion"
        })
    );
    assert_eq!(
        validate(
            original
                .replace("decision.opened", "future.kind")
                .as_bytes()
        )?
        .replay_compatibility(),
        Err(Error::Unsupported {
            line: 6,
            field: "event.kind"
        })
    );
    assert_eq!(
        validate(format!("{original}{{\"t\":\"future\"}}\n").as_bytes())?.replay_compatibility(),
        Err(Error::Unsupported {
            line: 10,
            field: "row type"
        })
    );
    Ok(())
}

#[test]
fn cli_validates_compares_and_stubs_replay() -> Result {
    let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/synthetic.jsonl");
    let bin = env!("CARGO_BIN_EXE_kordox-eval");
    let valid = Command::new(bin).arg("validate").arg(&fixture).output()?;
    assert_eq!(valid.status.code(), Some(0));
    let usage = Command::new(bin).arg("validate").output()?;
    assert_eq!(usage.status.code(), Some(2));
    assert!(usage.stdout.is_empty());
    let dir = tempfile::tempdir()?;
    let unknown = dir.path().join("unknown.jsonl");
    fs::write(
        &unknown,
        std::str::from_utf8(SYNTHETIC)?.replace("decision.opened", "future.kind"),
    )?;
    let refused = Command::new(bin).arg("replay").arg(unknown).output()?;
    assert_eq!(refused.status.code(), Some(1));
    assert!(refused.stdout.is_empty());
    assert_eq!(
        std::str::from_utf8(&refused.stderr)?.trim(),
        "line 6: unsupported event.kind"
    );
    let comparison = Command::new(bin)
        .arg("compare")
        .arg(&fixture)
        .arg(&fixture)
        .output()?;
    assert_eq!(comparison.status.code(), Some(0));
    let comparison: serde_json::Value = serde_json::from_slice(&comparison.stdout)?;
    assert_eq!(comparison["a"], comparison["b"]);
    let replay = Command::new(bin).arg("replay").arg(&fixture).output()?;
    assert_eq!(replay.status.code(), Some(3));
    assert!(replay.stdout.is_empty());
    assert_eq!(
        std::str::from_utf8(&replay.stderr)?.trim(),
        "统一宿主未就绪（M3-B12）"
    );
    Ok(())
}
