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

use std::{env, fs, io::Read};

use arrangement_studio::{
    aliases::ModelAliasRegistry,
    error::ErrorCode,
    ipc::dto::{CliProbeReq, CliState, PolicyPresetId, PolicyUpdateReq, ProxyEnvState},
    paths::AppPaths,
    runner::probe,
    storage::Storage,
};
use serde_json::{json, Value};

const CONFIG: &str = include_str!("../../config/model-aliases.json");
const CODEX_REPLY: &str = include_str!("fixtures/streams/codex/0.171.0/reply.stdout.jsonl");
const AGY_REPLY: &str = include_str!("fixtures/streams/agy/1.5.16/reply.stdout.jsonl");
const AGY_ERROR: &str = include_str!("fixtures/streams/agy/1.5.16/error.stdout.jsonl");
const AGY_STDERR: &str = include_str!("fixtures/streams/agy/1.5.16/error.stderr.txt");

struct Doctor {
    _temp: tempfile::TempDir,
    paths: AppPaths,
    registry: ModelAliasRegistry,
    storage: Storage,
}

impl Doctor {
    async fn new(config: impl FnOnce(&mut Value)) -> Self {
        let temp = tempfile::tempdir().assert_value();
        let data = temp.path();
        let paths = AppPaths {
            data_dir: data.into(),
            db_path: data.join("doctor.db"),
            log_dir: data.into(),
            config_dir: data.into(),
            aliases_path: data.join("model-aliases.json"),
            temp_dir: data.join("temp"),
            sandbox_work_dir: data.join("sandbox-work"),
        };
        let mut raw: Value = serde_json::from_str(CONFIG).assert_value();
        raw["executables"]["claude"]["localEnabled"] = json!(false);
        raw["executables"]["claude"]["profiles"]
            .as_object_mut()
            .assert_value()
            .remove("sandbox-write");
        raw["roles"]["claude"]["nodes"] = json!([]);
        raw["roles"]["claude"]["default"]["node"] = json!("");
        config(&mut raw);
        fs::write(&paths.aliases_path, serde_json::to_vec(&raw).assert_value()).assert_value();
        let registry = ModelAliasRegistry::watch(&paths.aliases_path, |_| {});
        assert!(
            registry.config().is_ok(),
            "{:?}",
            registry.snapshot().issues.len()
        );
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
        Self {
            _temp: temp,
            paths,
            registry,
            storage,
        }
    }

    fn rows(&self, executable: &str) -> u32 {
        let sql = rusqlite::Connection::open(&self.paths.db_path).assert_value();
        sql.query_row(
            "SELECT count(*) FROM cli_probes WHERE executable = ?1",
            [executable],
            |row| row.get(0),
        )
        .assert_value()
    }
}

fn child_args(test: &str) -> Value {
    json!(["--exact", test, "--ignored", "--nocapture"])
}

fn replay(raw: &mut Value) {
    let program = dunce::canonicalize(env::current_exe().assert_value()).assert_value();
    for (exe, model, parser, models) in [
        ("agy", "probe_child_error", "agy-stream-json", true),
        ("codex", "probe_child_ok", "codex-exec-json", false),
    ] {
        let executable = &mut raw["executables"][exe];
        executable["command"] = json!(program);
        executable["probe"]["versionArgs"] = child_args("probe_child_version");
        if models {
            executable["probe"]["listModelsArgs"] = child_args("probe_child_models");
        }
        executable["invoke"] = json!({
            "baseArgs": child_args("{cliModel}"), "effortDelivery": "model-suffix",
            "effortArgs": [], "prompt": {"mode":"stdin","closeStdin":true}, "parser":parser,
        });
        executable["profiles"]["readonly-chat"]["extraArgs"] = json!([]);
        // The test child replaces the controlled Codex invocation entirely.
        executable["profiles"]
            .as_object_mut()
            .assert_value()
            .remove("sandbox-write");
        for alias in raw["aliases"].as_object_mut().assert_value().values_mut() {
            if alias["executable"] == exe {
                for effort in alias["efforts"].as_object_mut().assert_value().values_mut() {
                    effort["cliModel"] = json!(model);
                }
            }
        }
    }
    // Put one real catalogue ID back to exercise the missing-vs-unconfigured diff.
    raw["aliases"]["argon"]["efforts"]["low"]["cliModel"] = json!("gemini-4-argon-low");
    raw["aliases"]["hydrogen"]["efforts"]["low"]["cliModel"] = json!("probe_child_agy_ok");
    raw["executables"]["agy"]["env"]["set"]["HTTPS_PROXY"] =
        json!("http://doctor-secret.invalid:8080");
    let mut disabled = raw["executables"]["codex"].clone();
    disabled["enabled"] = json!(false);
    raw["executables"]["disabled-local"] = disabled;
}

