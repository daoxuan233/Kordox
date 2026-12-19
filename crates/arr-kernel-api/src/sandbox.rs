//! L1 mirror for M3-B10. Rendering, hashing and OS resources belong to the provider.

use crate::{exec::SpawnSpec, AppError, CapabilityId, ErrorCode};
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use std::{
    any::Any,
    ffi::OsString,
    path::{Path, PathBuf},
    sync::Arc,
};

pub const CAP_SANDBOX: CapabilityId = "isolation.sandbox";

/// Only the CLI state layer. The caller supplies a snapshot; in particular this
/// does not enable the sandbox HOME, temporary-directory or proxy overrides.
pub fn overlay_state_dir_env(
    plan: &mut arr_types::execution::EnvPlan,
    names: &[String],
    state_dir: &Path,
    inherited: impl IntoIterator<Item = (OsString, OsString)>,
    protected: &[PathBuf],
) -> Result<(), AppError> {
    let invalid = || AppError::new(ErrorCode::SandboxViolation, "Invalid managed CLI state");
    let state = state_dir.to_str().ok_or_else(invalid)?;
    if !state_dir.is_absolute()
        || state.contains('\0')
        || state.split(['/', '\\']).any(|part| part == "..")
        || names.is_empty()
        || names
            .iter()
            .any(|name| !arr_types::drivers::DriverStateSpec::valid_state_variable(name))
    {
        return Err(invalid());
    }
    let fold = |path: &Path| {
        let path = path.to_string_lossy().replace('\\', "/");
        PathBuf::from(path.trim_start_matches("//?/").to_lowercase())
    };
    let roots: Vec<_> = protected.iter().map(|p| fold(p)).collect();
    let strip = |key: &str, value: &Path| {
        if ["CODEX_HOME", "XDG_CONFIG_HOME", "SSH_AUTH_SOCK"]
            .into_iter()
            .chain(names.iter().map(String::as_str))
            .any(|name| name.eq_ignore_ascii_case(key))
        {
            return true;
        }
        if !value.is_absolute() || roots.is_empty() {
            return false;
        }
        // Do not turn state redirection into a partial sandbox environment.
        let upper = key.to_ascii_uppercase();
        let system = upper.starts_with("XDG_")
            || upper.ends_with("_PROXY")
            || matches!(
                upper.as_str(),
                "HOME"
                    | "USERPROFILE"
                    | "APPDATA"
                    | "LOCALAPPDATA"
                    | "TMPDIR"
                    | "TMP"
                    | "TEMP"
                    | "SYSTEMROOT"
                    | "PATH"
                    | "PROXIES"
            );
        let value = fold(value);
        !system && roots.iter().any(|root| value.starts_with(root))
    };
    plan.set.retain(|key, value| !strip(key, Path::new(value)));
    if plan.inherit {
        for (key, value) in inherited {
            let Ok(key) = key.into_string() else { continue };
            if strip(&key, Path::new(&value)) {
                plan.remove.push(key);
            }
        }
    }
    for key in names {
        plan.set.insert(key.clone(), state.into());
    }
    Ok(())
}

/// Ordered filesystem enforcement. Weak is redirection, not OS isolation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FsStrength {
    None,
    Weak,
    Standard,
    Strong,
}

/// A ProxyOnly backend must also be able to enforce DenyAll.
/// Seatbelt DenyAll forbids communication and binding, not socket creation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NetEnforce {
    None,
    DenyAll,
    ProxyOnly,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum NetNeed {
    Offline,
    Proxy { allow_hosts: Vec<String> },
}

/// Reserved singleton for an audited public HTTPS proxy. This is deliberately
/// not a DNS rule: older CNP peers reject it rather than silently widening access.
pub const OPEN_PROXY_RULE: &str = "<open:public-https>";

