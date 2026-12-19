#![forbid(unsafe_code)]
#![deny(deprecated_safe_2024)]
#![deny(clippy::unwrap_used, clippy::expect_used)]

use arr_sandbox::{
    environment::{cli_state_dir, deny_roots, env_plan, read_roots, verifier_home, InheritedEnv},
    FsStrength, NetNeed, SandboxPolicy,
};
use arr_types::execution::EnvPlan;
use std::{
    collections::BTreeMap,
    fs,
    net::{Ipv4Addr, SocketAddr},
    path::Path,
};

type Result = std::result::Result<(), Box<dyn std::error::Error>>;

fn policy(base: &Path) -> SandboxPolicy {
    SandboxPolicy {
        read_roots: vec![],
        write_roots: vec![],
        deny_roots: vec![],
        home: base.join("managed"),
        state_dir: Some(base.join("state")),
        env_allow: vec![],
        net: NetNeed::Offline,
        local_sockets: false,
        min_fs: FsStrength::Standard,
    }
}

fn driver() -> EnvPlan {
    EnvPlan {
        inherit: true,
        remove: vec![],
        set: BTreeMap::new(),
    }
}

#[test]
fn fixed_granted_and_forced_layers_beat_inheritance_in_order() -> Result {
    let temp = tempfile::tempdir()?;
    let base = temp.path();
    let mut policy = policy(base);
    policy.net = NetNeed::Proxy {
        allow_hosts: vec![],
    };
    let mut driver = driver();
    let mut credentials = BTreeMap::new();
    let mut parent = BTreeMap::new();
    for key in ["LANG", "FIXED", "GRANT", "STATE_ROOT", "REMOVED", "HOME"] {
        policy.env_allow.push(key.into());
        parent.insert(key.into(), "inherited".into());
    }
    parent.insert("UNLISTED".into(), "hidden".into());
    driver.remove.push("removed".into());
    for key in ["FIXED", "GRANT", "STATE_ROOT", "HOME", "No_Proxy"] {
        driver.set.insert(key.into(), "driver".into());
    }
    for key in ["GRANT", "STATE_ROOT", "home", "HTTP_PROXY", "no_proxy"] {
        credentials.insert(key.into(), "granted".into());
    }
    let inherited = InheritedEnv::capture(&policy, &parent, base, &base.join("real"), &[])?;
    let endpoint = SocketAddr::from((Ipv4Addr::LOCALHOST, 12345));
    let plan = env_plan(
        &policy,
        &driver,
        &credentials,
        &inherited,
        Some("STATE_ROOT"),
        Some(endpoint),
    )?;
    assert!(!plan.inherit && plan.remove.is_empty());
    let set = &plan.set;
    assert_eq!(set["LANG"], "inherited");
    assert_eq!(set["FIXED"], "driver");
    assert_eq!(set["GRANT"], "granted");
    assert_eq!(Path::new(&set["STATE_ROOT"]), base.join("state"));
    assert_eq!(Path::new(&set["HOME"]), policy.home);
    for key in ["home", "REMOVED", "UNLISTED", "No_Proxy"] {
        assert!(!set.contains_key(key));
    }
    for key in [
        "XDG_CONFIG_HOME",
        "XDG_CACHE_HOME",
        "XDG_DATA_HOME",
        "XDG_STATE_HOME",
        "XDG_RUNTIME_DIR",
        "TMPDIR",
        "TEMP",
        "TMP",
    ] {
        assert!(Path::new(&set[key]).starts_with(&policy.home));
    }
    #[cfg(windows)]
    for key in ["USERPROFILE", "APPDATA", "LOCALAPPDATA"] {
        assert!(Path::new(&set[key]).starts_with(&policy.home));
    }
    for key in ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"] {
        assert_eq!(set[key], format!("http://{endpoint}"));
        assert_eq!(set[&key.to_ascii_lowercase()], set[key]);
    }
    assert_eq!(set["NO_PROXY"], "");
    assert_eq!(set["no_proxy"], "");
    Ok(())
}

#[test]
fn offline_never_reinherits_and_rejects_proxy_or_state_conflicts() -> Result {
    let temp = tempfile::tempdir()?;
    let base = temp.path();
    let mut policy = policy(base);
    policy.env_allow.push("LANG".into());
    let parent = BTreeMap::from([("LANG".into(), "en".into())]);
    let snapshot = InheritedEnv::capture(&policy, &parent, base, &base.join("real"), &[])?;
    let mut driver = driver();
    driver.inherit = false;
    driver.set.insert("Https_Proxy".into(), "ignored".into());
    let grants = BTreeMap::new();
    let plan = env_plan(&policy, &driver, &grants, &snapshot, None, None)?;
    assert!(!plan.set.contains_key("LANG"));
    assert!(!plan.set.contains_key("Https_Proxy"));
    assert_eq!(plan.set["NO_PROXY"], "");
    assert_eq!(Path::new(&plan.set["HOME"]), base.join("state"));
    let endpoint = Some(SocketAddr::from((Ipv4Addr::LOCALHOST, 12345)));
    assert!(env_plan(&policy, &driver, &grants, &snapshot, None, endpoint).is_err());
    for key in ["HOME", "Http_Proxy", "TEMP", "XDG_CONFIG_HOME", "A=B"] {
        assert!(env_plan(&policy, &driver, &grants, &snapshot, Some(key), None).is_err());
    }
    policy.net = NetNeed::Proxy {
        allow_hosts: vec![],
    };
    assert!(env_plan(&policy, &driver, &grants, &snapshot, None, None).is_err());
    let remote = Some(SocketAddr::from((Ipv4Addr::UNSPECIFIED, 12345)));
    assert!(env_plan(&policy, &driver, &grants, &snapshot, None, remote).is_err());
    Ok(())
}