#[tokio::test]
async fn replay_records_doctor_results_only_for_enabled_local_executables() {
    let doctor = Doctor::new(replay).await;
    assert!(probe::status(&doctor.registry, &doctor.storage)
        .await
        .assert_value()
        .iter()
        .all(|row| row.last_probe_at.is_none()));
    let passive = probe::refresh(
        &exec::services(),
        &doctor.registry,
        &doctor.storage,
        CliProbeReq {
            confirm: None,
            live: false,
            executables: None,
        },
    )
    .await
    .assert_value();
    assert_eq!(
        passive
            .iter()
            .map(|row| row.executable.as_str())
            .collect::<Vec<_>>(),
        ["agy", "codex"]
    );
    assert!(passive
        .iter()
        .all(|row| row.ok && row.version.as_deref() == Some("1.5.16")));
    let record = doctor
        .storage
        .latest_cli_probe("agy", Some(false))
        .await
        .assert_value()
        .assert_value();
    let detail = record.probe.detail.assert_value();
    assert!(detail["modelDiff"]["missing"]
        .as_array()
        .assert_value()
        .iter()
        .any(|id| id == "probe_child_error"));
    assert_eq!(
        detail["modelDiff"]["unconfigured"],
        json!(["gemini-addon-high"])
    );
    assert_eq!(
        detail["modelDiff"]["byAlias"]["argon"],
        json!({"listed": 1, "configured": 3})
    );
    assert!(detail["proxyKeys"]
        .as_array()
        .assert_value()
        .iter()
        .any(|key| key == "HTTPS_PROXY"));
    assert!(!detail.to_string().contains("doctor-secret"));

    let live = probe::refresh(
        &exec::services(),
        &doctor.registry,
        &doctor.storage,
        CliProbeReq {
            confirm: None,
            live: true,
            executables: None,
        },
    )
    .await
    .assert_value();
    assert_eq!(live.len(), 2);
    assert_eq!(
        live[0].error_code.as_deref(),
        Some("AGY_PROXY_PRECONDITION")
    );
    assert!(live[1].ok);
    let agy = doctor
        .storage
        .latest_cli_probe("agy", Some(true))
        .await
        .assert_value()
        .assert_value()
        .probe;
    let codex = doctor
        .storage
        .latest_cli_probe("codex", Some(true))
        .await
        .assert_value()
        .assert_value()
        .probe;
    let agy_checks = agy.detail.as_ref().assert_value()["liveChecks"]
        .as_array()
        .assert_value();
    assert_eq!(agy_checks.len(), 17);
    let mut agy_successes = agy_checks.iter().filter(|check| check["ok"] == true);
    let success = agy_successes.next().assert_value();
    assert_eq!(success["alias"], "hydrogen");
    assert_eq!(success["effort"], "low");
    assert!(agy_successes.next().is_none());
    assert_eq!(
        codex.detail.as_ref().assert_value()["liveChecks"]
            .as_array()
            .assert_value()
            .len(),
        6
    );
    assert!(!agy
        .detail
        .assert_value()
        .to_string()
        .contains("<AGY_CONVERSATION_ID>"));
    assert!(!codex
        .detail
        .assert_value()
        .to_string()
        .contains("<CODEX_THREAD_ID>"));
    let statuses = probe::status(&doctor.registry, &doctor.storage)
        .await
        .assert_value();
    let status = |id| {
        statuses
            .iter()
            .find(|row| row.executable == id)
            .assert_value()
    };
    assert_eq!(status("agy").proxy_env, ProxyEnvState::Present);
    assert_eq!(status("agy").state, CliState::Error);
    assert_eq!(status("codex").state, CliState::Ready);
    assert!(!status("claude").local_enabled);
    assert_eq!(
        status("claude").disabled_reason.as_deref(),
        Some("Disabled")
    );
    assert!(status("claude").resolved_path.is_none());
    assert!(status("claude").last_probe_at.is_none());

    for live in [false, true] {
        let req = CliProbeReq {
            confirm: None,
            live,
            executables: Some(vec!["claude".into(), "disabled-local".into()]),
        };
        assert!(
            probe::refresh(&exec::services(), &doctor.registry, &doctor.storage, req)
                .await
                .assert_value()
                .is_empty()
        );
    }
    assert_eq!(doctor.rows("claude"), 0);
    assert_eq!(doctor.rows("disabled-local"), 0);
    assert_eq!(doctor.rows("codex"), 2);
}

#[tokio::test]
async fn placement_denies_an_explicit_probe_before_launch() {
    let doctor = Doctor::new(replay).await;
    doctor.storage.confirm_policy(PolicyUpdateReq {
        confirm: None,
        id: PolicyPresetId::Custom,
        rules: Some(serde_json::from_value(json!({"placementRules":[{
            "id":"block-local-probe", "enabled":true, "selector":{"executable":"codex","deviceScope":"local"},
            "effect":"deny", "origin":"user",
        }]})).assert_value()),
        passthrough_allowlist: None,
    }).await.assert_value();
    let req = CliProbeReq {
        confirm: None,
        live: true,
        executables: Some(vec!["codex".into()]),
    };
    let result = probe::refresh(&exec::services(), &doctor.registry, &doctor.storage, req)
        .await
        .assert_value();
    assert_eq!(
        result[0].error_code.as_deref(),
        Some("PLACEMENT_RULE_DENIED")
    );
    assert!(result[0].version.is_none());
    let record = doctor
        .storage
        .latest_cli_probe("codex", Some(true))
        .await
        .assert_value()
        .assert_value();
    assert_eq!(
        record.probe.detail.assert_value()["placement"]["ruleId"],
        "block-local-probe"
    );
}

