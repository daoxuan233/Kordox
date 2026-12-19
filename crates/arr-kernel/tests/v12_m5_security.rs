#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;

#[path = "../../../tools/test_support/mod.rs"]
mod test_support;
use test_support::AssertValue as _;

use std::{
    collections::BTreeMap,
    fs,
    io::{self, BufRead, Write},
    path::Path,
    time::Duration,
};

use arr_cnp::{
    crypto::sha256,
    error::{AppError, ErrorCode},
    redact::Redactor,
    rpc::{method, CnpRequest, PluginManifest, JSON_RPC_VERSION, PROTOCOL_VERSION},
    types::{PluginState, PluginStatusView},
};
use arr_kernel::{
    aliases::model::EnvStrip,
    export::bundle,
    ids::new_id,
    ipc::dto::{
        DecisionKind, Effort, ExecutionMode, OrchExportReq, Role, RouteMode, RunnerKind,
        TranscriptStream,
    },
    orchestrator::workflow::builtin_layout_design_template,
    paths::AppPaths,
    runner::{contract::RawLine, local_only},
    storage::{
        repo::{
            audit_logs::AuditEntry,
            decisions::NewDecision,
            orchestration::{DecisionWrite, NewRun, RunPatch},
            spans::NewSpan,
            transcripts::TranscriptEntry,
        },
        Storage,
    },
    transport::{SidecarManager, TransportRegistry},
};
use ring::{
    digest,
    signature::{Ed25519KeyPair, KeyPair},
};
use serde_json::{json, Value};

type TestResult = Result<(), Box<dyn std::error::Error>>;

#[tokio::main]
async fn main() -> TestResult {
    if std::env::args().any(|arg| arg == "--mock-sidecar") {
        return Ok(mock_sidecar()?);
    }
    signed_plugins_and_probe_writeback().await?;
    redactor_and_diagnostics()?;
    audit_export_has_no_plaintext_secrets().await?;
    Ok(())
}

