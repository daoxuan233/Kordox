#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]
#[path = "../../tools/test_support/mod.rs"]
mod test_support;
use test_support::AssertValue as _;

use std::{
    fs,
    io::Write,
    path::Path,
    sync::mpsc,
    time::{Duration, Instant},
};

use arrangement_studio::{
    aliases::ModelAliasRegistry,
    error::ErrorCode,
    ipc::dto::{IssueLevel, Role},
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const BASELINE: &[u8] = include_bytes!("fixtures/aliases/baseline-v2.0.json");

fn config(revision: &str) -> Value {
    let mut config: Value = serde_json::from_slice(BASELINE).assert_value();
    config["revision"] = json!(revision);
    config
}

fn publish(path: &Path, config: &Value) -> Vec<u8> {
    let bytes = serde_json::to_vec(config).assert_value();
    let mut pending = tempfile::NamedTempFile::new_in(path.parent().assert_value()).assert_value();
    pending.write_all(&bytes).assert_value();
    pending.persist(path).assert_value();
    bytes
}

#[test]
fn directory_watch_reloads_renamed_files_and_preserves_the_last_good_snapshot() {
    let root = tempfile::tempdir().assert_value();
    let path = root.path().join("model-aliases.json");
    let (tx, rx) = mpsc::channel();
    let registry = ModelAliasRegistry::watch(&path, move |event| tx.send(event).assert_value());
    assert_eq!(
        registry.config().err().assert_value().code,
        ErrorCode::ConfigNotFound
    );
    assert!(!path.exists());

    let deadline = Duration::from_secs(1);
    let first = config("r1");
    let start = Instant::now();
    let first_bytes = publish(&path, &first);
    let event = rx
        .recv_timeout(deadline.saturating_sub(start.elapsed()))
        .assert_value();
    assert!(event.data.ok);
    assert_eq!(event.data.revision, "r1");
    let pinned = registry.config().assert_value();
    let snapshot = registry.snapshot();
    assert_eq!(
        snapshot.source_sha256,
        hex::encode(Sha256::digest(first_bytes))
    );

    let mut invalid = config("bad");
    invalid["roles"]["claude"]["nodes"] = json!(["remote-a", "local"]);
    let start = Instant::now();
    let invalid_bytes = publish(&path, &invalid);
    let event = rx
        .recv_timeout(deadline.saturating_sub(start.elapsed()))
        .assert_value();
    assert!(!event.data.ok);
    assert_eq!(event.data.revision, "r1");
    assert!(event.data.issues.iter().any(|issue| issue.rule == "V-19"));
    assert_eq!(registry.snapshot().source_sha256, snapshot.source_sha256);
    assert_eq!(registry.snapshot().loaded_at, snapshot.loaded_at);
    assert_eq!(
        registry.reload().err().assert_value().code,
        ErrorCode::ConfigInvalid
    );
    assert_eq!(fs::read(&path).assert_value(), invalid_bytes);

    let start = Instant::now();
    let second_bytes = publish(&path, &config("r2"));
    let event = rx
        .recv_timeout(deadline.saturating_sub(start.elapsed()))
        .assert_value();
    assert!(event.data.ok);
    assert_eq!(event.data.revision, "r2");
    let snapshot = registry.snapshot();
    assert_eq!(
        snapshot.source_sha256,
        hex::encode(Sha256::digest(&second_bytes))
    );
    assert_eq!(pinned.revision, "r1");
    assert_eq!(registry.config().assert_value().revision, "r2");

    publish(&path, &config("r2"));
    assert!(
        rx.recv_timeout(Duration::from_millis(450)).is_err(),
        "a byte-identical save must not emit"
    );
    assert_eq!(registry.snapshot().loaded_at, snapshot.loaded_at);
    assert_eq!(fs::read(path).assert_value(), second_bytes);
}

#[test]
fn scheme_y_loads_with_a_disabled_role_and_no_node_fallback() {
    let root = tempfile::tempdir().assert_value();
    let path = root.path().join("model-aliases.json");
    let mut config = config("scheme-y");
    config["nodes"]["remote-a"]["enabled"] = json!(false);
    publish(&path, &config);
    let registry = ModelAliasRegistry::watch(&path, |_| {});
    let snapshot = registry.snapshot();
    assert_eq!(snapshot.revision, "scheme-y");
    assert!(snapshot.issues.iter().any(|issue| issue.rule == "V-08"
        && issue.level == IssueLevel::Warning
        && issue.path == "/roles/claude/default"));
    let role = snapshot
        .roles
        .iter()
        .find(|role| role.id == Role::Claude)
        .assert_value();
    assert!(!role.available);
    assert!(role.unavailable_reason.is_some());
    assert_eq!(
        registry
            .config()
            .assert_value()
            .resolve(Role::Claude, None, None, None)
            .err()
            .assert_value()
            .code,
        ErrorCode::NodeUnavailable
    );
}
