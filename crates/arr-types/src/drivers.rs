use crate::{
    environment::{valid_driver_id, validate_allowlist, EnvConfig},
    error::{AppError, ErrorCode},
    runner::contract::{ArgTemplate, ParserId, PromptDelivery, RuntimeSlot},
    template::{check_driver_args, check_driver_command, render_driver_arg},
};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, path::Path, time::Duration};
use ts_rs::TS;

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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub mcp_injection: Option<McpInjection>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub resume_args: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub state: Option<DriverStateSpec>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DriverStateSpec {
    #[serde(default)]
    pub env_var: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub home_relative: Option<String>,
    #[ts(inline)]
    pub login: DriverLogin,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum DriverLogin {
    EnvCredential,
    StateFile { files: Vec<String> },
    OsKeychain,
}

impl DriverStateSpec {
    pub fn validate(&self) -> Result<(), AppError> {
        match &self.login {
            DriverLogin::EnvCredential => {}
            DriverLogin::StateFile { files } => {
                if !self
                    .home_relative
                    .as_deref()
                    .is_some_and(Self::valid_import_path)
                    || !(1..=32).contains(&files.len())
                    || !files.iter().all(|file| Self::valid_import_path(file))
                {
                    return Err(invalid("Invalid driver state file declaration"));
                }
            }
            DriverLogin::OsKeychain => {
                return Err(AppError::new(
                    ErrorCode::ExecutionModeForbidden,
                    "OS keychain login is not supported",
                ));
            }
        }
        if self.env_var.is_empty() && self.home_relative.is_none()
            || self.home_relative.as_deref().is_some_and(|path| {
                path.contains([':', '\0'])
                    || path
                        .split(['/', '\\'])
                        .any(|c| matches!(c, "" | "." | ".."))
            })
            || self.env_var.len() > 16
            || self.env_var.iter().enumerate().any(|(i, name)| {
                !Self::valid_state_variable(name)
                    || self.env_var[..i]
                        .iter()
                        .any(|n| name.eq_ignore_ascii_case(n))
            })
        {
            return Err(invalid("Invalid driver state directory declaration"));
        }
        Ok(())
    }

    // Match the importer's relative_parts before path normalization can hide bad segments.
    fn valid_import_path(path: &str) -> bool {
        path.split(['/', '\\']).all(|part| {
            !part.is_empty()
                && !part.ends_with(['.', ' '])
                && !part.contains(':')
                && !part.chars().any(char::is_control)
                && matches!(
                    Path::new(part).components().next(),
                    Some(std::path::Component::Normal(_))
                )
        })
    }

    pub fn valid_state_variable(name: &str) -> bool {
        let upper = name.to_ascii_uppercase();
        !name.is_empty()
            && name.len() <= 128
            && !name.as_bytes()[0].is_ascii_digit()
            && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
            && !upper.starts_with("XDG_")
            && !upper.starts_with("GIT_")
            && !upper.ends_with("_PROXY")
            && !matches!(
                upper.as_str(),
                "HOME"
                    | "USERPROFILE"
                    | "APPDATA"
                    | "LOCALAPPDATA"
                    | "SYSTEMROOT"
                    | "TMPDIR"
                    | "TMP"
                    | "TEMP"
                    | "PATH"
                    | "COMSPEC"
                    | "SSH_AUTH_SOCK"
                    | "PROXIES"
            )
            && !crate::redact::sensitive_env_name(name)
    }
}

pub fn validate_resume_args(args: &[String]) -> Result<(), AppError> {
    if args.len() > 32
        || args.iter().filter(|s| *s == "{session_ref}").count() != 1
        || args
            .iter()
            .any(|s| s != "{session_ref}" && s.contains(['{', '}']))
    {
        return Err(invalid("Expected one standalone {session_ref} operand"));
    }
    let mut sample = args.to_vec();
    for arg in &mut sample {
        if arg == "{session_ref}" {
            *arg = "session".into();
        }
    }
    check_driver_args(&sample, false, true)?;
    reject_mcp_flags(args)
}

pub fn valid_session_ref(value: &str) -> bool {
    (1..=256).contains(&value.len())
        && !value.starts_with('-')
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

/// A JSON-file registration template, not an arbitrary command line. Only the
/// controller can supply the executable, scope, audit destination and limits.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct McpInjection {
    pub config_flag: String,
    pub server_name: String,
}

/// Controller-owned input to a single live measurement. Never deserialized from IPC.
pub struct McpProbe {
    pub invocation: crate::runner::contract::ResolvedInvocation,
    pub injection: McpInjection,
    pub sidecar: std::path::PathBuf,
    pub max_response_bytes: u32,
    pub challenge: uuid::Uuid,
}

impl McpInjection {
    pub const MAX_RESPONSE_BYTES: u32 = 64 * 1024;
    const FLAGS: [&'static str; 2] = ["--mcp-config", "--mcp-config-file"];

    pub fn validate(&self) -> Result<(), AppError> {
        if !Self::FLAGS.contains(&self.config_flag.as_str())
            || !valid_driver_id(&self.server_name)
            || self.server_name.contains('.')
            || matches!(self.server_name.as_str(), "constructor" | "prototype")
        {
            return Err(invalid("Invalid MCP config flag or server name"));
        }
        Ok(())
    }

    pub fn config_json(
        &self,
        binary: &Path,
        worktree: &Path,
        bundle: Option<&Path>,
        audit: &Path,
        max_response_bytes: u32,
    ) -> Result<Vec<u8>, AppError> {
        self.validate()?;
        if !(1..=Self::MAX_RESPONSE_BYTES).contains(&max_response_bytes) {
            return Err(invalid("Invalid MCP response budget"));
        }
        fn operand(path: &Path) -> Result<&str, AppError> {
            path.to_str()
                .filter(|s| {
                    path.is_absolute()
                        && !path
                            .components()
                            .any(|p| p == std::path::Component::ParentDir)
                        && !s.chars().any(char::is_control)
                })
                .ok_or_else(|| invalid("Invalid MCP controller path"))
        }
        let command = operand(binary)?;
        let limit = max_response_bytes.to_string();
        let mut args = vec![
            "--worktree",
            operand(worktree)?,
            "--audit",
            operand(audit)?,
            "--max-response-bytes",
            &limit,
        ];
        if let Some(root) = bundle {
            args.extend(["--bundle-root", operand(root)?]);
        }
        serde_json::to_vec(&serde_json::json!({"mcpServers": {
            (&self.server_name): {"type":"stdio", "command":command, "args":args}
        }}))
        .map_err(|_| invalid("Invalid MCP configuration"))
    }

    pub fn config_args<'a>(
        &self,
        launch: &crate::execution::LaunchPlan,
        file: &'a Path,
        prompt_pointers: impl IntoIterator<Item = &'a str>,
    ) -> Result<[std::ffi::OsString; 2], AppError> {
        self.validate()?;
        crate::template::check_path(file, launch)?;
        crate::template::validate_prompt_argv(
            launch,
            &PromptDelivery::Pointer,
            prompt_pointers.into_iter().chain(file.to_str()),
        )?;
        Ok([self.config_flag.clone().into(), file.as_os_str().to_owned()])
    }
}

impl crate::ExeCaps {
    pub fn mcp_verified(&self) -> bool {
        self.supports_mcp.declared == Some(true)
            && self.supports_mcp.verified.as_ref().is_some_and(|proof| {
                proof.via == "probe:mcp" && proof.probe_version == Self::PROBE_VERSION
            })
    }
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
    Pointer,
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
                "agy" | "claude" | "codex" | "custom-deepseek" | "ssh" | "lan"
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
        if let Some(state) = &self.state {
            state.validate()?;
        }
        if let Some(args) = &self.resume_args {
            validate_resume_args(args)?;
        }
        if let Some(injection) = &self.mcp_injection {
            injection.validate()?;
        }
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
            reject_mcp_flags(args)?;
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
            reject_mcp_flags(&profile.extra_args)?;
        }
        Ok(())
    }

    pub fn timeout(&self) -> Duration {
        Duration::from_secs(u64::from(self.timeout_sec))
    }

    pub fn span_invocation(
        &self,
        model: Option<&str>,
        effort: &str,
    ) -> Result<DriverInvocation, AppError> {
        self.invocation(model, effort)
    }

    /// Probes and spans share one declaration; the launcher selects the actual delivery.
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
        reject_mcp_flags(&rendered)?;
        let mut args: Vec<_> = rendered.into_iter().map(ArgTemplate::Lit).collect();
        let prompt = match self.invoke.prompt_delivery.mode {
            DriverPromptMode::Stdin => PromptDelivery::Stdin {
                arg_marker: flag.cloned(),
            },
            DriverPromptMode::Arg | DriverPromptMode::Pointer => PromptDelivery::Pointer,
            DriverPromptMode::FileRef => {
                args.push(ArgTemplate::Runtime(RuntimeSlot::PromptFile));
                PromptDelivery::FileRef
            }
        };
        Ok(DriverInvocation { args, prompt, env })
    }
}