/// One exact DNS name. Seat grants and the CONNECT parser must agree on identity.
pub fn normalize_proxy_host(host: &str) -> Option<String> {
    let host = host.strip_suffix('.').unwrap_or(host);
    if host.is_empty() || host.len() > 253 || !host.is_ascii() {
        return None;
    }
    for label in host.split('.') {
        if label.is_empty()
            || label.len() > 63
            || label.starts_with('-')
            || label.ends_with('-')
            || !label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        {
            return None;
        }
    }
    // Exclude abbreviated, octal, hexadecimal and single-integer IPv4 literals.
    let host = host.to_ascii_lowercase();
    let last = host.rsplit('.').next()?;
    if last.bytes().all(|b| b.is_ascii_digit())
        || last
            .strip_prefix("0x")
            .is_some_and(|s| s.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return None;
    }
    Some(host)
}

impl NetNeed {
    pub fn open_proxy() -> Self {
        Self::Proxy {
            allow_hosts: vec![OPEN_PROXY_RULE.into()],
        }
    }

    pub fn required(&self) -> NetEnforce {
        match self {
            Self::Offline => NetEnforce::DenyAll,
            Self::Proxy { .. } => NetEnforce::ProxyOnly,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SandboxPolicy {
    pub read_roots: Vec<PathBuf>,
    pub write_roots: Vec<PathBuf>,
    pub deny_roots: Vec<PathBuf>,
    pub home: PathBuf,
    pub state_dir: Option<PathBuf>,
    pub env_allow: Vec<OsString>,
    pub net: NetNeed,
    pub local_sockets: bool,
    pub min_fs: FsStrength,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SandboxKind {
    Unavailable,
    Seatbelt,
    Landlock,
    Windows,
}

/// Probed host OS enforcement, distinct from `arr_types::SandboxCap`, which
/// describes an executable's own declared sandbox, not its host's capabilities.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SandboxCaps {
    pub kind: SandboxKind,
    pub fs: FsStrength,
    pub net: NetEnforce,
    pub local_sockets: bool,
    pub landlock_abi: Option<u8>,
    pub userns: bool,
    pub probe_version: u32,
}

pub fn satisfies(caps: &SandboxCaps, policy: &SandboxPolicy) -> bool {
    caps.fs >= policy.min_fs
        && caps.net >= policy.net.required()
        && (!policy.local_sockets || caps.local_sockets)
}

/// The admission transaction records a separate copy for the final launch check.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SandboxTicket {
    pub attempt: String,
    pub nonce: String,
    pub fs: FsStrength,
    pub net: NetEnforce,
    pub policy_sha256: String,
    pub profile_sha256: String,
}

/// Immutable provider snapshot. Never deserialize this from a caller's ticket.
pub struct PreparedSandbox {
    policy: SandboxPolicy,
    profile: Vec<u8>,
    ticket: SandboxTicket,
    resource: Option<Arc<dyn Any + Send + Sync>>,
}

impl PreparedSandbox {
    pub fn new(
        policy: SandboxPolicy,
        profile: Vec<u8>,
        ticket: SandboxTicket,
    ) -> Result<Self, AppError> {
        let digest = |s: &str| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit());
        if ticket.attempt.trim().is_empty()
            || ticket.nonce.trim().is_empty()
            || !digest(&ticket.policy_sha256)
            || !digest(&ticket.profile_sha256)
            || ticket.fs < policy.min_fs
            || ticket.net != policy.net.required()
        {
            return Err(AppError::new(
                ErrorCode::SandboxViolation,
                "Invalid sandbox preparation",
            ));
        }
        Ok(Self {
            policy,
            profile,
            ticket,
            resource: None,
        })
    }

    pub fn policy(&self) -> &SandboxPolicy {
        &self.policy
    }

    /// Keep provider-owned files and listeners alive for this attempt. A
    /// reconstructed ticket alone never conveys ownership of the resources.
    pub fn with_resource<T: Any + Send + Sync>(mut self, resource: T) -> Self {
        self.resource = Some(Arc::new(resource));
        self
    }

    pub fn resource<T: Any>(&self) -> Option<&T> {
        self.resource.as_deref()?.downcast_ref()
    }

    pub fn profile(&self) -> &[u8] {
        &self.profile
    }

    pub fn ticket(&self) -> &SandboxTicket {
        &self.ticket
    }

    pub fn validate_ticket(&self, ticket: &SandboxTicket) -> Result<(), AppError> {
        if ticket != &self.ticket {
            return Err(AppError::new(
                ErrorCode::SandboxViolation,
                "Sandbox ticket does not match preparation",
            ));
        }
        Ok(())
    }
}

#[async_trait]
pub trait SandboxProvider: Send + Sync {
    fn caps(&self) -> SandboxCaps;

