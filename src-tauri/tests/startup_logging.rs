#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]
#[path = "../../tools/test_support/mod.rs"]
mod test_support;
use test_support::AssertValue as _;

use std::fs;

#[test]
fn creates_log_directory_on_first_start() {
    let root = tempfile::tempdir().assert_value();
    let logs = root.path().join("logs");
    let guard = arrangement_studio::logging::init(&logs).assert_value();
    tracing::info!(target: "arrangement_studio::startup_logging", "startup smoke");
    drop(guard);

    let mut entries = fs::read_dir(logs).assert_value();
    let log = entries.next().assert_value().assert_value().path();
    assert!(entries.next().is_none());
    assert!(fs::read_to_string(log)
        .assert_value()
        .contains("startup smoke"));
}