#[test]
fn rt11_blocks_home_runtime_and_disguised_paths_without_prefix_collisions() -> Result {
    let temp = tempfile::tempdir()?;
    let cwd = temp.path();
    let home = cwd.join("real");
    let runtime = cwd.join("runtime");
    let sibling = cwd.join("real-sibling");
    for path in [&home, &runtime, &sibling] {
        fs::create_dir(path)?;
    }
    let mut policy = policy(cwd);
    let absolute = home.join("missing").to_string_lossy().into_owned();
    let mut parent = BTreeMap::new();
    for (key, value) in [
        ("CODEX_HOME", absolute.clone()),
        ("XDG_CONFIG_HOME", absolute.clone()),
        ("CASE", absolute.to_uppercase()),
        ("SLASH", absolute.replace('\\', "/")),
        ("BACKSLASH", absolute.replace('/', "\\")),
        ("RELATIVE", "real/subdir".into()),
        ("PARENT", "other/../real/subdir".into()),
        ("REL_RUNTIME", ".\\RUNTIME\\agent".into()),
        (
            "SSH_AUTH_SOCK",
            runtime.join("agent").to_string_lossy().into_owned(),
        ),
        ("LIST", format!("{};{absolute}", sibling.display())),
        ("SAFE", sibling.to_string_lossy().into_owned()),
    ] {
        policy.env_allow.push(key.into());
        parent.insert(key.to_owned(), value);
    }
    let filtered = InheritedEnv::capture(&policy, &parent, cwd, &home, &[runtime])?;
    let plan = env_plan(&policy, &driver(), &BTreeMap::new(), &filtered, None, None)?;
    for key in parent.keys() {
        match key.as_str() {
            "SAFE" => assert_eq!(plan.set[key], parent[key]),
            "XDG_CONFIG_HOME" => assert_ne!(plan.set[key], parent[key]),
            _ => assert!(!plan.set.contains_key(key), "retained {key}"),
        }
    }
    Ok(())
}

#[cfg(unix)]
#[test]
fn rt11_follows_aliases_even_for_missing_leaves_and_refuses_linked_mounts() -> Result {
    use std::os::unix::fs::symlink;

    let temp = tempfile::tempdir()?;
    let base = temp.path();
    let home = base.join("real");
    fs::create_dir_all(home.join(".ssh"))?;
    fs::create_dir_all(home.join(".cargo"))?;
    symlink(&home, base.join("alias"))?;
    symlink(home.join(".ssh"), home.join(".cargo/registry"))?;
    symlink(base.join("missing"), base.join("broken"))?;
    symlink(&home, base.join("cli-state"))?;
    let mut policy = policy(base);
    policy.env_allow = vec!["LINK".into(), "BROKEN".into()];
    let values = BTreeMap::from([
        ("LINK".into(), "alias/.ssh/not-yet-created".into()),
        ("BROKEN".into(), "broken/child".into()),
    ]);
    let filtered = InheritedEnv::capture(&policy, &values, base, &home, &[])?;
    let plan = env_plan(&policy, &driver(), &BTreeMap::new(), &filtered, None, None)?;
    assert!(!plan.set.contains_key("LINK"));
    assert!(!plan.set.contains_key("BROKEN"));
    assert!(read_roots(&home)?.is_empty());
    assert!(cli_state_dir(base, "tool", "scope").is_err());
    Ok(())
}

#[test]
fn toolchain_roots_never_grant_a_parent_or_a_configuration_directory() -> Result {
    let temp = tempfile::tempdir()?;
    let home = temp.path();
    for dir in [".cargo/registry", ".cargo/git", ".config", ".ssh", ".codex"] {
        fs::create_dir_all(home.join(dir))?;
    }
    let read = read_roots(home)?;
    assert_eq!(read.len(), 2);
    for part in [".cargo/registry", ".cargo/git"] {
        assert!(read.contains(&home.join(part).canonicalize()?));
    }
    let deny = deny_roots(home);
    for part in [
        ".cargo/credentials",
        ".cargo/credentials.toml",
        ".ssh",
        ".aws",
        ".config/gh",
        ".npmrc",
        ".codex",
        ".claude",
    ] {
        assert!(deny.contains(&home.join(part)));
    }
    Ok(())
}

#[test]
fn state_is_scoped_and_verifier_home_is_empty_exclusive_and_temporary() -> Result {
    let temp = tempfile::tempdir()?;
    let base = temp.path();
    let state = cli_state_dir(base, "tool", "scope")?;
    assert_eq!(state, cli_state_dir(base, "tool", "scope")?);
    assert_ne!(state, cli_state_dir(base, "tool", "other")?);
    let guard = verifier_home(base, "attempt")?;
    let path = guard.path().to_owned();
    assert!(!path.starts_with(&state));
    assert_eq!(path.file_name(), Some("attempt".as_ref()));
    assert!(path.read_dir()?.next().is_none());
    assert!(verifier_home(base, "attempt").is_err());
    drop(guard);
    assert!(!path.exists());
    for bad in ["", ".", "..", "../escape", "a\\b", "a:b"] {
        assert!(cli_state_dir(base, "tool", bad).is_err());
        assert!(verifier_home(base, bad).is_err());
    }
    Ok(())
}