    /// Before admission: reject an unsatisfied policy, never downgrade it.
    async fn prepare(
        &self,
        policy: &SandboxPolicy,
        attempt: &str,
    ) -> Result<PreparedSandbox, AppError>;

    /// After admission: recheck the registered ticket and wrap without yielding.
    fn wrap(
        &self,
        spec: SpawnSpec,
        prepared: &PreparedSandbox,
        ticket: &SandboxTicket,
    ) -> Result<SpawnSpec, AppError>;
}

#[test]
fn state_layer_is_case_insensitive_without_enabling_sandbox_overrides() -> Result<(), AppError> {
    let root = if cfg!(windows) {
        PathBuf::from("C:/test")
    } else {
        PathBuf::from("/test")
    };
    let state = root.join("managed");
    for inherit in [false, true] {
        let mut env = arr_types::execution::EnvPlan {
            inherit,
            remove: vec!["REMOVED".into()],
            set: [
                ("state".into(), "bait".into()),
                ("sSh_AUTH_sock".into(), "bait".into()),
            ]
            .into(),
        };
        overlay_state_dir_env(
            &mut env,
            &["STATE".into(), "ALT".into()],
            &state,
            [
                "CodeX_Home",
                "XDG_CONFIG_HOME",
                "ssh_auth_sock",
                "state",
                "CARGO_HOME",
                "HOME",
                "TEMP",
            ]
            .map(|name| (name.into(), root.join("real/cache").into_os_string())),
            &[root.join("real")],
        )?;
        assert_eq!(env.inherit, inherit);
        assert_eq!(env.set.len(), 2);
        assert_eq!(env.set["STATE"], state.to_string_lossy());
        assert_eq!(env.set["ALT"], env.set["STATE"]);
        assert_eq!(env.remove.len(), if inherit { 6 } else { 1 });
        assert!(!env
            .remove
            .iter()
            .any(|name| matches!(name.as_str(), "HOME" | "TEMP")));
    }
    Ok(())
}

#[test]
fn state_layer_filters_protected_paths_from_both_environment_sources() -> Result<(), AppError> {
    let root = PathBuf::from(if cfg!(windows) { "C:/test" } else { "/test" });
    let home = root.join("home");
    let runtime = root.join("run");
    let state = home.join("managed");
    let vars = [
        ("CARGO_HOME", home.join(".cargo")),
        ("SOCKET", runtime.join("socket")),
        ("SAFE", root.join("home-other")),
        ("HOME", home.clone()),
    ];
    for inherit in [false, true] {
        let mut plan = arr_types::execution::EnvPlan {
            inherit,
            remove: vec![],
            set: vars
                .iter()
                .map(|(key, value)| (key.to_string(), value.to_string_lossy().into_owned()))
                .collect(),
        };
        overlay_state_dir_env(
            &mut plan,
            &["STATE".into()],
            &state,
            vars.iter()
                .map(|(key, value)| ((*key).into(), value.into())),
            &[home.clone(), runtime.clone()],
        )?;
        assert_eq!(plan.set["STATE"], state.to_string_lossy());
        for (key, value) in &vars {
            let protected = matches!(*key, "CARGO_HOME" | "SOCKET");
            assert_eq!(plan.remove.iter().any(|k| k == key), inherit && protected);
            if protected {
                assert!(!plan.set.contains_key(*key), "{key}");
            } else {
                assert_eq!(plan.set[*key], value.to_string_lossy());
            }
        }
    }
    Ok(())
}
