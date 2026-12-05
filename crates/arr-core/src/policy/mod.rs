use std::{collections::BTreeMap, path::PathBuf, sync::Arc};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{
    aliases::model::{AliasConfig, Executable, ExecutableProbe, ANTHROPIC},
    error::{AppError, ErrorCode},
    storage::Storage,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum PolicyPresetId {
    Strict,
    Standard,
    Custom,
}

impl PolicyPresetId {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Strict => "strict",
            Self::Standard => "standard",
            Self::Custom => "custom",
        }
    }

    pub(crate) fn preset_rules(self) -> Option<PolicyRules> {
        match self {
            Self::Strict => Some(PolicyRules {
                allow_local_anthropic: false,
            }),
            Self::Standard => Some(PolicyRules {
                allow_local_anthropic: true,
            }),
            Self::Custom => None,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PolicyRules {
    pub allow_local_anthropic: bool,
}

pub type PassthroughAllowlist = BTreeMap<String, Vec<String>>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PolicyProfile {
    pub id: PolicyPresetId,
    pub active: bool,
    pub rules: PolicyRules,
    pub passthrough_allowlist: PassthroughAllowlist,
    pub updated_at: i64,
}

#[derive(Debug, Clone)]
pub struct PolicyEngine(PolicyProfile);

impl PolicyEngine {
    pub fn new(profile: PolicyProfile) -> Self {
        Self(profile)
    }

    pub async fn load(storage: &Storage) -> Result<Self, AppError> {
        storage.active_policy().await.map(Self::new)
    }

    pub fn profile(&self) -> &PolicyProfile {
        &self.0
    }

    pub fn local_disabled_reason(&self, executable: &Executable) -> Option<String> {
        if executable.anthropic_only() && !self.0.rules.allow_local_anthropic {
            return Some("U-01".into());
        }
        if executable.enabled
            && (executable.local_enabled
                || (executable.anthropic_only()
                    && executable.local_disabled_reason.as_deref() == Some("U-01")))
        {
            return None;
        }
        Some(
            executable
                .local_disabled_reason
                .clone()
                .unwrap_or_else(|| "Disabled".into()),
        )
    }

    pub fn allows_local_provider(&self, provider: &str) -> bool {
        self.0.rules.allow_local_anthropic || !provider.eq_ignore_ascii_case(ANTHROPIC)
    }

    pub(crate) fn denied_programs(&self, config: &AliasConfig) -> Vec<PathBuf> {
        if self.0.rules.allow_local_anthropic {
            Vec::new()
        } else {
            config.anthropic_only_paths().into_iter().collect()
        }
    }

    pub(crate) fn apply(&self, config: &mut AliasConfig) {
        config.runtime_policy = Some(self.clone());
        config.policies.allow_local_anthropic = self.0.rules.allow_local_anthropic;
        config.policies.passthrough_allowlist = self.0.passthrough_allowlist.clone();
        let mut local_anthropic = Vec::new();
        for (id, exe) in &mut config.executables {
            if exe.anthropic_only() {
                exe.local_enabled = self.local_disabled_reason(exe).is_none();
                if exe.local_enabled {
                    exe.local_disabled_reason = None;
                    exe.probe.get_or_insert_with(|| ExecutableProbe {
                        version_args: vec!["--version".into()],
                        list_models_args: None,
                    });
                    local_anthropic.push(id.clone());
                }
            }
        }
        if !local_anthropic.is_empty() {
            for (id, node) in &mut config.nodes {
                if node.enabled && node.runner == "local" {
                    if !node.providers.iter().any(|p| p == ANTHROPIC) {
                        node.providers.push(ANTHROPIC.into());
                    }
                    if !node.agents.is_empty() {
                        for executable in &local_anthropic {
                            if !node.agents.contains(executable) {
                                node.agents.push(executable.clone());
                            }
                        }
                    }
                    for role in config
                        .roles
                        .values_mut()
                        .filter(|r| r.providers.iter().any(|p| p == ANTHROPIC))
                    {
                        if !role.nodes.contains(id) {
                            role.nodes.push(id.clone());
                        }
                    }
                }
            }
        }
    }

    pub(crate) fn check_program(
        &self,
        config: &AliasConfig,
        command: &std::path::Path,
        program: &std::path::Path,
    ) -> Result<(), AppError> {
        if !self.0.rules.allow_local_anthropic
            && (crate::drivers::command_is_anthropic(command)
                || crate::drivers::command_is_anthropic(program)
                || self
                    .denied_programs(config)
                    .iter()
                    .any(|path| path == program))
        {
            return Err(local_anthropic_forbidden());
        }
        Ok(())
    }

    /// The file registry stays compatible with V1.0. Resolve against an overlay
    /// so a policy change does not rewrite the loaded alias document.
    pub async fn runtime_config(
        storage: &Storage,
        base: &AliasConfig,
    ) -> Result<Arc<AliasConfig>, AppError> {
        let mut config = base.clone();
        Self::load(storage).await?.apply(&mut config);
        crate::drivers::add_routes(storage, &mut config).await?;
        crate::devices::add_routes(storage, &mut config).await?;
        Ok(Arc::new(config))
    }
}

pub(crate) fn local_anthropic_forbidden() -> AppError {
    AppError::new(
        ErrorCode::LocalAnthropicForbidden,
        "Local Anthropic execution is forbidden (U-01)",
    )
}

pub use arr_drivers::environment::{valid_driver_id, validate_allowlist};
