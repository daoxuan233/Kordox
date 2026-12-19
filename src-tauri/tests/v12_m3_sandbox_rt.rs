#![cfg(feature = "mod-sandbox")]
use arr_sandbox::{environment::verifier_home, FsStrength, NetNeed};
use std::{env, process::Command};
type Result = std::result::Result<(), Box<dyn std::error::Error>>;

#[test]
fn explicit_network_requests_come_only_from_a_valid_frozen_manifest() -> Result {
    let plain = "version = 1\n[defaults]\nmode = 'skip'\n";
    let (body, needs) = arrangement_studio::decode_verifier_profile(plain)?;
    assert_eq!(body, plain);
    assert!(needs.package_sources.is_empty() && !needs.local_sockets);
    let (body, needs) = arrangement_studio::decode_verifier_profile(&format!(
        "{plain}[sandbox]\npackage_sources = ['packages.example']\nlocal_sockets = true\n"
    ))?;
    assert!(needs.local_sockets);
    assert_eq!(needs.package_sources, ["packages.example"]);
    assert!(!body.contains("sandbox"));
    for invalid in ["any = true", "local_sockets = 1", "package_sources = ['*']"] {
        assert!(arrangement_studio::decode_verifier_profile(&format!(
            "{plain}[sandbox]\n{invalid}"
        ))
        .is_err());
    }
    Ok(())
}
#[test]
fn child_echo() {
    if env::var_os("B20_HOST_CHILD").is_some() {
        assert!(env::var_os("SSH_AUTH_SOCK").is_none());
        assert!(env::var_os("PRIVATE_API_TOKEN").is_none());
        let home = std::path::PathBuf::from(env::var_os("HOME").unwrap_or_default());
        assert!(home.is_absolute() && home.is_dir());
        assert!(home
            .parent()
            .is_some_and(|p| p.ends_with("sandbox-home/verify")));
        assert!(std::fs::write("receipt", home.as_os_str().as_encoded_bytes()).is_ok());
    }
    if env::var_os("B20_ECHO").is_some() {
        assert!(env::var_os("SSH_AUTH_SOCK").is_none());
        assert!(env::var_os("HTTP_PROXY").is_none());
        assert_eq!(env::var_os("HOME"), env::var_os("B20_ECHO"));
        assert!(
            std::path::PathBuf::from(env::var_os("TMPDIR").unwrap_or_default())
                .starts_with(env::var_os("HOME").unwrap_or_default())
        );
        println!("isolated-child-ok");
    }
}
#[test]
fn rt11_environment_reaches_a_real_child_and_home_is_removed() -> Result {
    let data = tempfile::tempdir()?;
    let home = verifier_home(data.path(), "echo")?;
    let root = home.path().to_owned();
    assert_eq!(std::fs::read_dir(&root)?.count(), 0);
    let policy = arr_kernel::verification::verifier_policy(data.path(), &root, vec![], false);
    assert_eq!(policy.min_fs, FsStrength::Standard);
    assert_eq!(policy.net, NetNeed::Offline);
    let env = arr_sandbox::environment::env_plan(
        &policy,
        &serde_json::from_value(serde_json::json!({"inherit":false,"set":{},"remove":[]}))?,
        &Default::default(),
        &Default::default(),
        None,
        None,
    )?;
    assert!(!env.inherit);
    let out = Command::new(env::current_exe()?)
        .args(["--exact", "child_echo", "--nocapture"])
        .env_clear()
        .envs(env.set)
        .env("B20_ECHO", &root)
        .output()?;
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(String::from_utf8_lossy(&out.stdout).contains("isolated-child-ok"));
    drop(home);
    assert!(!root.exists());
    Ok(())
}
#[tokio::test]
async fn separate_verifier_homes_clean_up_after_error_and_cancellation() -> Result {
    let data = tempfile::tempdir()?;
    let home = verifier_home(data.path(), "first")?;
    assert!(verifier_home(data.path(), "first").is_err());
    let second = verifier_home(data.path(), "second")?;
    let path = second.path().to_owned();
    let task = tokio::spawn(async move {
        let _guard = second;
        std::future::pending::<()>().await;
    });
    task.abort();
    assert!(task.await.is_err());
    assert!(!path.exists());
    assert!(home.path().exists());
    let policy = arr_kernel::verification::verifier_policy(
        data.path(),
        home.path(),
        vec!["packages.example".into()],
        true,
    );
    assert!(policy.local_sockets && matches!(policy.net, NetNeed::Proxy { .. }));
    assert_eq!(policy.min_fs, FsStrength::Strong);
    Ok(())
}
#[cfg(feature = "mod-drivers")]
#[tokio::test]
async fn rt13_without_admission_never_starts_verifier() -> Result {
    use arr_kernel_api::exec::{ProcessLauncher, SpawnSpec};
    let launcher = arr_sandbox::SandboxedLauncher::new(std::sync::Arc::new(
        arr_drivers::runner::supervisor::ProcessSupervisor::new()?,
    ));
    let mut spec = SpawnSpec::new(
        env::current_exe()?.canonicalize()?,
        env::current_dir()?,
        serde_json::from_value(serde_json::json!({"inherit":false,"set":{},"remove":[]}))?,
    );
    spec.verify_direct = true;
    spec.args = vec!["--exact".into(), "child_echo".into()];
    assert!(launcher.spawn(spec).await.is_err());
    Ok(())
}

