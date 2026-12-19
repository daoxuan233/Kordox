#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]
#[path = "../../tools/test_support/mod.rs"]
mod test_support;
use test_support::AssertValue as _;

use std::{collections::BTreeMap, fs, path::Path};

use arrangement_studio::{
    aliases::model::EnvStrip,
    export::bundle,
    ipc::dto::{
        AuditLogQueryReq, Effort, ExecutionMode, OrchExportReq, Role, RouteMode, RunnerKind,
        TranscriptStream,
    },
    paths::AppPaths,
    runner::contract::RawLine,
    storage::{
        repo::{
            audit_logs::AuditEntry, orchestration::NewRun, spans::NewSpan,
            transcripts::TranscriptEntry,
        },
        Storage,
    },
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

#[tokio::test]
async fn audit_scope_and_export_preserve_order_integrity_and_redactions() {
    let temp = tempfile::tempdir().assert_value();
    let root = dunce::canonicalize(temp.path()).assert_value();
    let data = root.join("data");
    let source = root.join("project");
    fs::create_dir(&source).assert_value();
    let db = Storage::init(&AppPaths {
        data_dir: data.clone(),
        db_path: data.join("test.db"),
        log_dir: data.clone(),
        config_dir: data.clone(),
        aliases_path: data.join("aliases.json"),
        temp_dir: data.join("temp"),
        sandbox_work_dir: data.join("sandbox-work"),
    })
    .assert_value();
    let project = db
        .create_project("fixture".into(), source.to_string_lossy().into_owned())
        .await
        .assert_value();
    let session = db
        .create_session(&project.id, "fixture".into())
        .await
        .assert_value();
    let run = db
        .create_run(NewRun {
            session_id: session.id.clone(),
            user_prompt: "Do not bundle this raw prompt".into(),
            refs: vec![],
            mode: RouteMode::Auto,
            execution: ExecutionMode::PlanOnly,
            pins: Default::default(),
            review: Default::default(),
            aliases_revision: "fixture".into(),
            triage: None,
            route: vec![],
        })
        .await
        .assert_value()
        .view;
    db.set_turn_reply(&run.turn_id, Some("Final fixture reply".into()), None)
        .await
        .assert_value();
    let span = db
        .create_span(NewSpan {
            slot: None,
            seat: None,
            turn_id: run.turn_id.clone(),
            parent_span_id: None,
            role: Role::Codex,
            provider: "openai".into(),
            executable: "codex".into(),
            model_alias: "sol".into(),
            cli_model: "sol".into(),
            effort: Effort::High,
            exec_node: "local".into(),
            runner: RunnerKind::Local,
            aliases_revision: "fixture".into(),
            parser_caps: Default::default(),
        })
        .await
        .assert_value()
        .view;
    let original = r#"{"type":"text", "text":"keep  these spaces <redacted>"}"#;
    db.append_transcript(
        &span.id,
        [
            original,
            r#"{"env":{"KEY":"hidden-env"},"apiKey":"hidden-key"}"#,
            "OPENAI_API_KEY=hidden-assignment",
            "-----BEGIN PRIVATE KEY-----",
            "hidden-pem",
            "-----END PRIVATE KEY-----",
        ]
        .into_iter()
        .enumerate()
        .map(|(seq, line)| {
            TranscriptEntry::from_raw(
                seq as u64,
                RawLine {
                    stream: TranscriptStream::Stdout,
                    received_at: seq as i64 + 100,
                    bytes: format!("{line}\n").into_bytes(),
                },
            )
        })
        .collect(),
    )
    .await
    .assert_value();
    for (subject, id) in [
        ("span", &span.id),
        ("run", &run.id),
        ("project", &project.id),
    ] {
        db.append_audit_log(AuditEntry {
            actor: "fixture".into(),
            action: "untrusted_payload".into(),
            subject_type: Some(subject.into()),
            subject_id: Some(id.clone()),
            payload: Some(json!({"env": {"TOKEN": "hidden-audit"}})),
        })
        .await
        .assert_value();
    }
    let filter = AuditLogQueryReq {
        project_id: Some(project.id.clone()),
        run_id: Some(run.id.clone()),
        actor: Some("fixture".into()),
        ..Default::default()
    };
    let page = db
        .query_audit_logs(AuditLogQueryReq {
            limit: Some(1),
            ..filter.clone()
        })
        .await
        .assert_value();
    let next = db
        .query_audit_logs(AuditLogQueryReq {
            limit: Some(1),
            offset: Some(1),
            ..filter.clone()
        })
        .await
        .assert_value();
    assert_eq!((page.total, next.total), (2, 2));
    assert!(page.items[0].at > next.items[0].at || page.items[0].id > next.items[0].id);
    assert_eq!(page.items[0].payload, Some(json!({"redacted":true})));
    let empty = db
        .query_audit_logs(AuditLogQueryReq {
            offset: Some(u64::MAX),
            ..filter
        })
        .await
        .assert_value();
    assert!(empty.items.is_empty());
    assert_eq!(empty.total, 2);

    let output = root.join("replay.zip");
    let export = |p: &Path| {
        bundle(
            &db,
            data.clone(),
            EnvStrip::default(),
            OrchExportReq {
                run_id: run.id.clone(),
                output_path: p.to_string_lossy().into_owned(),
            },
        )
    };
    assert!(export(&source.join("bad.zip")).await.is_err());
    assert!(export(&data.join("bad.zip")).await.is_err());
    assert!(export(&root.join("missing/bad.zip")).await.is_err());
    let result = export(&output).await.assert_value();
    let archive = fs::read(&output).assert_value();
    assert_eq!(archive.len() as u64, result.bytes);
    assert!(export(&output).await.is_err());
    assert_eq!(fs::read(&output).assert_value(), archive);
    let files = stored_entries(&archive);
    assert_eq!(files.len() as u32, result.files_count);
    assert_eq!(files.len(), 6);
    let manifest = files["manifest.json"];
    assert_eq!(
        hex::encode(Sha256::digest(manifest)),
        result.manifest_sha256
    );
    let manifest: Value = serde_json::from_slice(manifest).assert_value();
    assert_eq!(manifest["runId"], run.id);
    for f in manifest["files"].as_array().assert_value() {
        let bytes = files[f["path"].as_str().assert_value()];
        assert_eq!(f["sha256"], hex::encode(Sha256::digest(bytes)));
        assert_eq!(f["bytes"], bytes.len());
    }
    assert!(std::str::from_utf8(files["summary.md"])
        .assert_value()
        .contains("Final fixture reply"));
    let board: Value = serde_json::from_slice(files["board_snapshot.json"]).assert_value();
    assert_eq!(board["groups"].as_array().assert_value().len(), 1);
    assert_eq!(board["groups"][0]["runId"], run.id);
    let audit: Value = serde_json::from_slice(files["audit_logs.json"]).assert_value();
    assert_eq!(audit.as_array().assert_value().len(), 2);
    let transcript = std::str::from_utf8(files[format!("transcripts/{}.jsonl", span.id).as_str()])
        .assert_value();
    let lines: Vec<Value> = transcript
        .lines()
        .map(|line| serde_json::from_str(line).assert_value())
        .collect();
    let parsed_line: Value =
        serde_json::from_str(lines[0]["line"].as_str().assert_value()).assert_value();
    let original: Value = serde_json::from_str(original).assert_value();
    assert_eq!(parsed_line, original);
    assert_eq!(lines[0]["seq"], 0);
    assert_eq!(lines[0]["ts"], 100);
    assert_eq!(lines[0]["stream"], "stdout");
    assert_eq!(lines.len(), 6);
    assert!(!String::from_utf8_lossy(&archive).contains("hidden-"));
    assert!(!String::from_utf8_lossy(&archive).contains("Do not bundle this raw prompt"));
    assert_eq!(
        db.query_audit_logs(AuditLogQueryReq {
            run_id: Some(run.id),
            action: Some("orch_export_bundle".into()),
            ..Default::default()
        })
        .await
        .assert_value()
        .total,
        1
    );
}

fn stored_entries(mut archive: &[u8]) -> BTreeMap<&str, &[u8]> {
    let mut files = BTreeMap::new();
    while archive.starts_with(b"PK\x03\x04") {
        let u16_at = |at| u16::from_le_bytes(archive[at..at + 2].try_into().assert_value());
        let u32_at = |at| u32::from_le_bytes(archive[at..at + 4].try_into().assert_value());
        assert_eq!(u16_at(8), 0);
        let size = u32_at(18) as usize;
        assert_eq!(size, u32_at(22) as usize);
        let name_end = 30 + usize::from(u16_at(26));
        let start = name_end + usize::from(u16_at(28));
        let name = std::str::from_utf8(&archive[30..name_end]).assert_value();
        let data = &archive[start..start + size];
        let mut crc = !0u32;
        for byte in data {
            crc ^= u32::from(*byte);
            for _ in 0..8 {
                crc = if crc & 1 != 0 {
                    (crc >> 1) ^ 0xedb8_8320
                } else {
                    crc >> 1
                };
            }
        }
        assert_eq!(u32_at(14), !crc);
        assert!(files.insert(name, data).is_none());
        archive = &archive[start + size..];
    }
    assert!(archive.starts_with(b"PK\x01\x02"));
    assert_eq!(
        &archive[archive.len() - 22..archive.len() - 18],
        b"PK\x05\x06"
    );
    files
}
