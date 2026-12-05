use crate::{
    environment::{valid_driver_id, validate_allowlist, EnvConfig},
    error::{AppError, ErrorCode},
    runner::contract::{ArgTemplate, ParserId, PromptDelivery, RuntimeSlot},
    template::{check_driver_args, check_driver_command, render_driver_arg},
};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, path::Path, time::Duration};
use ts_rs::TS;
const ARG_PROMPT_LIMIT: usize = 24 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DriverSpec {
    #[serde(default = "version_one")]
    pub version: u32,
    pub id: String,
    pub display_name: String,
    #[serde(default)]
    pub source: DriverSource,
    pub command: String,
    #[serde(default)]
    pub probe: DriverProbe,
    pub invoke: DriverInvoke,
    pub profiles: DriverProfiles,
    #[serde(default)]
    pub default_model: Option<String>,
    #[serde(default)]
    pub credential_passthrough: DriverCredentials,
    #[serde(default = "default_timeout")]
    pub timeout_sec: u32,
    #[serde(default = "default_concurrency")]
    pub max_concurrent: u32,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum DriverSource {
    Builtin,
    #[default]
    User,
    Plugin,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DriverProbe {
    #[serde(default = "version_args")]
    pub version_args: Vec<String>,
    #[serde(default)]
    pub list_models_args: Option<Vec<String>>,
    #[serde(default)]
    pub auth_check_args: Option<Vec<String>>,
}

impl Default for DriverProbe {
    fn default() -> Self {
        Self {
            version_args: version_args(),
            list_models_args: None,
            auth_check_args: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DriverInvoke {
    pub base_args: Vec<String>,
    pub prompt_delivery: DriverPrompt,
    #[serde(default)]
    pub effort_delivery: DriverEffort,
    pub output_parser: ParserId,
    #[serde(default)]
    pub capabilities: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum DriverPromptMode {
    Stdin,
    Arg,
    FileRef,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DriverPrompt {
    pub mode: DriverPromptMode,
    #[serde(default)]
    pub flag: Option<String>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "mode", rename_all = "kebab-case")]
pub enum DriverEffort {
    Args {
        args: Vec<String>,
    },
    ModelSuffix {
        separator: String,
    },
    Env {
        name: String,
    },
    #[default]
    None,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct DriverProfiles {
    pub readonly: DriverProfile,
    #[serde(default)]
    pub workspace_write: Option<DriverProfile>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DriverProfile {
    pub extra_args: Vec<String>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DriverCredentials {
    /// Names suggested by the declaration. The active policy grants passthrough.
    #[serde(default)]
    pub allow_env_names: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CustomDriver {
    pub spec: DriverSpec,
    pub enabled: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

pub struct DriverInvocation {
    pub args: Vec<ArgTemplate>,
    pub prompt: PromptDelivery,
    pub env: EnvConfig,
}

impl DriverSpec {
    pub fn validate(&self) -> Result<(), AppError> {
        if self.version != 1
            || self.source != DriverSource::User
            || !valid_driver_id(&self.id)
            || matches!(
                self.id.as_str(),
                "agy" | "claude" | "codex" | "custom-deepseek"
            )
        {
            return Err(invalid("Invalid or reserved custom driver identity"));
        }
        if self.display_name.trim().is_empty()
            || self.display_name.len() > 128
            || self.display_name.chars().any(char::is_control)
            || !(1..=7200).contains(&self.timeout_sec)
            || !(1..=8).contains(&self.max_concurrent)
            || self
                .default_model
                .as_deref()
                .is_some_and(|model| !valid_model(model))
            || self.invoke.output_parser == ParserId::TransportEvents
        {
            return Err(invalid(
                "Invalid driver name, parser, model or execution limits",
            ));
        }
        check_driver_command(&self.command)?;
        // Require the zero-consumption version operation. Extra flags and the
        // optional catalogue/auth requests are individual argv tokens.
        if self
            .probe
            .version_args
            .first()
            .is_none_or(|flag| flag != "--version")
        {
            return Err(invalid(
                "Driver version arguments must start with --version",
            ));
        }
        for args in [&self.probe.version_args]
            .into_iter()
            .chain(self.probe.list_models_args.iter())
            .chain(self.probe.auth_check_args.iter())
        {
            if args.is_empty() || args.len() > 32 {
                return Err(invalid("Invalid probe argument count"));
            }
            check_driver_args(args, true, true)?;
        }
        match &self.invoke.effort_delivery {
            DriverEffort::Env { name }
                if !matches!(name.to_ascii_uppercase().as_str(), "PATH" | "COMSPEC")
                    && name.ends_with("_EFFORT") =>
            {
                validate_allowlist(&BTreeMap::from([(self.id.clone(), vec![name.clone()])]))?;
            }
            DriverEffort::Env { .. } => {
                return Err(invalid("Effort environment names must end in _EFFORT"))
            }
            DriverEffort::ModelSuffix { separator }
                if !matches!(separator.as_str(), "-" | "_" | ":" | ".") =>
            {
                return Err(invalid("Invalid model effort separator"));
            }
            _ => {}
        }
        validate_allowlist(&BTreeMap::from([(
            self.id.clone(),
            self.credential_passthrough.allow_env_names.clone(),
        )]))?;
        if let Some(flag) = &self.invoke.prompt_delivery.flag {
            if !flag.starts_with('-') || flag.contains(['{', '}']) {
                return Err(invalid("Invalid prompt flag"));
            }
        }
        let _ = self.invocation(Some("example-model"), "medium")?;
        if let Some(profile) = &self.profiles.workspace_write {
            if profile.extra_args.len() > 64 {
                return Err(invalid("Too many workspace-write profile arguments"));
            }
            check_driver_args(&profile.extra_args, false, false)?;
        }
        Ok(())
    }

    pub fn timeout(&self) -> Duration {
        Duration::from_secs(u64::from(self.timeout_sec))
    }

    pub fn invocation(
        &self,
        model: Option<&str>,
        effort: &str,
    ) -> Result<DriverInvocation, AppError> {
        let model = model.or(self.default_model.as_deref());
        let model_suffix = match (&self.invoke.effort_delivery, model) {
            (DriverEffort::ModelSuffix { separator }, Some(model)) => {
                Some(format!("{model}{separator}{effort}"))
            }
            _ => None,
        };
        let model = model_suffix.as_deref().or(model);
        let (extra, env) = match &self.invoke.effort_delivery {
            DriverEffort::Args { args } => (&args[..], EnvConfig::default()),
            DriverEffort::Env { name } => (
                &[][..],
                EnvConfig {
                    set: [(name.clone(), effort.to_owned())].into(),
                    ..EnvConfig::default()
                },
            ),
            _ => (&[][..], EnvConfig::default()),
        };
        let flag = self.invoke.prompt_delivery.flag.as_ref();
        let arguments: Vec<_> = self
            .invoke
            .base_args
            .iter()
            .chain(extra)
            .chain(&self.profiles.readonly.extra_args)
            .chain(flag)
            .collect();
        if arguments.len() > 128 {
            return Err(invalid("Too many driver invocation arguments"));
        }
        let rendered = arguments
            .into_iter()
            .map(|arg| {
                if model.is_none() && arg.contains("{model}") {
                    return Err(AppError::new(
                        ErrorCode::ModelUnverified,
                        "Select a model or probe the driver model list",
                    ));
                }
                render_driver_arg(arg, model, effort)
            })
            .collect::<Result<Vec<_>, _>>()?;
        check_driver_args(&rendered, false, true)?;
        let mut args: Vec<_> = rendered.into_iter().map(ArgTemplate::Lit).collect();
        let prompt = match self.invoke.prompt_delivery.mode {
            DriverPromptMode::Stdin => PromptDelivery::Stdin {
                arg_marker: flag.cloned(),
            },
            DriverPromptMode::Arg => PromptDelivery::Arg {
                max_bytes: ARG_PROMPT_LIMIT,
            },
            DriverPromptMode::FileRef => {
                args.push(ArgTemplate::Runtime(RuntimeSlot::PromptFile));
                PromptDelivery::FileRef
            }
        };
        Ok(DriverInvocation { args, prompt, env })
    }
}

pub fn valid_model(model: &str) -> bool {
    !model.is_empty()
        && model.len() <= 128
        && model.as_bytes()[0].is_ascii_alphanumeric()
        && model
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-._:/+".contains(&byte))
}

pub fn command_is_anthropic(command: &Path) -> bool {
    command
        .file_stem()
        .and_then(|stem| stem.to_str())
        .is_some_and(|stem| stem.eq_ignore_ascii_case("claude"))
}

pub fn invalid(message: &'static str) -> AppError {
    AppError::new(ErrorCode::InvalidArgument, message)
}

fn version_one() -> u32 {
    1
}
fn version_args() -> Vec<String> {
    vec!["--version".into()]
}
fn default_timeout() -> u32 {
    1800
}
fn default_concurrency() -> u32 {
    2
}