async fn signed_plugins_and_probe_writeback() -> TestResult {
    let temp = tempfile::tempdir()?;
    let paths = app_paths(temp.path());
    let storage = Storage::init(&paths)?;
    let root = paths.data_dir.join("plugins");
    let plugin = root.join("fixture");
    fs::create_dir_all(&plugin)?;
    let entrypoint = format!("fixture{}", std::env::consts::EXE_SUFFIX);
    let binary = plugin.join(&entrypoint);
    fs::copy(std::env::current_exe()?, &binary)?;
    let executable = fs::read(&binary)?;
    let digest = digest::digest(&digest::SHA256, &executable);
    let key = Ed25519KeyPair::from_seed_unchecked(&[17; 32]).assert_value();
    let other = Ed25519KeyPair::from_seed_unchecked(&[18; 32]).assert_value();
    let trusted = [key.public_key().as_ref().to_vec()];
    let untrusted = [other.public_key().as_ref().to_vec()];
    let mut manifest = PluginManifest {
        id: "fixture".into(),
        name: format!("Fixture at {}/plugin", private_values()[8]),
        version: "9.9.0".into(),
        protocol_version: PROTOCOL_VERSION.into(),
        protocols: vec![PROTOCOL_VERSION.into()],
        min_core_version: "9.9.0".into(),
        entrypoint,
        args: vec!["--mock-sidecar".into()],
        transports: vec!["fixture-transport".into()],
        capabilities: Default::default(),
        sha256: Some(hex::encode(digest.as_ref())),
        signature: None,
    };
    let sign = |manifest: &mut PluginManifest, hash: &digest::Digest| -> TestResult {
        manifest.signature = Some(hex::encode(
            key.sign(&manifest.signing_payload(hash.as_ref())?),
        ));
        Ok(())
    };
    sign(&mut manifest, &digest)?;
    let scan = |manifest: &PluginManifest,
                trust: &[Vec<u8>],
                allow_unsigned|
     -> Result<(SidecarManager, TransportRegistry), Box<dyn std::error::Error>> {
        fs::write(plugin.join("manifest.json"), serde_json::to_vec(manifest)?)?;
        let (mut registry, _, _) = local_only()
            .with_exec(fake_exec::fixtures(Some(fs::canonicalize(&binary)?)))
            .with_devices(storage.clone(), &paths.data_dir)?;
        let mut manager = SidecarManager::default();
        manager.scan(&root, allow_unsigned, trust, &paths, &mut registry);
        for id in ["local", "ssh", "lan"] {
            assert!(registry.contains(id), "missing built-in transport {id}");
        }
        assert_clean(&serde_json::to_string(
            &manager.list(["fixture-transport"]),
        )?);
        Ok((manager, registry))
    };
    let assert_rejected = |manifest: &PluginManifest, trust: &[Vec<u8>], reason| -> TestResult {
        let (manager, registry) = scan(manifest, trust, false)?;
        assert!(!registry.contains("fixture-transport"));
        let status = plugin_status(&manager);
        assert_eq!(status.state, PluginState::Failed);
        assert!(status.detail.as_deref().assert_value().contains(reason));
        Ok(())
    };

    assert_rejected(&manifest, &untrusted, "trusted Ed25519 key")?;
    let mut changed = manifest.clone();
    changed.sha256 = Some("aa".repeat(32));
    assert_rejected(&changed, &trusted, "SHA-256 did not match")?;
    changed.sha256 = Some("invalid".into());
    assert_rejected(&changed, &trusted, "64 hexadecimal digits")?;
    let mut unsigned = manifest.clone();
    unsigned.signature = None;
    assert_rejected(&unsigned, &trusted, "unsigned")?;
    assert_eq!(
        plugin_status(&scan(&unsigned, &[], true)?.0).state,
        PluginState::Loaded
    );

    let mut incompatible = manifest.clone();
    incompatible.protocol_version = "cnp/99.0".into();
    sign(&mut incompatible, &digest)?;
    assert_rejected(&incompatible, &trusted, "Unsupported CNP protocol version")?;

    let mut invalid = manifest.clone();
    invalid.version = "not-semver".into();
    sign(&mut invalid, &digest)?;
    assert_rejected(&invalid, &trusted, "Invalid plugin version")?;
    invalid.version.clone_from(&manifest.version);
    invalid.min_core_version = "not-semver".into();
    sign(&mut invalid, &digest)?;
    assert_rejected(&invalid, &trusted, "Invalid minimum core version")?;

    let mut tampered = executable.clone();
    tampered.extend_from_slice(b"modified");
    fs::write(&binary, &tampered)?;
    assert_rejected(&manifest, &trusted, "SHA-256 did not match")?;
    let mut forged_digest = manifest.clone();
    forged_digest.sha256 = Some(sha256(&tampered));
    assert_rejected(&forged_digest, &trusted, "trusted Ed25519 key")?;

    fs::write(&binary, &executable)?;
    let (manager, registry) = scan(&manifest, &trusted, false)?;
    assert_eq!(plugin_status(&manager).state, PluginState::Loaded);
    let id = "fixture-transport";
    let probe = || async {
        tokio::time::timeout(Duration::from_secs(10), registry.probe_health(&storage, id)).await
    };
    fs::write(&binary, tampered)?;
    let replaced = probe().await?.err().assert_value();
    assert!(replaced
        .message
        .contains("executable changed after verification"));
    assert_eq!(plugin_status(&manager).state, PluginState::Failed);
    fs::write(&binary, &executable)?;
    assert_eq!(probe().await??[0].online, Some(true));
    fs::write(plugin.join("fail-health"), "")?;
    let error = probe().await?.err().assert_value();
    assert_eq!(error.code, ErrorCode::RemoteUnavailable);
    assert_clean(&error.message);
    let status = plugin_status(&manager);
    assert_eq!(status.state, PluginState::Failed);
    let detail = status.detail.assert_value();
    assert!(detail.contains("Plugin health check failed."));
    assert!(detail.contains("<home>/plugin"));
    assert_clean(&detail);
    let record = storage
        .latest_cli_probe(id, Some(false))
        .await?
        .assert_value();
    assert!(!record.probe.ok);
    assert_clean(&serde_json::to_string(&record.probe.detail)?);
    assert!(registry.get(id)?.cached_health().is_empty());

    fs::remove_file(plugin.join("fail-health"))?;
    assert_eq!(probe().await??[0].online, Some(true));
    assert_eq!(plugin_status(&manager).state, PluginState::Loaded);
    assert!(plugin_status(&manager).detail.is_none());
    Ok(())
}

