use std::collections::BTreeMap;

use arr_types::catalog::{pinned_template, Carrier, CatalogProfile};
pub use arr_types::catalog::{EffortDelivery, ExecutableInvoke, Prompt, PromptMode};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{
    drivers::DriverSpec,
    ipc::dto::{Effort, VerifiedLevel},
    policy::{PassthroughAllowlist, PolicyEngine},
    runner::contract::RunProfile,
};

pub(super) const SANDBOX_PROFILE: &str = "sandbox-write";
pub(super) const READONLY_PROFILE: &str = "readonly-chat";

// The read-only renderer allows a config operand only for the pinned effort template.
pub(super) struct PinnedEffort(&'static str);
pub(super) const CODEX_EFFORT_ARGS: PinnedEffort = PinnedEffort("codex");

impl PartialEq<PinnedEffort> for Vec<String> {
    fn eq(&self, driver: &PinnedEffort) -> bool {
        pinned_template(driver.0, READONLY_PROFILE)
            .is_some_and(|pin| self == &pin.invoke.effort_args)
    }
}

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
    #[serde(default)]
    pub context: ContextConfig,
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
    // None is a standalone alias document. An empty loaded ledger denies all edits.
    #[serde(skip)]
    pub(crate) exe_caps: Option<BTreeMap<(String, String), arr_types::ExeCaps>>,
    #[serde(skip)]
    pub(crate) model_families: BTreeMap<String, String>,
    #[serde(skip)]
    pub(crate) allow_pending: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContextConfig {
    #[serde(default)]
    pub mcp: ContextMcpConfig,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct ContextMcpConfig {
    pub enabled: bool,
    pub max_response_bytes: u32,
}

impl Default for ContextMcpConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            max_response_bytes: arr_types::drivers::McpInjection::MAX_RESPONSE_BYTES,
        }
    }
}

#[derive(Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Limits {
    /// Compatible maxPromptBytes key: inline bytes, not the size of the original material.
    pub max_prompt_bytes: u64,
    pub default_timeout_sec: u64,
    pub history_max_turns: u32,
    pub history_max_bytes: u64,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Policies {
    pub env_strip: EnvStrip,
    #[serde(rename = "notes")]
    _notes: Option<String>,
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
    // Kept for the custom-driver constructor; no longer part of config or routing.
    #[serde(skip)]
    pub remote_agent: Option<String>,
    pub supports_providers: Vec<String>,
    pub probe: Option<ExecutableProbe>,
    pub invoke: Option<ExecutableInvoke>,
    /// Live verification that this CLI reads AGENTS.md for the dispatched workspace.
    #[serde(default)]
    pub reads_agents_md: Option<VerifiedLevel>,
    #[serde(default)]
    pub profiles: BTreeMap<String, Profile>,
    #[serde(default)]
    pub env: EnvConfig,
    #[serde(default)]
    pub error_hints: Vec<ErrorHint>,
    pub timeout_sec: Option<u64>,
    pub max_concurrent: Option<u64>,
    #[serde(default)]
    pub resume_args: Option<Vec<String>>,
    #[serde(default)]
    pub state: Option<arr_types::drivers::DriverStateSpec>,
}

impl Executable {
    pub(crate) fn sole_provider(&self) -> Option<&str> {
        match self.supports_providers.as_slice() {
            [provider] => Some(provider),
            _ => None,
        }
    }

    pub(crate) fn disabled_locally(&self) -> Option<String> {
        (!self.enabled || !self.local_enabled).then(|| {
            self.local_disabled_reason
                .clone()
                .unwrap_or_else(|| "Disabled".into())
        })
    }

    fn matching_template(
        &self,
        driver: &str,
        key: &str,
    ) -> Option<arr_types::catalog::PinnedTemplate> {
        pinned_template(driver, key).filter(|pin| {
            self.invoke.as_ref() == Some(pin.invoke)
                && self
                    .profiles
                    .get(key)
                    .is_some_and(|p| p.matches(pin.profile))
        })
    }

    pub(super) fn readonly_controls_are_safe(&self, driver: &str) -> bool {
        use arr_types::template::readonly_args_are_safe_for;

        let safe =
            |args: &[String]| readonly_args_are_safe_for(driver, args.iter().map(String::as_str));
        self.invoke.as_ref().is_none_or(|invoke| {
            safe(&invoke.base_args)
                && readonly_args_are_safe_for(driver, invoke.prompt.arg_marker.as_deref())
                && (driver == "codex" || safe(&invoke.effort_args))
        }) && self.resume_args.as_deref().is_none_or(safe)
    }

