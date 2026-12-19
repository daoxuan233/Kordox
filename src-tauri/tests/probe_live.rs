#![cfg(feature = "mod-drivers")]
#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]
#[path = "support/exec.rs"]
mod exec;

#[path = "../../crates/arr-kernel/tests/support/policy.rs"]
mod policy_fixture;
use policy_fixture::PolicyFixture as _;

#[path = "../../tools/test_support/mod.rs"]
mod test_support;
use test_support::AssertValue as _;

use std::{env, path::Path};

use arrangement_studio::{
    aliases::ModelAliasRegistry,
    ipc::dto::{CliProbeReq, CliState, PolicyPresetId, PolicyUpdateReq},
    paths::AppPaths,
    runner::probe,
    storage::Storage,
};

#[tokio::test]
#[ignore = "requires authenticated local CLIs and consumes live quota"]
async fn configured_local_matrix() {
    if env::var("ARR_LIVE_CLI").as_deref() != Ok("1") {
        eprintln!("Skipped: set ARR_LIVE_CLI=1 to opt in");
        return;
    }
    let temp = tempfile::tempdir().assert_value();
    let data = temp.path();
    let config = Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/model-aliases.json");
    let paths = AppPaths {
        data_dir: data.into(),
        db_path: data.join("doctor.db"),
        log_dir: data.into(),
        config_dir: data.into(),
        aliases_path: config,
        temp_dir: data.join("temp"),
        sandbox_work_dir: data.join("sandbox-work"),
    };
    let registry = ModelAliasRegistry::watch(&paths.aliases_path, |_| {});
    let storage = Storage::init(&paths).assert_value();
    storage
        .confirm_policy(PolicyUpdateReq {
            confirm: None,
            id: PolicyPresetId::Strict,
            rules: None,
            passthrough_allowlist: None,
        })
        .await
        .assert_value();
    // Limit an evidence run to one transport when another has a known host-side failure.
    let executables = env::var("ARR_LIVE_CLI_EXECUTABLES")
        .ok()
        .map(|names| names.split(',').map(str::trim).map(str::to_owned).collect());
    let req = CliProbeReq {
        confirm: None,
        live: true,
        executables,
    };
    let results = probe::refresh(&exec::services(), &registry, &storage, req)
        .await
        .assert_value();
    assert!(!results.is_empty(), "no local executable selected");
    for result in &results {
        let record = storage
            .latest_cli_probe(&result.executable, Some(true))
            .await
            .assert_value()
            .assert_value();
        let detail = record.probe.detail.assert_value();
        eprintln!(
            "{} {} {}",
            result.executable,
            result.version.as_deref().unwrap_or("(unresolved)"),
            detail["liveChecks"],
        );
        if let Some(summary) = &result.detail {
            eprintln!("{summary}");
        }
    }
    let statuses = probe::status(&registry, &storage).await.assert_value();
    for result in &results {
        assert!(result.ok, "{}: {:?}", result.executable, result.detail);
        let status = statuses
            .iter()
            .find(|status| status.executable == result.executable)
            .assert_value();
        assert_eq!(status.state, CliState::Ready);
    }
}