// Check after template expansion as well: a second registration would bypass
// the global switch and the verified capability gate.
fn reject_mcp_flags(args: &[String]) -> Result<(), AppError> {
    if args.iter().any(|arg| {
        arg.split('=').next().is_some_and(|flag| {
            McpInjection::FLAGS
                .iter()
                .any(|allowed| flag.eq_ignore_ascii_case(allowed))
        })
    }) {
        return Err(invalid("Use mcpInjection for MCP configuration"));
    }
    Ok(())
}

pub fn valid_model(model: &str) -> bool {
    !model.is_empty()
        && model.len() <= 128
        && model.as_bytes()[0].is_ascii_alphanumeric()
        && model
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-._:/+".contains(&byte))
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

#[cfg(test)]
mod mcp_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn driver_mcp_template_is_optional_and_cannot_supply_commands_or_paths(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let mut raw = json!({
            "id":"example", "displayName":"Example", "command":"example",
            "invoke":{"baseArgs":[], "promptDelivery":{"mode":"stdin"}, "outputParser":"plain-text"},
            "profiles":{"readonly":{"extraArgs":[]}}
        });
        assert!(serde_json::from_value::<DriverSpec>(raw.clone())?
            .mcp_injection
            .is_none());
        raw["mcpInjection"] = json!({"configFlag":"--mcp-config","serverName":"kordox"});
        let spec: DriverSpec = serde_json::from_value(raw.clone())?;
        spec.validate()?;
        for id in ["ssh", "lan"] {
            let mut reserved_spec = spec.clone();
            reserved_spec.id = id.into();
            assert!(reserved_spec.validate().is_err(), "{id} must be reserved");
        }
        assert_eq!(
            serde_json::from_value::<DriverSpec>(serde_json::to_value(&spec)?)?,
            spec
        );
        for (key, bad) in [
            ("configFlag", "--confirm"),
            ("configFlag", "--mcp-config=evil"),
            ("serverName", "../escape"),
            ("serverName", "{command}"),
            ("serverName", "a;cmd"),
        ] {
            let mut unsafe_spec = raw.clone();
            unsafe_spec["mcpInjection"][key] = json!(bad);
            assert!(serde_json::from_value::<DriverSpec>(unsafe_spec)?
                .validate()
                .is_err());
        }
        raw["mcpInjection"]["command"] = json!("other");
        assert!(serde_json::from_value::<DriverSpec>(raw).is_err());
        Ok(())
    }
}
