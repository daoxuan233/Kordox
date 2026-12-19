#![forbid(unsafe_code)]

#[path = "common/lan_bundle.rs"]
mod lan_bundle;
#[path = "common/nested_target.rs"]
mod nested_target;

use arr_cnp::{node::*, rpc::CnpIncoming, types::Effort};
use arr_kernel::transport::wire as controller_wire;
use arr_kernel::transport::wire::wire::{Session, Wire};
use arr_kernel::{paths::AppPaths, storage::Storage};
use lan_bundle::SPAN;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs, net::SocketAddr, path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
};

type Result<T = ()> = std::result::Result<T, Box<dyn std::error::Error>>;
const LAST: &[u8] = b"@@ -1 +1 @@\n-before\n+final hunk\n";

fn patch() -> Vec<u8> {
    let mut bytes = b"diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1,131070 @@\n-before\n".to_vec();
    let tail = b"\ndiff --git a/z b/z\n--- a/z\n+++ b/z\n";
    let line = b"+0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ\n";
    bytes.extend(line.repeat(131_069));
    bytes.push(b'+');
    bytes.resize(8 * 1024 * 1024 - tail.len() - LAST.len(), b'x');
    bytes.extend_from_slice(tail);
    bytes.extend_from_slice(LAST);
    bytes
}

async fn dispatch(root: &Path, address: SocketAddr, pin: &str, prompt: &str) -> Result {
    let controller = controller_wire::load_identity(&root.join("data/cnp/controller.pkcs8"))?;
    let (wire, peer) = Wire::connect(address, &controller, Some(pin)).await?;
    assert!(peer.paired);
    let mut session = Session::new(wire);
    session.check_hello(&peer.node).await?;
    assert_eq!(session.protocol(), "cnp/0.3");
    let consent: ConsentDescription = session.call(CONSENT_DESCRIBE, ()).await?;
    assert!(!consent.granted);
    let consent: ConsentDescription = session
        .call(CONSENT_GRANT, ConsentGrant { confirmed: true })
        .await?;
    assert!(consent.granted);
    let status: RunStatus = session
        .call(
            JOB_CREATE,
            RunStartV3::from_start(
                RunStart {
                    span_id: SPAN.into(),
                    driver_id: "codex".into(),
                    model: "gemini".into(),
                    effort: Effort::High,
                    prompt: prompt.into(),
                    write_scope: WriteScope::ReadOnly,
                    allowed_paths: None,
                    workspace_ref: None,
                },
                None,
            ),
        )
        .await?;
    assert_eq!(status.state, RunState::Running);
    loop {
        let CnpIncoming::Notification(msg) = session.wire.reader.required().await? else {
            return Err("unexpected job frame".into());
        };
        assert_eq!(msg.method, JOB_EVENTS);
        let event: RunEvent = serde_json::from_value(msg.params)?;
        assert_eq!(event.span_id, SPAN);
        assert!(event.error.is_none(), "{:?}", event.error);
        if let Some(exit) = event.exit {
            assert_eq!(exit.code, Some(0));
            return Ok(());
        }
    }
}