#[cfg(feature = "mod-drivers")]
#[tokio::test]
async fn registered_host_enforces_isolation_on_each_real_verifier_attempt() -> Result {
    use arr_kernel_api::exec::{ProcessLauncher, SpawnSpec};
    use arr_sandbox::{HostSandbox, SandboxedLauncher};
    use std::{fs, sync::Arc};
    let root = tempfile::tempdir()?;
    let data = root.path().canonicalize()?;
    let work = data.join("work");
    fs::create_dir(&work)?;
    let program = env::current_exe()?.canonicalize()?;
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    let host = {
        // cargo build -p arr-sandbox --bins installs beside the app, not under deps/.
        let bin = program
            .parent()
            .and_then(std::path::Path::parent)
            .ok_or("bin")?;
        let name = if cfg!(target_os = "macos") {
            "kordox-seatbelt"
        } else {
            "kordox-sandbox-exec"
        };
        HostSandbox::new(bin.join(name).canonicalize()?)
    };
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let host = HostSandbox;
    let executable = program.clone();
    let launcher = SandboxedLauncher::new(Arc::new(
        arr_drivers::runner::supervisor::ProcessSupervisor::new()?,
    ))
    .with_host(Arc::new(host), move |cwd, attempt| {
        let home = verifier_home(&data, attempt).map_err(|_| {
            arr_kernel_api::AppError::new(
                arr_kernel_api::ErrorCode::SandboxViolation,
                "verifier home",
            )
        })?;
        let mut policy = arr_kernel::verification::verifier_policy(cwd, home.path(), vec![], false);
        policy.read_roots.push(executable.clone());
        Ok((policy, home))
    });
    let receipt = work.join("receipt");
    for _ in 0..2 {
        let mut spec = SpawnSpec::new(
            program.clone(),
            work.clone(),
            serde_json::from_value(serde_json::json!({
                "inherit":true, "remove":[], "set":{"B20_HOST_CHILD":"1","SSH_AUTH_SOCK":"bait","PRIVATE_API_TOKEN":"bait"}
            }))?,
        );
        spec.verify_direct = true;
        spec.args = vec!["--exact".into(), "child_echo".into(), "--nocapture".into()];
        let result = launcher.spawn(spec).await;
        if cfg!(any(target_os = "macos", target_os = "linux")) {
            let mut child = result?;
            let mut lines = child.lines().ok_or("missing output")?;
            while let Some(line) = lines.recv().await {
                line?;
            }
            assert_eq!(child.wait().await?.code, Some(0));
            let home = std::path::PathBuf::from(fs::read_to_string(&receipt)?);
            assert!(home.is_dir());
            drop(child);
            assert!(!home.exists());
            fs::remove_file(&receipt)?;
        } else {
            assert!(result.is_err() && !receipt.exists());
        }
        assert_eq!(
            fs::read_dir(root.path().join("sandbox-home/verify"))?.count(),
            0
        );
    }
    Ok(())
}