fn mock_sidecar() -> io::Result<()> {
    let mut output = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let request: CnpRequest = serde_json::from_str(&line?).map_err(io::Error::other)?;
        assert_eq!(request.jsonrpc, JSON_RPC_VERSION);
        assert_eq!(request.method, method::HEALTH);
        assert_eq!(request.params["transportId"], "fixture-transport");
        let mut response = json!({"jsonrpc": JSON_RPC_VERSION, "id": request.id});
        if Path::new("fail-health").exists() {
            let payload = format!(
                "Probe at {}/plugin\n{}",
                private_values()[8],
                private_text()
            );
            response["error"] = json!({
                "code": -32000, "message": payload,
                "data": {
                    "code": "REMOTE_UNAVAILABLE", "message": payload,
                    "detail": { "nested": private_text() }, "retryable": false
                }
            });
        } else {
            response["result"] = json!([{
                "id":"node", "display":"Fixture", "runner":"fixture-transport",
                "enabled":true, "online":true, "agents":[], "providers":[], "runningSpans":0
            }]);
        }
        serde_json::to_writer(&mut output, &response).map_err(io::Error::other)?;
        writeln!(output)?;
        output.flush()?;
    }
    Ok(())
}

fn redactor_and_diagnostics() -> TestResult {
    let redact = Redactor::diagnostics();
    let text = private_text();
    let redacted = redact.text(&text);
    assert_clean(&redacted);
    assert!(redacted.contains("<home>/code"));
    assert!(redacted.contains("fixture-marker"));
    assert_eq!(redact.text(&redacted), redacted);
    let mut value = json!({ private_values()[0].clone(): { "array": [text, { "PaSsWoRd": private_values()[6] }] } });
    redact.value(&mut value);
    assert_eq!(value["<redacted>"]["array"][1]["PaSsWoRd"], "<redacted>");
    assert_clean(&value.to_string());
    let mut pem_lines = json!([
        "-----BEGIN TEST PRIVATE KEY-----",
        private_values()[7],
        "-----END TEST PRIVATE KEY-----",
        "fixture-marker",
    ]);
    redact.value(&mut pem_lines);
    assert_eq!(
        pem_lines,
        json!(["<redacted>", "<redacted>", "<redacted>", "fixture-marker"])
    );
    assert_clean(&redact.text(&format!("directory {:?}", private_values()[8])));
    let escaped = format!(
        r#"dump: {{\"CLIENT_PASSWORD\":\"{}\"}}"#,
        private_values()[6]
    );
    assert_clean(&redact.text(&escaped));
    let powershell = format!("$env:{} = '{}'", "CLI_PASSWORD", private_values()[6]);
    assert_clean(&redact.text(&powershell));

    let error = AppError::new(ErrorCode::InvalidArgument, &text);
    assert_clean(&error.message);
    let mut error: AppError = serde_json::from_value(json!({
        "code": "INVALID_ARGUMENT", "message": text,
        "detail": { "path": private_values()[9] }, "retryable": true
    }))?;
    assert_clean(&error.message);
    assert_clean(&error.detail.as_ref().assert_value().to_string());
    error.message.clone_from(&text);
    error.detail = Some(json!({ "nested": text }));
    assert_clean(&format!("{error:?}"));
    assert_clean(&format!("{error}"));
    assert_clean(&serde_json::to_string(&error)?);
    let rpc_error: arr_cnp::CnpError = error.into();
    assert_clean(&serde_json::to_string(&rpc_error)?);
    Ok(())
}

