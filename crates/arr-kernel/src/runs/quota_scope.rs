use crate::{
    aliases::model::AliasConfig,
    error::{AppError, ErrorCode},
    storage::repo::{quota_cooldowns::QuotaCooldown, spans::SessionBinding},
};
use arr_types::{
    drivers::DriverLogin,
    environment::contains_case,
    runner::contract::{ResolvedInvocation, RunnerKind},
};
use ring::{
    hmac,
    rand::{SecureRandom, SystemRandom},
};
use std::{
    fs,
    io::{self, Write},
    path::Path,
};

fn invalid() -> AppError {
    AppError::new(ErrorCode::ConfigInvalid, "Account scope is unavailable")
}

fn installation_salt(data: &Path) -> Result<[u8; 32], AppError> {
    let path = data.join("quota-scope.salt");
    let load = || -> io::Result<[u8; 32]> {
        let meta = fs::symlink_metadata(&path)?;
        if !meta.is_file() || meta.len() != 32 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if meta.permissions().mode() & 0o077 != 0 {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
        }
        fs::read(&path)?
            .try_into()
            .map_err(|_| io::ErrorKind::InvalidData.into())
    };
    match load() {
        Ok(bytes) => return Ok(bytes),
        Err(e) if e.kind() == io::ErrorKind::NotFound => (),
        Err(_) => return Err(invalid()),
    }
    let mut bytes = [0; 32];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| invalid())?;
    let mut file = tempfile::NamedTempFile::new_in(data).map_err(|_| invalid())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.as_file()
            .set_permissions(fs::Permissions::from_mode(0o600))
            .map_err(|_| invalid())?;
    }
    file.write_all(&bytes)
        .and_then(|_| file.as_file().sync_all())
        .map_err(|_| invalid())?;
    match file.persist_noclobber(path.as_path()) {
        Ok(_) => Ok(bytes),
        Err(e) if e.error.kind() == io::ErrorKind::AlreadyExists => load().map_err(|_| invalid()),
        Err(_) => Err(invalid()),
    }
}

impl SessionBinding {
    /// Node labels are raw claims. Derive their identity locally, never accept a
    /// peer-supplied digest or send the label to persistence or diagnostics.
    pub fn node_quota_scope(
        data: &Path,
        provider: &str,
        raw_label: Option<&str>,
    ) -> Result<String, AppError> {
        if provider.is_empty() || provider.chars().any(char::is_control) {
            return Err(invalid());
        }
        let Some(label) = raw_label else {
            return Ok(format!("unknown:{provider}"));
        };
        if label.chars().any(char::is_control)
            || label.trim().is_empty()
            || label.chars().count() > 64
        {
            return Err(invalid());
        }
        account_digest(data, "label", provider, label)
    }

    pub fn quota_scope(
        data: &Path,
        provider: &str,
        label: Option<&str>,
        credential: Option<&str>,
    ) -> Result<String, AppError> {
        let (prefix, input) = if let Some(label) = label {
            if label.chars().any(char::is_control)
                || !(1..=64).contains(&label.trim().chars().count())
            {
                return Err(invalid());
            }
            ("label", label.trim())
        } else if let Some(value) = credential.filter(|v| !v.is_empty()) {
            ("key", value)
        } else {
            return Ok(format!("unknown:{provider}"));
        };
        account_digest(data, prefix, provider, input)
    }
}

fn account_digest(
    data: &Path,
    prefix: &str,
    provider: &str,
    input: &str,
) -> Result<String, AppError> {
    let key = hmac::Key::new(hmac::HMAC_SHA256, &installation_salt(data)?);
    let mut mac = hmac::Context::with_key(&key);
    mac.update(b"quota-scope/v1\0");
    mac.update(provider.as_bytes());
    mac.update(&[0]);
    mac.update(input.as_bytes());
    Ok(format!("{prefix}:{}", hex::encode(mac.sign().as_ref())))
}

pub(super) fn resolve(
    data: &Path,
    config: &AliasConfig,
    r: &ResolvedInvocation,
) -> Result<String, AppError> {
    let label = config
        .aliases
        .get(&r.alias)
        .and_then(|a| a.account.as_deref());
    let scope = |value: Option<&str>| SessionBinding::quota_scope(data, &r.provider, label, value);
    let driver = config.custom_driver_specs.get(&r.executable);
    let state = match driver {
        Some(driver) => driver.state.as_ref(),
        None => config
            .executables
            .get(&r.executable)
            .and_then(|exe| exe.state.as_ref()),
    };
    let Some(state) = state.filter(|s| {
        s.login == DriverLogin::EnvCredential && label.is_none() && r.runner == RunnerKind::Local
    }) else {
        return scope(None);
    };
    // State-directory variables are not credentials. Only use a unique, actually
    // delivered credential; competing values cannot prove an account identity.
    let allowed = config.policies.passthrough_for(&r.executable);
    let mut found = None;
    for name in allowed {
        if contains_case(&state.env_var, name)
            || driver
                .is_some_and(|d| !contains_case(&d.credential_passthrough.allow_env_names, name))
        {
            continue;
        }
        let inherited;
        let value = if let Some(value) = r.env.set.get(name) {
            value.as_str()
        } else if r.env.inherit && !contains_case(&r.env.remove, name) {
            let Ok(value) = std::env::var(name) else {
                continue;
            };
            inherited = value;
            &inherited
        } else {
            continue;
        };
        if value.is_empty() {
            continue;
        }
        let digest = scope(Some(value))?;
        if found.as_ref().is_some_and(|old| old != &digest) {
            return scope(None);
        }
        found = Some(digest);
    }
    found.map_or_else(|| scope(None), Ok)
}

impl QuotaCooldown {
    pub fn scopes_match(a: &str, provider: &str, b: &str, other: &str, cross_device: bool) -> bool {
        a == b
            || (provider == other
                && (a.strip_prefix("unknown:") == Some(provider)
                    || b.strip_prefix("unknown:") == Some(provider)
                    || (cross_device && !a.starts_with("label:") && !b.starts_with("label:"))))
    }
}
