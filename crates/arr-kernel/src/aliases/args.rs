use std::{
    env,
    path::{Path, PathBuf},
};

use crate::{
    error::AppError,
    paths::plain_path,
    runner::contract::{ArgTemplate, ProgramKind, RuntimeArgs, RuntimeSlot},
};

use super::model::{READONLY_PROFILE, SANDBOX_PROFILE};
use arr_types::{
    catalog::{pinned_template, pinned_templates, Carrier, PinnedTemplate},
    execution::LaunchPlan,
    runner::contract::ResolvedInvocation,
    template::confirm_flag,
};

pub(super) const EXEC_SLOTS: &[&str] = &["cliModel", "effort"];

pub(super) fn preview_arg(arg: &ArgTemplate) -> String {
    match arg {
        ArgTemplate::Lit(text) => text.clone(),
        ArgTemplate::Path(path) => path.to_string_lossy().into_owned(),
        ArgTemplate::Runtime(RuntimeSlot::PromptFile) => "<promptFile>".into(),
        ArgTemplate::Runtime(RuntimeSlot::RemoteProject) => "<remoteProject>".into(),
        ArgTemplate::Runtime(RuntimeSlot::TaskId) => "<taskId>".into(),
    }
}

// Recheck the rendered argv at the process boundary. Only model and effort
// can differ from the embedded strings, never an option, tail or delimiter.
fn matches_argv(pin: PinnedTemplate, args: &[ArgTemplate]) -> bool {
    let mut args = args.iter();
    let mut expected = pin
        .invoke
        .base_args
        .iter()
        .chain(&pin.invoke.effort_args)
        .chain(&pin.profile.extra_args)
        .chain(&pin.invoke.prompt.arg_marker);
    expected.all(|pattern| {
        let Some(ArgTemplate::Lit(value)) = args.next() else {
            return false;
        };
        if let Some((prefix, suffix)) = pattern
            .split_once("{cliModel}")
            .or_else(|| pattern.split_once("{effort}"))
        {
            value
                .strip_prefix(prefix)
                .and_then(|slot| slot.strip_suffix(suffix))
                .is_some_and(|slot| {
                    if pin.profile.carrier.is_none() && pattern.contains("{cliModel}") {
                        arr_types::drivers::valid_model(slot) && readonly_args_are_safe([slot])
                    } else {
                        super::resolve::remote_id_ok(slot)
                    }
                })
        } else {
            value == pattern
        }
    }) && args.next().is_none()
}

pub(crate) fn pinned_write(r: &ResolvedInvocation) -> Option<Carrier> {
    let pin = pinned_template(&r.executable, SANDBOX_PROFILE)?;
    if r.prompt_delivery != super::resolve::prompt_delivery(&pin.invoke.prompt)
        || !matches_argv(pin, &r.args)
    {
        return None;
    }
    pin.profile.carrier
}

pub(crate) fn readonly_launch_allowed(r: &ResolvedInvocation, wrapped: bool) -> bool {
    if let Some(read) = pinned_template(&r.executable, READONLY_PROFILE) {
        if matches_argv(read, &r.args)
            && r.prompt_delivery == super::resolve::prompt_delivery(&read.invoke.prompt)
        {
            // Identical read/write profiles (agy) cannot restrict access on their own.
            return wrapped
                || pinned_template(&r.executable, SANDBOX_PROFILE)
                    .is_some_and(|write| read.profile.extra_args != write.profile.extra_args);
        }
        if !wrapped {
            return false;
        }
    }
    let literals = r.args.iter().filter_map(|arg| match arg {
        ArgTemplate::Lit(text) => Some(text.as_str()),
        _ => None,
    });
    arr_types::template::readonly_args_are_safe_for(&r.executable, literals)
}

pub(crate) fn render_sandbox_args(
    args: &[ArgTemplate],
    launch: &LaunchPlan,
) -> Result<Vec<std::ffi::OsString>, AppError> {
    if matches!(launch, LaunchPlan::BatchFallback) {
        return Err(unsafe_argument(
            "Sandbox writes cannot use a batch launcher",
        ));
    }
    if !pinned_templates(SANDBOX_PROFILE)
        .any(|pin| pin.profile.carrier.is_some() && matches_argv(pin, args))
    {
        return Err(unsafe_argument("Invalid controlled sandbox arguments"));
    }
    let literals: Vec<_> = args.iter().map(preview_arg).collect();
    Ok(
        arr_types::catalog::platform_profile_args(&literals, std::env::consts::OS)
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
    // The public template-only API has no registry or resolved executable.
    let launch = arr_kernel_api::exec::ExecServices::default().launch_plan(Path::new(""), kind);
    let count = templates
        .iter()
        .filter(|arg| matches!(arg, ArgTemplate::Runtime(RuntimeSlot::PromptFile)))
        .count();
    if count != 0 {
        let path = prompt_file.ok_or_else(|| unsafe_argument("Missing prompt file"))?;
        let temp = dunce::canonicalize(env::temp_dir())
            .map_err(|_| unsafe_argument("Could not normalize temporary directory"))?;
        canonical_prompt_in(path, span_id, &launch, &temp.join("arrangement-studio"))?;
        arr_types::template::validate_prompt_argv(
            &launch,
            &arr_types::execution::PromptDelivery::FileRef,
            std::iter::repeat_n(path.to_str().unwrap_or_default(), count),
        )?;
    }
    render_validated_args(templates, &launch, runtime, prompt_file)
}

/// The caller has validated the span layout or owns a private probe directory.
pub(crate) fn render_validated_args(
    templates: &[ArgTemplate],
    launch: &LaunchPlan,
    runtime: &RuntimeArgs,
    prompt_file: Option<&Path>,
) -> Result<Vec<std::ffi::OsString>, AppError> {
    templates
        .iter()
        .map(|arg| match arg {
            ArgTemplate::Lit(text) => {
                validate_text(text)?;
                Ok(text.into())
            }
            ArgTemplate::Path(path) => {
                check_path(path, launch)?;
                Ok(path.as_os_str().to_owned())
            }
            ArgTemplate::Runtime(RuntimeSlot::RemoteProject) => Err(unsafe_argument(
                "Retired project placeholder is not executable",
            )),
            ArgTemplate::Runtime(RuntimeSlot::TaskId) => {
                let task = runtime.task_id.as_deref().unwrap_or_default();
                if !(1..=128).contains(&task.len())
                    || !task
                        .bytes()
                        .all(|ch| ch.is_ascii_alphanumeric() || b"._:-".contains(&ch))
                    || confirm_flag(task)
                {
                    return Err(unsafe_argument("Invalid remote job ID"));
                }
                Ok(task.into())
            }
            ArgTemplate::Runtime(RuntimeSlot::PromptFile) => {
                let path = prompt_file.ok_or_else(|| unsafe_argument("Missing prompt file"))?;
                check_path(path, launch)?;
                Ok(path.as_os_str().to_owned())
            }
        })
        .collect()
}

pub(crate) fn canonical_prompt_in(
    path: &Path,
    span_id: &str,
    launch: &LaunchPlan,
    base: &Path,
) -> Result<PathBuf, AppError> {
    check_path(path, launch)?;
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

pub use arr_types::template::{check_path, render_template, unsafe_argument};
pub(super) use arr_types::template::{
    inspect, path_ok, readonly_args_are_safe, validate_text, TemplateError,
};
