use crate::{
    error::{AppError, ErrorCode},
    runner::contract::{ArgTemplate, ProgramKind, RuntimeSlot},
};
use std::path::Path;

pub fn text_ok(text: &str) -> bool {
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

pub fn check_path(path: &Path, kind: ProgramKind) -> Result<(), AppError> {
    if path_ok(path)
        && !(matches!(kind, ProgramKind::Cmd | ProgramKind::Bat)
            && path.to_string_lossy().contains(['!', '(', ')']))
    {
        Ok(())
    } else {
        Err(unsafe_argument("Invalid absolute argument path"))
    }
}

pub fn runtime_slot(name: &str) -> Option<RuntimeSlot> {
    match name {
        "promptFile" => Some(RuntimeSlot::PromptFile),
        "bridgeProject" => Some(RuntimeSlot::BridgeProject),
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
        if !allowed.contains(&slot)
            || (runtime_slot(slot).is_some() && (text != original || !tail.is_empty()))
        {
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
                    .filter(|value| text_ok(value) && !confirm_flag(value))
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
    let mut args = args.into_iter();
    while let Some(arg) = args.next() {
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
        check_path(path, ProgramKind::Other)?;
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