async fn read_range(root: &Path, work: &Path, bundle: &Path, original: &[u8]) -> Result {
    let target = nested_target::directory()?;
    let built = Command::new(env!("CARGO"))
        .args(["build", "--locked", "--offline", "-p", "kordox-ctx-mcp"])
        .arg("--target-dir")
        .arg(&target)
        .status()
        .await?;
    assert!(built.success());
    let mut server = Command::new(
        target
            .join("debug")
            .join(format!("kordox-ctx-mcp{}", std::env::consts::EXE_SUFFIX)),
    )
    .arg("--worktree")
    .arg(work)
    .arg("--bundle-root")
    .arg(bundle)
    .arg("--audit")
    .arg(root.join("audit.jsonl"))
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .kill_on_drop(true)
    .spawn()?;
    let mut input = server.stdin.take().ok_or("missing MCP stdin")?;
    let output = server.stdout.take().ok_or("missing MCP stdout")?;
    let mut replies = BufReader::new(output).lines();
    let mut received = Vec::new();
    let mut page = 0;
    loop {
        page += 1;
        let req = json!({"jsonrpc":"2.0", "id":page, "method":"tools/call", "params":{
            "name":"read_range", "arguments":{
                "path":"bundle:changes/review.patch", "start":received.len(), "end":original.len()
            }
        }});
        input.write_all(format!("{req}\n").as_bytes()).await?;
        let line = replies.next_line().await?.ok_or("missing MCP response")?;
        let reply: Value = serde_json::from_str(&line)?;
        assert_eq!(reply["id"], page);
        let part = &reply["result"]["structuredContent"];
        assert_eq!(part["encoding"], "utf-8");
        let content = part["content"].as_str().ok_or("missing page")?;
        assert!(!content.is_empty());
        received.extend_from_slice(content.as_bytes());
        assert!(received.len() <= original.len());
        let next = part.get("nextOffset").ok_or("no pagination metadata")?;
        if next.is_null() {
            break;
        }
        assert_eq!(next.as_u64(), Some(received.len() as u64));
        assert!(received.len() < original.len());
    }
    drop(input);
    assert!(server.wait().await?.success());
    assert!(page > 1 && received.ends_with(LAST));
    assert_eq!(Sha256::digest(&received), Sha256::digest(original));
    assert!(received == original);
    Ok(())
}

#[tokio::test]
async fn resumed_bundle_reaches_r3_by_pointer_and_lossless_mcp_pages() -> Result {
    let tmp = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR"))?;
    let root = dunce::canonicalize(tmp.path())?;
    let data = root.join("data");
    let storage = Storage::init(&AppPaths {
        db_path: data.join("studio.db"),
        log_dir: data.join("logs"),
        config_dir: data.join("config"),
        aliases_path: data.join("aliases.json"),
        temp_dir: data.join("temp"),
        sandbox_work_dir: data.join("sandboxes"),
        data_dir: data,
    })?;
    let driver = root.join(format!("fake-cli{}", std::env::consts::EXE_SUFFIX));
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tools/fake-cli/src/main.rs");
    let built = Command::new("rustc")
        .args(["--edition=2021", "--crate-name", "fake_cli"])
        .arg(src)
        .arg("-o")
        .arg(&driver)
        .status()
        .await?;
    assert!(built.success());
    fs::write(
        root.join("gemini-review.1.jsonl"),
        include_str!("../../../src-tauri/tests/fixtures/orch_scripts/codex.jsonl"),
    )?;
    let original = patch();
    assert_eq!(original.len(), 8 * 1024 * 1024);
    let (mut child, address, pin, bundle, inline) =
        lan_bundle::transfer(&root, storage, original.clone(), Some(&driver)).await?;
    tokio::time::timeout(
        Duration::from_secs(60),
        dispatch(&root, address, &pin, &inline),
    )
    .await??;
    let argv = fs::read_to_string(root.join("review.argv"))?;
    assert!(!argv.is_empty() && argv.len() <= 1024);
    assert!(!argv.contains("diff --git") && !argv.contains("final hunk"));
    let call: Value = serde_json::from_slice(&fs::read(root.join("calls.log"))?)?;
    assert_eq!(call["role"], "gemini-review");
    let received = call["prompt"].as_str().ok_or("missing node prompt")?;
    assert_eq!(received, inline);
    assert!(!received.contains("sha256=") && !received.contains("truncated"));
    let work = dunce::canonicalize(call["cwd"].as_str().ok_or("missing node cwd")?)?;
    let pointer = received
        .lines()
        .find_map(|line| line.strip_prefix("Full context: "))
        .ok_or("missing manifest pointer")?;
    assert!(pointer.len() <= 1024);
    let manifest = work.join(pointer);
    assert_eq!(manifest, bundle.join("MANIFEST.md"));
    assert!(fs::read_to_string(manifest)?.contains("changes/review.patch"));
    let file = fs::read(root.join("review.received"))?;
    assert!(file.ends_with(LAST) && file == original);
    read_range(&root, &work, &bundle, &original).await?;
    child.kill().await?;
    Ok(())
}