    pub(super) fn sandbox_template_is_safe(&self, driver: &str) -> bool {
        self.local_enabled
            && self
                .matching_template(driver, SANDBOX_PROFILE)
                .is_some_and(|pin| match pin.profile.carrier {
                    Some(Carrier::Native) => {
                        self.matching_template(driver, READONLY_PROFILE).is_some()
                            && self
                                .resume_args
                                .as_deref()
                                .is_none_or(|args| Some(args) == pin.resume_args)
                    }
                    Some(Carrier::Wrap) => true,
                    None => false,
                })
            && self.env.inherit
            && !self
                .env
                .remove
                .iter()
                .chain(self.env.set.keys())
                .any(|key| sandbox_temp_key(key))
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
pub struct Profile {
    pub extra_args: Vec<String>,
    pub verified: VerifiedLevel,
    pub node_tail: Option<Vec<String>>,
    pub reads_workspace: Option<bool>,
    pub carrier: Option<Carrier>,
}

impl Profile {
    pub(super) fn readonly_args_are_safe(&self, driver: &str) -> bool {
        let safe = |args: &[String]| {
            arr_types::template::readonly_args_are_safe_for(driver, args.iter().map(String::as_str))
        };
        safe(&self.extra_args) && self.node_tail.as_deref().is_none_or(safe)
    }

    fn matches(&self, pin: &CatalogProfile) -> bool {
        // Older local documents omit node-only fields and the carrier. They
        // may inherit those declarations, never replace them.
        self.extra_args == pin.extra_args
            && self
                .node_tail
                .as_ref()
                .is_none_or(|args| args == &pin.node_tail)
            && self
                .reads_workspace
                .is_none_or(|reads| reads == pin.reads_workspace)
            && self
                .carrier
                .is_none_or(|carrier| Some(carrier) == pin.carrier)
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
    #[serde(default)]
    pub account: Option<String>,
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

impl EffortConfig {
    pub(crate) fn needs_seat_confirmation(&self, effort: Effort, profile: RunProfile) -> bool {
        match self.verified {
            VerifiedLevel::Live => false,
            VerifiedLevel::Listed => effort == Effort::Max || profile == RunProfile::SandboxWrite,
            VerifiedLevel::Pending => true,
        }
    }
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
    pub max_concurrent: Option<u64>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SeatMode {
    Neutral,
    // New installations opt in explicitly; omitted fields belong to older documents.
    #[default]
    Legacy,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Routing {
    #[serde(default)]
    pub seat_mode: SeatMode,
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

pub(crate) use crate::storage::lane::role_id;

impl AliasConfig {
    pub fn model_family(&self, id: &str, model: Option<&str>) -> Option<arr_types::ModelFamilyKey> {
        let alias = self.aliases.get(id)?;
        let model = model.or(alias.cli_model.as_deref()).unwrap_or(id);
        Some(arr_types::ModelFamilyKey {
            provider: alias.provider.clone(),
            model_family: self
                .model_families
                .get(id)
                .cloned()
                .unwrap_or_else(|| family_name(model)),
        })
    }

    pub(crate) fn caps(&self, executable: &str, device: &str) -> Option<&arr_types::ExeCaps> {
        let caps = self
            .exe_caps
            .as_ref()?
            .get(&(executable.to_owned(), device.to_owned()))?;
        // A previous probe cannot confer native trust on a different template.
        if matches!(
            caps.sandbox.declared,
            Some(arr_types::SandboxCap::Native { .. })
        ) {
            let pin = pinned_template(executable, SANDBOX_PROFILE)?;
            if pin.profile.carrier != Some(Carrier::Native)
                || (device == "local" && !self.declares_write(executable))
            {
                return None;
            }
        }
        Some(caps)
    }

    pub(crate) fn node_declares_write(executable: &str) -> bool {
        arr_types::catalog::pinned_node_template(executable, SANDBOX_PROFILE)
            .is_some_and(|pin| pin.profile.carrier.is_some())
    }

    pub(crate) fn declares_write(&self, executable: &str) -> bool {
        self.custom_driver_specs
            .get(executable)
            .is_some_and(|spec| spec.profiles.workspace_write.is_some())
            || self
                .executables
                .get(executable)
                .is_some_and(|exe| exe.sandbox_template_is_safe(executable))
    }
}

fn family_name(model: &str) -> String {
    let lower = model.to_ascii_lowercase();
    let mut parts: Vec<_> = lower
        .split(['-', '_', ':', '.'])
        .filter(|part| !part.is_empty())
        .collect();
    while parts.len() > 1
        && parts.last().is_some_and(|part| {
            let number = part.strip_prefix('v').unwrap_or(part);
            !number.is_empty() && number.bytes().all(|ch| ch.is_ascii_digit())
                || matches!(
                    *part,
                    "latest" | "preview" | "low" | "medium" | "high" | "xhigh" | "max"
                )
        })
    {
        parts.pop();
    }
    parts.join("-")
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
pub use arr_types::environment::{EnvConfig, EnvStrip, ENV_STRIP_NAME, ENV_STRIP_PATTERN};
pub use arr_types::runner::probe::ErrorHint;
