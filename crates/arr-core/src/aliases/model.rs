use std::collections::BTreeMap;

use serde::Deserialize;

use crate::{
    drivers::DriverSpec,
    ipc::dto::{Effort, Role, VerifiedLevel},
    policy::{PassthroughAllowlist, PolicyEngine},
    runner::contract::ParserId,
};

pub const ANTHROPIC: &str = "anthropic";
pub(super) const SANDBOX_PROFILE: &str = "sandbox-write";
pub(super) const WORKSPACE_WRITE_ARGS: &[&str] = &[
    "--sandbox",
    "workspace-write",
    "--skip-git-repo-check",
    "--ignore-user-config",
    "-c",
    "windows.sandbox=\"elevated\"",
    "-c",
    "approval_policy=\"never\"",
];
pub(super) const CODEX_EFFORT_ARGS: [&str; 2] = ["-c", "model_reasoning_effort={effort}"];

pub(crate) fn sandbox_temp_key(key: &str) -> bool {
    ["TEMP", "TMP", "TMPDIR", "USERPROFILE", "SystemRoot"]
        .iter()
        .any(|name| key.eq_ignore_ascii_case(name))
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AliasConfig {
    pub schema_version: String,
    pub revision: String,
    pub efforts: Vec<String>,
    pub limits: Limits,
    pub policies: Policies,
    pub providers: BTreeMap<String, Provider>,
    pub executables: BTreeMap<String, Executable>,
    pub runners: BTreeMap<String, Runner>,
    pub aliases: BTreeMap<String, Alias>,
    pub roles: BTreeMap<String, RoleConfig>,
    pub nodes: BTreeMap<String, Node>,
    pub routing: Routing,
    #[serde(skip)]
    pub custom_driver_specs: BTreeMap<String, DriverSpec>,
    #[serde(skip)]
    pub(crate) runtime_policy: Option<PolicyEngine>,
    #[serde(skip)]
    pub(crate) cnp_write_nodes: std::collections::BTreeSet<String>,
}

#[derive(Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Limits {
    pub max_prompt_bytes: u64,
    pub default_timeout_sec: u64,
    pub history_max_turns: u32,
    pub history_max_bytes: u64,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Policies {
    #[serde(default)]
    pub allow_local_anthropic: bool,
    pub env_strip: EnvStrip,
    #[serde(skip)]
    pub passthrough_allowlist: PassthroughAllowlist,
}

impl Policies {
    pub fn passthrough_for(&self, driver_id: &str) -> &[String] {
        self.passthrough_allowlist
            .get(driver_id)
            .map_or(&[], Vec::as_slice)
    }
}

#[derive(Clone, Deserialize)]
pub struct Provider {
    pub display: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Executable {
    pub display: String,
    pub command: Option<String>,
    pub enabled: bool,
    pub local_enabled: bool,
    pub local_disabled_reason: Option<String>,
    pub bridge_agent: Option<String>,
    pub supports_providers: Vec<String>,
    pub probe: Option<ExecutableProbe>,
    pub invoke: Option<ExecutableInvoke>,
    #[serde(default)]
    pub profiles: BTreeMap<String, Profile>,
    #[serde(default)]
    pub env: EnvConfig,
    #[serde(default)]
    pub error_hints: Vec<ErrorHint>,
    pub timeout_sec: Option<u64>,
    pub max_concurrent: Option<u64>,
}

impl Executable {
    pub fn anthropic_only(&self) -> bool {
        !self.supports_providers.is_empty()
            && self
                .supports_providers
                .iter()
                .all(|provider| provider == ANTHROPIC)
    }

    pub(super) fn sandbox_template_is_safe(&self, profile: &Profile) -> bool {
        // Bind the tested argv shape. Checking only extraArgs would let baseArgs,
        // effortArgs or the prompt marker override the sandbox or expand its roots.
        self.local_enabled
            && profile.sandbox_args_are_safe()
            && self.env.inherit
            && !self
                .env
                .remove
                .iter()
                .chain(self.env.set.keys())
                .any(|key| sandbox_temp_key(key))
            && self.invoke.as_ref().is_some_and(|invoke| {
                invoke.base_args == ["exec", "--json", "-m", "{cliModel}"]
                    && invoke.effort_delivery == EffortDelivery::Args
                    && invoke.effort_args == CODEX_EFFORT_ARGS
                    && invoke.prompt.mode == PromptMode::Stdin
                    && invoke.prompt.arg_marker.as_deref() == Some("-")
            })
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutableProbe {
    pub version_args: Vec<String>,
    pub list_models_args: Option<Vec<String>>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutableInvoke {
    pub base_args: Vec<String>,
    pub effort_delivery: EffortDelivery,
    pub effort_args: Vec<String>,
    pub prompt: Prompt,
    pub parser: ParserId,
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EffortDelivery {
    ModelSuffix,
    Args,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Prompt {
    pub mode: PromptMode,
    pub arg_marker: Option<String>,
    pub close_stdin: Option<bool>,
    pub max_bytes: Option<usize>,
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PromptMode {
    Stdin,
    Arg,
    FileRef,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    pub extra_args: Vec<String>,
    pub verified: VerifiedLevel,
}

impl Profile {
    pub(super) fn sandbox_args_are_safe(&self) -> bool {
        self.extra_args == WORKSPACE_WRITE_ARGS
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Runner {
    pub display: String,
    pub enabled: bool,
    pub command: Option<String>,
    #[serde(default)]
    pub env: EnvConfig,
    pub timeout_sec: Option<u64>,
    pub max_concurrent: Option<u64>,
    #[serde(flatten)]
    pub options: serde_json::Map<String, serde_json::Value>,
}

impl Runner {
    pub fn prompt_suffix(&self) -> Option<&str> {
        self.options
            .get("promptSuffix")
            .and_then(serde_json::Value::as_str)
            .or_else(|| self.options.get("invoke")?.get("promptSuffix")?.as_str())
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Alias {
    pub display: String,
    pub provider: String,
    pub executable: String,
    pub enabled: bool,
    pub cli_model: Option<String>,
    pub efforts: BTreeMap<String, EffortConfig>,
    pub notes: Option<String>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffortConfig {
    pub cli_model: Option<String>,
    pub arg: Option<String>,
    pub verified: VerifiedLevel,
    pub verified_at: Option<String>,
    pub verified_via: Option<String>,
}

#[derive(Clone, Deserialize)]
pub struct RoleConfig {
    pub display: String,
    pub providers: Vec<String>,
    pub aliases: Vec<String>,
    pub efforts: Vec<String>,
    pub default: DefaultSelection,
    pub nodes: Vec<String>,
    #[serde(default)]
    pub skills: Vec<String>,
}

#[derive(Clone, Deserialize)]
pub struct Selection {
    pub alias: String,
    pub effort: String,
}

#[derive(Clone, Deserialize)]
pub struct DefaultSelection {
    pub alias: String,
    pub effort: String,
    pub node: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Node {
    pub display: String,
    pub runner: String,
    pub enabled: bool,
    pub providers: Vec<String>,
    #[serde(default)]
    pub agents: Vec<String>,
    pub bridge_node: Option<String>,
    pub max_concurrent: Option<u64>,
}

#[derive(Clone, Deserialize)]
pub struct Routing {
    pub triage: Triage,
    pub tiers: BTreeMap<String, BTreeMap<String, Selection>>,
    pub fallback: Fallback,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Triage {
    pub l1_max: f64,
    pub l3_min: f64,
    pub llm_review_bands: Vec<[f64; 2]>,
    pub reviewer_role: String,
}

#[derive(Clone, Deserialize)]
pub struct Fallback {
    pub policy: String,
    pub auto: bool,
}

pub(super) fn enum_id<T: serde::de::DeserializeOwned>(name: &str) -> Option<T> {
    T::deserialize(serde::de::value::StrDeserializer::<serde::de::value::Error>::new(name)).ok()
}

pub(crate) fn role_id(role: Role) -> &'static str {
    match role {
        Role::Controller => "controller",
        Role::Claude => "claude",
        Role::Gemini => "gemini",
        Role::Codex => "codex",
    }
}

pub fn effort_id(effort: Effort) -> &'static str {
    match effort {
        Effort::Low => "low",
        Effort::Medium => "medium",
        Effort::High => "high",
        Effort::Xhigh => "xhigh",
        Effort::Max => "max",
    }
}
pub use arr_drivers::environment::{EnvConfig, EnvStrip, ENV_STRIP_NAME, ENV_STRIP_PATTERN};
pub use arr_drivers::runner::probe::ErrorHint;
