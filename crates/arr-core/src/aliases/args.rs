use std::{
    env,
    path::{Path, PathBuf},
};

use crate::{
    error::{AppError, ErrorCode},
    paths::plain_path,
    runner::contract::{ArgTemplate, ProgramKind, RuntimeArgs, RuntimeSlot},
};

use super::model::WORKSPACE_WRITE_ARGS;
use arr_drivers::template::confirm_flag;

pub(super) const EXEC_SLOTS: &[&str] = &["cliModel", "effort"];
pub const BRIDGE_SLOTS: &[&str] = &[
    "agent",
    "bridgeNode",
    "cliModel",
    "effort",
    "bridgeProject",
    "promptFile",
    "taskId",
];

pub(super) fn preview_arg(arg: &ArgTemplate) -> String {
    match arg {
        ArgTemplate::Lit(text) => text.clone(),
        ArgTemplate::Path(path) => path.to_string_lossy().into_owned(),
        ArgTemplate::Runtime(RuntimeSlot::PromptFile) => "<promptFile>".into(),
        ArgTemplate::Runtime(RuntimeSlot::BridgeProject) => "<bridgeProject>".into(),
        ArgTemplate::Runtime(RuntimeSlot::TaskId) => "<taskId>".into(),
    }
}

// Only the fixed native-process argv may carry the two quoted TOML literals.
pub(crate) fn render_sandbox_args(
    args: &[ArgTemplate],
    kind: ProgramKind,
) -> Result<Vec<std::ffi::OsString>, AppError> {
    let unsafe_args = || unsafe_argument("Invalid controlled Codex sandbox arguments");
    let literals = args
        .iter()
        .map(|arg| match arg {
            ArgTemplate::Lit(text) => Ok(text.as_str()),
            _ => Err(unsafe_args()),
        })
        .collect::<Result<Vec<_>, _>>()?;
    let ["exec", "--json", "-m", model, "-c", effort, sandbox @ .., "-"] = literals.as_slice()
    else {
        return Err(unsafe_args());
    };
    if matches!(kind, ProgramKind::Cmd | ProgramKind::Bat) {
        return Err(unsafe_argument(
            "Sandbox writes require a native Codex executable",
        ));
    }
    if !super::resolve::bridge_id_ok(model)
        || !effort
            .strip_prefix("model_reasoning_effort=")
            .is_some_and(super::resolve::bridge_id_ok)
        || sandbox != WORKSPACE_WRITE_ARGS
    {
        return Err(unsafe_args());
    }
    let literals: Vec<_> = literals.into_iter().map(str::to_owned).collect();
    Ok(
        arr_drivers::catalog::platform_profile_args(&literals, std::env::consts::OS)
            .into_iter()
            .map(Into::into)
            .collect(),
    )
}

/// Converts a resolved argv to OS arguments without inserting a prompt body.
pub fn render_args(
    templates: &[ArgTemplate],
    kind: ProgramKind,
    runtime: &RuntimeArgs,
    prompt_file: Option<&Path>,
    span_id: &str,
) -> Result<Vec<std::ffi::OsString>, AppError> {
    templates
        .iter()
        .map(|arg| match arg {
            ArgTemplate::Lit(text) => {
                validate_text(text)?;
                Ok(text.into())
            }
            ArgTemplate::Path(path) => {
                check_path(path, kind)?;
                Ok(path.as_os_str().to_owned())
            }
            ArgTemplate::Runtime(RuntimeSlot::BridgeProject) => {
                let project = runtime.bridge_project.as_deref().ok_or_else(|| {
                    AppError::new(
                        ErrorCode::BridgeProjectUnmapped,
                        "Bridge project is not mapped",
                    )
                })?;
                validate_text(project)?;
                Ok(project.into())
            }
            ArgTemplate::Runtime(RuntimeSlot::TaskId) => {
                let task = runtime.task_id.as_deref().unwrap_or_default();
                if !(1..=128).contains(&task.len())
                    || !task
                        .bytes()
                        .all(|ch| ch.is_ascii_alphanumeric() || b"._:-".contains(&ch))
                    || confirm_flag(task)
                {
                    return Err(unsafe_argument("Invalid bridge task ID"));
                }
                Ok(task.into())
            }
            ArgTemplate::Runtime(RuntimeSlot::PromptFile) => {
                let path = prompt_file.ok_or_else(|| unsafe_argument("Missing prompt file"))?;
                let path = canonical_prompt(path, span_id, kind)?;
                Ok(path.into_os_string())
            }
        })
        .collect()
}

fn canonical_prompt(path: &Path, span_id: &str, kind: ProgramKind) -> Result<PathBuf, AppError> {
    let temp = dunce::canonicalize(env::temp_dir())
        .map_err(|_| unsafe_argument("Could not normalize temporary directory"))?;
    canonical_prompt_in(path, span_id, kind, &temp.join("arrangement-studio"))
}

pub(crate) fn canonical_prompt_in(
    path: &Path,
    span_id: &str,
    kind: ProgramKind,
    base: &Path,
) -> Result<PathBuf, AppError> {
    check_path(path, kind)?;
    let id = uuid::Uuid::parse_str(span_id).map_err(|_| unsafe_argument("Invalid span ID"))?;
    let span = base.join(id.to_string());
    if path != span.join("prompt.txt")
        || [base, &span, path]
            .into_iter()
            .any(|p| !plain_path(p) || dunce::canonicalize(p).ok().as_deref() != Some(p))
        || !path.is_file()
    {
        return Err(unsafe_argument("Prompt file is outside the span directory"));
    }
    Ok(path.to_owned())
}

pub use arr_drivers::template::{check_path, render_template, unsafe_argument};
pub(super) use arr_drivers::template::{
    inspect, path_ok, readonly_args_are_safe, validate_text, TemplateError,
};
