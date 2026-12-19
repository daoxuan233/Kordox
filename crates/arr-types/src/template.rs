use crate::{
    error::{AppError, ErrorCode},
    execution::{ArgTemplate, LaunchPlan, PromptDelivery, RuntimeSlot, ARGV_POINTER_MAX},
};
use std::path::Path;

#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize, ts_rs::TS,
)]
#[serde(rename_all = "snake_case")]
pub enum SmdpMode {
    Off,
    Lightweight,
    Custom,
    #[default]
    Auto,
}

#[derive(
    Debug,
    Clone,
    Copy,
    PartialEq,
    Eq,
    PartialOrd,
    Ord,
    serde::Serialize,
    serde::Deserialize,
    ts_rs::TS,
)]
pub enum SmdpLayer {
    L0,
    L1,
    L2,
    L3,
    L4,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct SmdpConfig {
    pub mode: SmdpMode,
    pub layers: Vec<SmdpLayer>,
    #[serde(alias = "l3_auto_dismiss")]
    pub l3_auto_dismiss: bool,
}

impl Default for SmdpConfig {
    fn default() -> Self {
        Self {
            mode: SmdpMode::Auto,
            layers: Vec::new(),
            l3_auto_dismiss: true,
        }
    }
}

pub fn workflow_slot(value: &str) -> Option<crate::WorkflowSlot> {
    use crate::WorkflowSlot::*;
    Some(match value {
        "controller" | "dispatcher" | "triage" | "summarize" => Controller,
        "claude" | "lead" | "planner" => Planner,
        "gemini" | "collaborator" | "review" | "reviewer" => Reviewer,
        "synthesis" | "synthesizer" => Synthesizer,
        "codex" | "execute" | "executor" => Executor,
        "verifier" | "verify" => Verifier,
        _ => return None,
    })
}

pub fn deserialize_slot<'de, D: serde::Deserializer<'de>>(
    de: D,
) -> Result<Option<String>, D::Error> {
    use serde::Deserialize;
    Option::<String>::deserialize(de)?
        .map(|raw| match workflow_slot(&raw) {
            Some(slot) => serde_json::to_value(slot)
                .map_err(serde::de::Error::custom)
                .map(|value| value.as_str().unwrap_or_default().to_owned()),
            None => Ok(raw),
        })
        .transpose()
}

pub fn serialize_slot<S: serde::Serializer>(
    raw: &Option<String>,
    ser: S,
) -> Result<S::Ok, S::Error> {
    use serde::Serialize;
    match raw.as_deref().and_then(workflow_slot) {
        Some(slot) => slot.serialize(ser),
        None => raw.serialize(ser),
    }
}

pub fn text_ok(text: &str) -> bool {
    plain_token(text)
        // The read-only tool list also passes through direct SSH's token check.
        // Allow only that literal, not commas in model or effort substitutions.
        || (text.contains(',')
            && crate::catalog::pinned_template("claude", "readonly-chat").is_some_and(|pin| {
                pin.profile.extra_args.windows(2).any(|pair| pair == ["--tools", text])
            }))
}

fn plain_token(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(text_byte_ok)
}

fn text_byte_ok(ch: u8) -> bool {
    ch.is_ascii_alphanumeric() || b"._:=/@+-".contains(&ch)
}

pub fn confirm_flag(arg: &str) -> bool {
    arg.split('=')
        .next()
        .is_some_and(|flag| flag.eq_ignore_ascii_case("--confirm"))
}

pub fn path_ok(path: &Path) -> bool {
    let Some(text) = path.to_str() else {
        return false;
    };
    (path.is_absolute() || (!cfg!(windows) && windows_absolute(text)))
        && !text
            .chars()
            .any(|c| c.is_control() || "\"%^&|<>".contains(c))
}

fn windows_absolute(text: &str) -> bool {
    let bytes = text.as_bytes();
    matches!(bytes, [drive, b':', b'/' | b'\\', ..] if drive.is_ascii_alphabetic())
        || text.strip_prefix(r"\\").is_some_and(|unc| {
            let mut parts = unc.split(['\\', '/']);
            parts
                .next()
                .is_some_and(|server| !matches!(server, "" | "." | "?"))
                && parts.next().is_some_and(|share| !share.is_empty())
        })
}

pub fn check_path(path: &Path, plan: &LaunchPlan) -> Result<(), AppError> {
    if path_ok(path)
        && !(matches!(plan, LaunchPlan::BatchFallback)
            && path.to_string_lossy().contains(['!', '(', ')']))
    {
        Ok(())
    } else {
        Err(unsafe_argument("Invalid absolute argument path"))
    }
}

/// AD-14 counts only injected values, including repeated file slots. Flags,
/// models, executable names and the stdin marker are not part of this iterator.
pub fn validate_prompt_argv<'a>(
    launch: &LaunchPlan,
    declaration: &PromptDelivery,
    injected: impl IntoIterator<Item = &'a str>,
) -> Result<(), AppError> {
    let mut remaining = match declaration {
        PromptDelivery::Arg { max_bytes } => (*max_bytes).min(ARGV_POINTER_MAX),
        _ => ARGV_POINTER_MAX,
    };
    for value in injected {
        if value.is_empty()
            || value.starts_with('-')
            || value.chars().any(char::is_control)
            || (matches!(launch, LaunchPlan::BatchFallback)
                && !value
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._/\\:- ".contains(&b)))
        {
            return Err(unsafe_argument("Unsafe prompt pointer"));
        }
        remaining = remaining.checked_sub(value.len()).ok_or_else(|| {
            AppError::new(
                ErrorCode::PromptTooLarge,
                "Prompt pointers exceed argv budget",
            )
        })?;
    }
    Ok(())
}

/// A path-taking CLI keeps its path operand even on batch fallback. A CLI
/// expecting natural language gets only a bootstrap referring to that file.
pub fn prompt_pointer(path: &Path, file_operand: bool) -> Result<String, AppError> {
    let path = path
        .to_str()
        .ok_or_else(|| unsafe_argument("Non-UTF-8 prompt path"))?;
    Ok(if file_operand {
        path.to_owned()
    } else {
        format!("Read and follow the instructions in {path}")
    })
}

pub fn runtime_slot(name: &str) -> Option<RuntimeSlot> {
    match name {
        "promptFile" => Some(RuntimeSlot::PromptFile),
        "remoteProject" => Some(RuntimeSlot::RemoteProject),
        "taskId" => Some(RuntimeSlot::TaskId),
        _ => None,
    }
}

#[derive(Clone, Copy)]
pub enum TemplateError {
    Placeholder,
    Literal,
    Confirm,
}

enum Part<'a> {
    Literal(&'a str),
    Slot(&'a str),
}

fn parts<'a>(mut text: &'a str, allowed: &[&str]) -> Result<Vec<Part<'a>>, TemplateError> {
    if confirm_flag(text) {
        return Err(TemplateError::Confirm);
    }
    if text.is_empty() {
        return Err(TemplateError::Literal);
    }
    let original = text;
    let mut parts = Vec::new();
    while !text.is_empty() {
        let end = text.find(['{', '}']).unwrap_or(text.len());
        if end != 0 {
            let lit = &text[..end];
            if !text_ok(lit) {
                return Err(TemplateError::Literal);
            }
            parts.push(Part::Literal(lit));
        }
        text = &text[end..];
        if text.is_empty() {
            break;
        }
        let (slot, tail) = text
            .strip_prefix('{')
            .and_then(|rest| rest.split_once('}'))
            .ok_or(TemplateError::Placeholder)?;
        let recognized = allowed.contains(&slot)
            || (runtime_slot(slot) == Some(RuntimeSlot::RemoteProject)
                && allowed.contains(&"remoteProject"));
        if !recognized || (runtime_slot(slot).is_some() && (text != original || !tail.is_empty())) {
            return Err(TemplateError::Placeholder);
        }
        parts.push(Part::Slot(slot));
        text = tail;
    }
    Ok(parts)
}

