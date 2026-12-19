//! Explicit input snapshots; no reads from or changes to the process environment.

mod paths;

pub use arr_kernel_api::sandbox::overlay_state_dir_env;
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(crate) use paths::resolve_prefix;
pub use paths::{cli_state_dir, deny_roots, read_roots, verifier_home, InheritedEnv};

use crate::{denied, NetNeed, SandboxPolicy};
use arr_kernel_api::AppError;
use arr_types::{environment::env_key_ok, execution::EnvPlan};
use std::{
    collections::BTreeMap,
    net::SocketAddr,
    path::{Path, MAIN_SEPARATOR_STR},
};

const PROXIES: [&str; 4] = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"];

fn insert(set: &mut BTreeMap<String, String>, key: &str, value: &str) -> Result<(), AppError> {
    if !env_key_ok(key) || !key.is_ascii() || value.contains('\0') {
        return Err(denied("Invalid sandbox environment entry"));
    }
    set.retain(|name, _| !name.eq_ignore_ascii_case(key));
    set.insert(key.into(), value.into());
    Ok(())
}

fn directory(path: &Path) -> Result<&str, AppError> {
    let text = path
        .to_str()
        .ok_or_else(|| denied("Invalid managed path encoding"))?;
    if !path.is_absolute() || text.split(['/', '\\']).any(|part| part == "..") {
        return Err(denied("Invalid managed path"));
    }
    Ok(text)
}

/// Pure merge. Credentials must already be the intersection of driver and
/// policy grants. Use an empty grant for a verifier.
pub fn env_plan(
    policy: &SandboxPolicy,
    driver: &EnvPlan,
    credentials: &BTreeMap<String, String>,
    inherited: &InheritedEnv,
    state_env_var: Option<&str>,
    proxy: Option<SocketAddr>,
) -> Result<EnvPlan, AppError> {
    let mut set = BTreeMap::new();
    if driver.inherit {
        for (key, value) in &inherited.0 {
            if policy
                .env_allow
                .iter()
                .any(|name| name.to_str() == Some(key.as_str()))
                && !driver
                    .remove
                    .iter()
                    .any(|name| name.eq_ignore_ascii_case(key))
            {
                insert(&mut set, key, value)?;
            }
        }
    }
    for (key, value) in driver.set.iter().chain(credentials) {
        insert(&mut set, key, value)?;
    }

    let home = match state_env_var {
        None => policy.state_dir.as_deref().unwrap_or(&policy.home),
        Some(_) => &policy.home,
    };
    let mut forced = BTreeMap::new();
    insert(&mut forced, "HOME", directory(home)?)?;
    for (key, subdir) in [
        ("XDG_CONFIG_HOME", ".config"),
        ("XDG_DATA_HOME", ".local/share"),
        ("XDG_CACHE_HOME", ".cache"),
        ("XDG_STATE_HOME", ".local/state"),
        ("XDG_RUNTIME_DIR", "run"),
        ("TMPDIR", "tmp"),
        ("TMP", "tmp"),
        ("TEMP", "tmp"),
    ] {
        let path = home.join(subdir.replace('/', MAIN_SEPARATOR_STR));
        insert(&mut forced, key, directory(&path)?)?;
    }
    for (key, subdir) in [
        ("USERPROFILE", ""),
        ("APPDATA", "AppData/Roaming"),
        ("LOCALAPPDATA", "AppData/Local"),
    ] {
        set.retain(|name, _| !name.eq_ignore_ascii_case(key));
        if cfg!(windows) {
            let path = if subdir.is_empty() {
                home.to_owned()
            } else {
                home.join(subdir.replace('/', MAIN_SEPARATOR_STR))
            };
            insert(&mut forced, key, directory(&path)?)?;
        }
    }

    if let Some(key) = state_env_var {
        let state = policy
            .state_dir
            .as_deref()
            .ok_or_else(|| denied("Missing managed state directory"))?;
        // InheritedEnv::capture already screened the real home and runtime roots.
        let mut plan = EnvPlan {
            inherit: false,
            remove: Vec::new(),
            set,
        };
        overlay_state_dir_env(&mut plan, &[key.to_owned()], state, std::iter::empty(), &[])?;
        set = plan.set;
    }
    for (key, value) in forced {
        insert(&mut set, &key, &value)?;
    }

    let url = match (&policy.net, proxy) {
        (NetNeed::Offline, None) => None,
        (NetNeed::Proxy { .. }, Some(addr)) if addr.ip().is_loopback() && addr.port() != 0 => {
            Some(format!("http://{addr}"))
        }
        _ => return Err(denied("Sandbox proxy does not match policy")),
    };
    for key in PROXIES {
        set.retain(|name, _| !name.eq_ignore_ascii_case(key));
        let value = if key == "NO_PROXY" {
            Some("")
        } else {
            url.as_deref()
        };
        if let Some(value) = value {
            set.insert(key.into(), value.into());
            set.insert(key.to_ascii_lowercase(), value.into());
        }
    }

    // The supervisor clears first, then removes, then applies set. Never
    // re-inherit an ambient variable added after the snapshot.
    Ok(EnvPlan {
        inherit: false,
        remove: Vec::new(),
        set,
    })
}