#[tokio::test]
async fn over_budget_does_not_start_or_record_probes() {
    let doctor = Doctor::new(|raw| {
        replay(raw);
        for i in 0..12 {
            raw["aliases"][format!("extra-{i}")] = raw["aliases"]["sol"].clone();
        }
    })
    .await;
    let error = probe::refresh(
        &exec::services(),
        &doctor.registry,
        &doctor.storage,
        CliProbeReq {
            confirm: None,
            live: true,
            executables: None,
        },
    )
    .await
    .err()
    .assert_value();
    assert_eq!(error.code, ErrorCode::InvalidArgument);
    assert_eq!(doctor.rows("codex"), 0);
    assert_eq!(doctor.rows("agy"), 0);
    assert_eq!(doctor.rows("claude"), 0);
}

#[cfg(windows)]
#[tokio::test]
async fn native_cli_in_ampersand_path_passes_passive_probe() {
    use arrangement_studio::ipc::dto::ProgramKind;

    let dir = tempfile::tempdir().assert_value();
    let native = dir.path().join("R&D fixture.exe");
    fs::copy(env::current_exe().assert_value(), &native).assert_value();
    let doctor = Doctor::new(|raw| {
        replay(raw);
        raw["executables"]["codex"]["command"] = json!(native);
    })
    .await;
    let result = probe::refresh(
        &exec::services(),
        &doctor.registry,
        &doctor.storage,
        CliProbeReq {
            confirm: None,
            live: false,
            executables: Some(vec!["codex".into()]),
        },
    )
    .await
    .assert_value();
    assert!(result[0].ok);
    assert_eq!(result[0].program_kind, Some(ProgramKind::Exe));
    assert_eq!(result[0].version.as_deref(), Some("1.5.16"));
}

#[cfg(windows)]
#[tokio::test]
async fn unsafe_batch_shim_is_reported_without_running() {
    use arrangement_studio::ipc::dto::ProgramKind;

    let dir = tempfile::tempdir().assert_value();
    for (suffix, kind) in [("cmd", ProgramKind::Cmd), ("bat", ProgramKind::Bat)] {
        let shim = dir.path().join(format!("not(safe)!.{suffix}"));
        fs::write(&shim, "@echo 1.5.16\r\n").assert_value();
        let doctor = Doctor::new(|raw| raw["executables"]["codex"]["command"] = json!(shim)).await;
        let req = CliProbeReq {
            confirm: None,
            live: false,
            executables: Some(vec!["codex".into()]),
        };
        let result = probe::refresh(&exec::services(), &doctor.registry, &doctor.storage, req)
            .await
            .assert_value();
        assert_eq!(result[0].error_code.as_deref(), Some("UNSAFE_ARGUMENT"));
        assert_eq!(result[0].program_kind, Some(kind));
        let resolved = dunce::canonicalize(&shim).assert_value();
        assert_eq!(
            result[0].resolved_path.as_deref(),
            Some(resolved.to_str().assert_value())
        );
        assert!(result[0].version.is_none());
        assert_eq!(doctor.rows("claude"), 0);
    }
}

fn assert_probe_cwd() {
    assert!(env::current_dir()
        .assert_value()
        .read_dir()
        .assert_value()
        .next()
        .is_none());
    assert!(!env::vars_os().any(|(key, _)| {
        let key = key.to_string_lossy().to_ascii_uppercase();
        key.ends_with("_API_KEY") || key == "ANTHROPIC_AUTH_TOKEN"
    }));
}

fn assert_prompt_eof() {
    assert_probe_cwd();
    let mut prompt = String::new();
    std::io::stdin().read_to_string(&mut prompt).assert_value();
    assert_eq!(prompt, "Reply with exactly: OK");
}

#[test]
#[ignore = "child process for Doctor replay"]
fn probe_child_version() {
    assert_probe_cwd();
    println!("\n1.5.16");
}

#[test]
#[ignore = "child process for Doctor replay"]
fn probe_child_models() {
    assert_probe_cwd();
    println!("\ngemini-4-argon-low\tArgon\ngemini-addon-high\tExtra");
}

#[test]
#[ignore = "child process for Doctor replay"]
fn probe_child_ok() {
    assert_prompt_eof();
    println!("\n{CODEX_REPLY}");
}

#[test]
#[ignore = "child process for Doctor replay"]
fn probe_child_agy_ok() {
    assert_prompt_eof();
    println!("\n{AGY_REPLY}");
}

#[test]
#[ignore = "child process for Doctor replay"]
fn probe_child_error() {
    assert_prompt_eof();
    println!("\n{AGY_ERROR}");
    eprintln!("{AGY_STDERR}");
    std::process::exit(3);
}