pub fn inspect(text: &str, allowed: &[&str]) -> Result<Vec<String>, TemplateError> {
    Ok(parts(text, allowed)?
        .into_iter()
        .filter_map(|part| match part {
            Part::Slot(slot) => Some(slot.to_owned()),
            Part::Literal(_) => None,
        })
        .collect())
}

pub fn render_template<'a>(
    text: &str,
    allowed: &[&str],
    get: impl Fn(&str) -> Option<&'a str>,
) -> Result<ArgTemplate, AppError> {
    let parts = parts(text, allowed).map_err(|_| unsafe_argument("Invalid argument template"))?;
    if let [Part::Slot(name)] = parts.as_slice() {
        if let Some(slot) = runtime_slot(name) {
            return Ok(ArgTemplate::Runtime(slot));
        }
    }
    let mut arg = String::new();
    for part in parts {
        match part {
            Part::Literal(lit) => arg.push_str(lit),
            Part::Slot(slot) => {
                let value = get(slot)
                    .filter(|value| plain_token(value) && !confirm_flag(value))
                    .ok_or_else(|| unsafe_argument("Invalid template substitution"))?;
                arg.push_str(value);
            }
        }
    }
    validate_text(&arg)?;
    Ok(ArgTemplate::Lit(arg))
}

pub fn validate_text(text: &str) -> Result<(), AppError> {
    if text_ok(text) && !confirm_flag(text) {
        Ok(())
    } else {
        Err(unsafe_argument("Invalid literal argument"))
    }
}