async fn audit_export_has_no_plaintext_secrets() -> TestResult {
    let temp = tempfile::tempdir()?;
    let root = dunce::canonicalize(temp.path())?;
    let paths = app_paths(&root);
    let source = root.join("project");
    fs::create_dir(&source)?;
    let db = Storage::init(&paths)?;
    let project = db
        .create_project("fixture".into(), source.to_string_lossy().into_owned())
        .await?;
    let session = db.create_session(&project.id, "fixture".into()).await?;
    let text = private_text();
    let run = db
        .create_run(NewRun {
            session_id: session.id,
            user_prompt: "raw prompt excluded".into(),
            refs: vec![],
            mode: RouteMode::Auto,
            execution: ExecutionMode::PlanOnly,
            pins: Default::default(),
            review: Default::default(),
            aliases_revision: "fixture".into(),
            triage: None,
            route: vec![],
        })
        .await?
        .view;
    db.set_turn_reply(&run.turn_id, Some(text.clone()), None)
        .await?;
    db.apply_transition(
        &run.id,
        run.rev,
        RunPatch::default(),
        vec![],
        vec![],
        vec![DecisionWrite::Insert(NewDecision {
            id: new_id(),
            kind: DecisionKind::StepFailure,
            task_card_id: None,
            step_id: None,
            anchor_span_id: None,
            title: text.clone(),
            context: text.clone(),
            options: vec![],
        })],
        vec![],
    )
    .await?;
    // Seed the persisted workflow envelope consumed by the production replay reader.
    let mut workflow = builtin_layout_design_template();
    workflow.description.clone_from(&text);
    rusqlite::Connection::open(&paths.db_path)?.execute(
        "UPDATE orchestration_runs SET pins_json = json_set(pins_json, '$.workflow', json(?1)) WHERE id = ?2",
        rusqlite::params![serde_json::to_string(&workflow)?, run.id],
    )?;
    db.append_audit_log(AuditEntry {
        actor: text.clone(),
        action: "interrupt_whole_run".into(),
        subject_type: Some("run".into()),
        subject_id: Some(run.id.clone()),
        payload: Some(json!({"scope": text})),
    })
    .await?;
    let span = db
        .create_span(NewSpan {
            slot: None,
            seat: None,
            turn_id: run.turn_id,
            parent_span_id: None,
            role: Role::Codex,
            provider: "openai".into(),
            executable: "codex".into(),
            model_alias: "fixture".into(),
            cli_model: "fixture".into(),
            effort: Effort::High,
            exec_node: "local".into(),
            runner: RunnerKind::Local,
            aliases_revision: "fixture".into(),
            parser_caps: Default::default(),
        })
        .await?
        .view;
    let mut lines: Vec<_> = text.lines().map(str::to_owned).collect();
    lines.push(
        json!({ "key": private_values()[0], "env": { "fixture": private_values()[6] } })
            .to_string(),
    );
    db.append_transcript(
        &span.id,
        lines
            .iter()
            .enumerate()
            .map(|(seq, line)| {
                TranscriptEntry::from_raw(
                    seq as u64,
                    RawLine {
                        stream: TranscriptStream::Stdout,
                        received_at: seq as i64,
                        bytes: format!("{line}\n").into_bytes(),
                    },
                )
            })
            .collect(),
    )
    .await?;
    let output = root.join("audit.zip");
    // orch_export_bundle delegates directly to this production exporter.
    let result = bundle(
        &db,
        paths.data_dir,
        EnvStrip::default(),
        OrchExportReq {
            run_id: run.id.clone(),
            output_path: output.to_string_lossy().into_owned(),
        },
    )
    .await?;
    let zip = fs::read(&output)?;
    let entries = extract_stored_zip(&zip);
    assert_eq!(entries.len(), 7);
    assert_eq!(entries.len() as u32, result.files_count);
    let manifest: Value = serde_json::from_slice(entries["manifest.json"])?;
    assert_eq!(manifest["runId"], run.id);
    assert_eq!(sha256(entries["manifest.json"]), result.manifest_sha256);
    for file in manifest["files"].as_array().assert_value() {
        let bytes = entries[file["path"].as_str().assert_value()];
        assert_eq!(file["sha256"], sha256(bytes));
        assert_eq!(file["bytes"], bytes.len());
    }
    for (name, bytes) in entries {
        let contents = std::str::from_utf8(bytes)?;
        assert_clean(name);
        assert_clean(contents);
        assert!(!contents.contains("raw prompt excluded"));
        if name != "manifest.json" {
            assert!(
                contents.contains("fixture-marker"),
                "{name}: missing fixture content"
            );
            assert!(
                contents.contains("<redacted>"),
                "{name}: missing credential redaction"
            );
            assert!(
                contents.contains("<home>/code"),
                "{name}: missing home redaction"
            );
        }
    }
    Ok(())
}