pub fn readonly_args_are_safe<'a>(args: impl IntoIterator<Item = &'a str>) -> bool {
    readonly_args_are_safe_for("", args)
}

pub fn readonly_args_are_safe_for<'a>(
    driver: &str,
    args: impl IntoIterator<Item = &'a str>,
) -> bool {
    let mut args = args.into_iter().peekable();
    while let Some(arg) = args.next() {
        if driver == "claude" {
            let (flag, inline) = arg
                .split_once('=')
                .map_or((arg, None), |(k, v)| (k, Some(v)));
            match flag {
                "--dangerously-skip-permissions"
                | "--allow-dangerously-skip-permissions"
                | "--add-dir" => return false,
                "--permission-mode" => {
                    if !matches!(inline.or_else(|| args.next()), Some("plan" | "default")) {
                        return false;
                    }
                }
                "--tools" | "--allowedTools" | "--allowed-tools" => {
                    // Claude accepts both comma-separated and variadic lists.
                    let mut found = false;
                    for list in inline.into_iter().chain(std::iter::from_fn(|| {
                        args.next_if(|item| !item.starts_with('-'))
                    })) {
                        if !list
                            .split(',')
                            .all(|name| matches!(name, "Read" | "Glob" | "Grep"))
                        {
                            return false;
                        }
                        found = true;
                    }
                    if !found {
                        return false;
                    }
                }
                _ => {}
            }
        }
        if matches!(arg, "--sandbox" | "-s") {
            if args.next() != Some("read-only") {
                return false;
            }
        } else if arg
            .strip_prefix('-')
            .is_some_and(|short| !short.starts_with('-') && short.contains(['c', 's']))
            || matches!(
                arg.split('=').next(),
                Some(
                    "--config"
                        | "--sandbox"
                        | "--full-auto"
                        | "--add-dir"
                        | "--permission-profile"
                        | "--profile"
                        | "--dangerously-bypass-approvals-and-sandbox"
                )
            )
            || matches!(arg, "danger-full-access" | "workspace-write")
        {
            return false;
        }
    }
    true
}

pub fn unsafe_argument(message: &'static str) -> AppError {
    AppError::new(ErrorCode::UnsafeArgument, message)
}
pub fn check_driver_command(command: &str) -> Result<(), AppError> {
    let path = Path::new(command);
    let error = || unsafe_argument("Driver command must be an executable name or absolute path");
    if path.is_absolute() {
        check_path(path, &LaunchPlan::Direct)?;
    } else if command.starts_with(['-', '.'])
        || command.is_empty()
        || !command
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || b"-_.".contains(&ch))
    {
        return Err(error());
    }
    let stem = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .ok_or_else(error)?;
    if matches!(
        stem.to_ascii_lowercase().as_str(),
        "cmd" | "powershell" | "pwsh" | "sh" | "bash" | "zsh" | "fish" | "dash" | "wsl" | "env"
    ) {
        return Err(unsafe_argument(
            "Shell launchers are unavailable as custom drivers",
        ));
    }
    Ok(())
}

pub fn render_driver_arg(arg: &str, model: Option<&str>, effort: &str) -> Result<String, AppError> {
    match render_template(arg, &["model", "effort"], |slot| match slot {
        "model" => model,
        "effort" => Some(effort),
        _ => None,
    })? {
        ArgTemplate::Lit(text) => Ok(text),
        _ => Err(unsafe_argument("Invalid driver argument")),
    }
}

pub fn check_driver_args(
    args: &[String],
    allow_empty: bool,
    readonly: bool,
) -> Result<(), AppError> {
    for arg in args {
        if !(allow_empty && arg.is_empty()) {
            validate_text(arg)?;
        }
        if arg.len() > 2048
            || matches!(
                arg.split('=').next(),
                Some(
                    "--dangerously-skip-permissions"
                        | "--allow-dangerously-skip-permissions"
                        | "--dangerously-bypass-approvals-and-sandbox"
                        | "--yolo"
                        | "--full-auto"
                )
            )
            || matches!(arg.as_str(), "danger-full-access" | "bypassPermissions")
        {
            return Err(unsafe_argument("Unsafe driver arguments"));
        }
    }
    if readonly && !readonly_args_are_safe(args.iter().map(String::as_str)) {
        return Err(unsafe_argument("Unsafe read-only driver arguments"));
    }
    Ok(())
}