fn extract_stored_zip(mut zip: &[u8]) -> BTreeMap<&str, &[u8]> {
    let mut files = BTreeMap::new();
    while zip.starts_with(b"PK\x03\x04") {
        let u16_at = |at| u16::from_le_bytes(zip[at..at + 2].try_into().assert_value());
        let u32_at = |at| u32::from_le_bytes(zip[at..at + 4].try_into().assert_value());
        assert_eq!(u16_at(8), 0, "stored ZIP entry");
        assert_eq!(u32_at(18), u32_at(22));
        let name_end = 30 + usize::from(u16_at(26));
        let data_start = name_end + usize::from(u16_at(28));
        let data_end = data_start + u32_at(18) as usize;
        let name = std::str::from_utf8(&zip[30..name_end]).assert_value();
        assert!(files.insert(name, &zip[data_start..data_end]).is_none());
        zip = &zip[data_end..];
    }
    assert!(zip.starts_with(b"PK\x01\x02"));
    assert_eq!(&zip[zip.len() - 22..zip.len() - 18], b"PK\x05\x06");
    files
}

fn private_values() -> [String; 10] {
    [
        ["sk-", "proj-0123456789abcdef"].concat(),
        ["sk-", "ant-0123456789abcdef"].concat(),
        ["ghp_", "0123456789abcdef"].concat(),
        ["github_pat_", "0123456789abcdef"].concat(),
        ["AIza", "0123456789abcdef"].concat(),
        "fixture.opaque-bearer.12345".into(),
        "fixture password with spaces".into(),
        "fixture-private-key-body".into(),
        [r"C:\Users\", "M5 Windows User"].concat(),
        ["/Users/", "m5-macos"].concat(),
    ]
}

fn private_text() -> String {
    let [openai, anthropic, github, pat, google, bearer, password, pem, windows, mac] =
        private_values();
    let linux = ["/home/", "m5-linux"].concat();
    format!(
        "fixture-marker {openai} {anthropic} {github} {pat} {google}\n\
         Bearer {bearer}\nCLI_PASSWORD={password:?}\n\
         {windows}\\code\n{mac}/code\n{linux}/code\n\
         -----BEGIN TEST PRIVATE KEY-----\n{pem}\n-----END TEST PRIVATE KEY-----"
    )
}

fn assert_clean(text: &str) {
    for value in private_values().iter().map(String::as_str).chain([
        "M5 Windows User",
        "m5-macos",
        "m5-linux",
        "PRIVATE KEY-----",
    ]) {
        assert!(!text.contains(value), "fixture data leaked");
    }
}

fn plugin_status(manager: &SidecarManager) -> PluginStatusView {
    manager
        .list(["fixture-transport"])
        .into_iter()
        .next()
        .assert_value()
}

fn app_paths(root: &Path) -> AppPaths {
    let data = root.join("data");
    AppPaths {
        data_dir: data.clone(),
        db_path: data.join("test.db"),
        log_dir: data.join("logs"),
        config_dir: data.join("config"),
        aliases_path: data.join("aliases.json"),
        temp_dir: data.join("temp"),
        sandbox_work_dir: data.join("sandbox"),
    }
}
